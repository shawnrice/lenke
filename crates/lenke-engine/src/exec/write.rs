//! The WRITE statements: `INSERT`, `_MERGE`, `SET`/`REMOVE` (`run_update`) and
//! `INSERT … FROM`.
//!
//! `_MERGE` is match-or-create, so each arm resolves its endpoints against the store before
//! deciding; `*_is_identity` answers whether a supplied id is the element's own identity, which
//! is what lets an insert skip the external-id map. `is_write` is the predicate the rest of
//! `exec` uses to decide that a plan mutates — keep it in step with the arms above it.

use super::*;
use crate::batch::{Batch, Col};
use crate::store::Store;
use crate::value::Value;

/// Run a `MATCH … SET/REMOVE/DELETE` update: pull the frontier, apply the ops in a
/// statement transaction (with the deferred-constraint recheck), and RETURN the
/// frontier batch it operated on — so `UpdateReturn` can read the just-written values
/// over the same bindings. `Plan::Update` discards the returned batch.
pub(super) fn run_update(
    store: &mut Store,
    input: &Plan,
    ops: &[crate::ir::SetOp],
    track: bool,
) -> Result<Batch, String> {
    // Read phase: run the match and compute every write into OWNED data — the pulled
    // frontier batch owns its columns (no store borrow), so it survives the mutation
    // and seeds an `UpdateReturn` tail.
    let frontier = pull(input, store, track)?;
    let frontier = hold_elements(frontier, store);
    apply_ops(store, &frontier, ops)?;
    Ok(frontier)
}

/// Elements that a column holds as values (in a path, a collected list) as the elements they are, so that what reads
/// them after a write sees what it wrote.
pub(super) fn hold_elements(mut batch: Batch, store: &Store) -> Batch {
    for col in &mut batch.slots {
        if let Col::Gen(cells) = col {
            for cell in cells {
                if matches!(cell, Value::List(_) | Value::Map(_) | Value::Record(_)) {
                    let held = std::mem::replace(cell, Value::Null);
                    *cell = super::evaluator::element_ref(held, store);
                }
            }
        }
    }
    batch
}

/// The elements a write names in a column, as `(row, id)`: its nodes, then its edges. A null (an `OPTIONAL MATCH` that
/// found nothing) is nothing to write to, in a column of any kind.
#[allow(clippy::type_complexity)]
fn targets(col: &Col, store: &Store) -> (Vec<(usize, u32)>, Vec<(usize, u32)>) {
    let (mut nodes, mut edges) = (Vec::new(), Vec::new());
    for i in 0..col.len() {
        match super::evaluator::element_ref(col.value_at(i), store) {
            Value::Node(id) => nodes.push((i, id)),
            Value::Edge(id) => edges.push((i, id)),
            _ => {}
        }
    }
    (nodes, edges)
}

/// A column of elements without a null in it: the plain case, which the loops below read directly.
fn plain_elements(col: &Col) -> bool {
    matches!(col, Col::Nodes(ids) | Col::Edges(ids) if !ids.contains(&u32::MAX))
}

/// Apply `ops` to the rows of `batch`: every value is read first, then everything is written, as one statement (ISO's
/// `SET` assigns all its items at once).
pub(super) fn apply_ops(
    store: &mut Store,
    batch: &Batch,
    ops: &[crate::ir::SetOp],
) -> Result<(), String> {
    let mut applied: Vec<Applied> = Vec::new();
    {
        for op in ops {
            if let (
                Col::Edges(ids),
                crate::ir::SetOp::AddLabel { .. } | crate::ir::SetOp::RemoveLabel { .. },
            ) = (batch.slot(op.slot()), op)
            {
                if ids.iter().any(|&id| id != u32::MAX) {
                    return Err(EDGE_LABEL_ERR.into());
                }
            }
            if !plain_elements(batch.slot(op.slot())) {
                general_op(store, batch, op, &mut applied)?;
                continue;
            }
            match op {
                crate::ir::SetOp::Set { slot, key, value } => {
                    let vals = eval(value, store, batch)?;
                    match batch.slot(*slot) {
                        Col::Nodes(ids) => {
                            let mut run = Vec::with_capacity(ids.len());
                            for (i, &id) in ids.iter().enumerate() {
                                // A string `id` is the element's fixed identity —
                                // re-keying it would break element_id / round-trip.
                                if key == "id" && node_id_is_identity(store, id) {
                                    return Err(ID_IMMUTABLE_ERR.into());
                                }
                                run.push((id, vals.value_at(i)));
                            }
                            applied.push(Applied::SetRun(key, run));
                        }
                        Col::Edges(eids) => {
                            let mut run = Vec::with_capacity(eids.len());
                            for (i, &e) in eids.iter().enumerate() {
                                if key == "id" && edge_id_is_identity(store, e) {
                                    return Err(ID_IMMUTABLE_ERR.into());
                                }
                                run.push((e, vals.value_at(i)));
                            }
                            applied.push(Applied::SetEdgeRun(key, run));
                        }
                        _ => {}
                    }
                }
                crate::ir::SetOp::Remove { slot, key } => match batch.slot(*slot) {
                    Col::Nodes(ids) => applied.push(Applied::RemoveRun(key, ids.clone())),
                    Col::Edges(eids) => applied.push(Applied::RemoveEdgeRun(key, eids.clone())),
                    _ => {}
                },
                crate::ir::SetOp::AddLabel { slot, label } => {
                    if let Col::Nodes(ids) = batch.slot(*slot) {
                        for &id in ids {
                            applied.push(Applied::AddLabel(id, label));
                        }
                    }
                }
                crate::ir::SetOp::RemoveLabel { slot, label } => {
                    if let Col::Nodes(ids) = batch.slot(*slot) {
                        for &id in ids {
                            applied.push(Applied::RemoveLabel(id, label));
                        }
                    }
                }
                crate::ir::SetOp::Delete { slot, detach } => match batch.slot(*slot) {
                    Col::Nodes(ids) => {
                        for &id in ids {
                            applied.push(Applied::DeleteNode(id, *detach));
                        }
                    }
                    Col::Edges(eids) => {
                        for &e in eids {
                            applied.push(Applied::DeleteEdge(e));
                        }
                    }
                    _ => {}
                },
            }
        }
    }
    // Write phase, as a TRANSACTION so a constraint violation rolls the whole
    // statement back — matching INSERT/_MERGE. Previously SET/REMOVE applied
    // with no recheck, so `SET u.email = <existing>` silently violated a
    // unique constraint and `REMOVE u.email` a required one.
    let scope = stmt_begin(store);
    // Pass 1: property writes and EDGE deletes. Node deletes are deferred to
    // pass 2 so an edge deleted here (`DELETE r, a, b`) leaves its endpoints
    // relationship-free before the non-DETACH node-delete check runs.
    let mut node_deletes: Vec<(u32, bool)> = Vec::new();
    for a in applied {
        match a {
            Applied::SetRun(key, writes) => store.set_props(key, writes),
            Applied::RemoveRun(key, nodes) => store.remove_props(key, nodes),
            Applied::AddLabel(node, label) => store.add_label(node, label),
            Applied::RemoveLabel(node, label) => store.remove_label(node, label),
            Applied::SetEdgeRun(key, writes) => store.set_edge_props(key, writes),
            Applied::RemoveEdgeRun(key, eids) => store.remove_edge_props(key, eids),
            Applied::DeleteEdge(eid) => {
                if let Some((u, v)) = store.edge_endpoints(eid) {
                    store.delete_edge(u, v, eid);
                }
            }
            Applied::DeleteNode(node, detach) => node_deletes.push((node, detach)),
        }
    }
    // Pass 2: node deletes. A non-DETACH delete of a node that still has
    // relationships is an error (Cypher/TS-engine semantics); DETACH deletes the
    // incident edges too (delete_node cascades). A node matched by several
    // rows is deleted once (skip if already gone).
    //
    // A DETACH batch goes to `delete_nodes`, which sweeps each label bucket ONCE for the whole
    // batch. Per node it was O(total nodes) — every delete `retain`ed every bucket and a node is
    // a member of the biggest one — so `MATCH (a:P) DETACH DELETE a` was O(deleted x total)
    // (item 442's measurement; item 443's fix).
    //
    // ONLY the DETACH batch. A non-DETACH delete's check reads the node's CURRENT relationships,
    // and an earlier node's detach in the same statement can legitimately leave a later one
    // relationship-free — so validating the whole set up front would reject a statement the
    // interleaved order accepts. That is a behaviour change, not an optimization, and the
    // comment above this pass already records that the edge deletes run first for the same
    // reason. The interleaved loop stays for those.
    let mut detach_batch: Vec<u32> = Vec::new();

    // A statement with NO `DETACH` delete batches too (item 2743). Deleting a node that has no relationships cannot
    // change any OTHER node's relationships, so with no detach in the pass, checking every node up front reads exactly
    // the state the interleaved loop reads — and on a violation both roll the whole statement back with the same
    // error. One at a time, `delete_nodes`' targeted arm `Vec::remove`d each victim from its sorted label bucket,
    // shifting the rest: 20,000 deletes in ascending id order shifted the whole bucket each time. The batch sweeps
    // each bucket once.
    if !node_deletes.iter().any(|&(_, detach)| detach) {
        let mut batch: Vec<u32> = Vec::with_capacity(node_deletes.len());
        for &(node, _) in &node_deletes {
            if !store.is_alive(node) {
                continue;
            }
            if !store.out(node).is_empty() || !store.inc(node).is_empty() {
                stmt_rollback(store, scope);
                return Err(
                    "E_INVALID_GRAPH_OP: cannot DELETE a node that still has relationships; \
                         use DETACH DELETE"
                        .into(),
                );
            }
            batch.push(node);
        }
        // A node matched by several rows appears more than once; `delete_nodes` deletes it once.
        store.delete_nodes(&batch);
        node_deletes.clear();
    }

    for (node, detach) in node_deletes {
        if !store.is_alive(node) {
            continue;
        }
        if detach {
            // `is_alive` is still true here: nothing in this batch has been applied yet, and a
            // node matched by several rows appears twice in `node_deletes` — which `delete_nodes`
            // handles, since `delete_node_inner` returns early on an already-tombstoned id.
            detach_batch.push(node);
            continue;
        }
        if !store.out(node).is_empty() || !store.inc(node).is_empty() {
            stmt_rollback(store, scope);
            return Err(
                "E_INVALID_GRAPH_OP: cannot DELETE a node that still has relationships; \
                         use DETACH DELETE"
                    .into(),
            );
        }
        store.delete_node(node);
    }

    store.delete_nodes(&detach_batch);
    // Declared-constraint checks: NOW if standalone, else deferred to the
    // enclosing transaction's COMMIT. Roll back on the first violation.
    if let Err(e) = check_deferred_if_standalone(store, scope) {
        stmt_rollback(store, scope);
        return Err(e);
    }
    stmt_commit(store, scope);
    Ok(())
}

/// It used to do nothing and say nothing (item 3779).
const EDGE_LABEL_ERR: &str = "E_NOT_IMPLEMENTED: this engine cannot change an edge's labels yet; \
     delete the edge and insert one with the label instead";

/// One op over a column that is not plain elements: nulls, or elements held as values.
fn general_op<'a>(
    store: &Store,
    batch: &Batch,
    op: &'a crate::ir::SetOp,
    applied: &mut Vec<Applied<'a>>,
) -> Result<(), String> {
    use crate::ir::SetOp;
    let col = batch.slot(op.slot());
    let (nodes, edges) = match col {
        // A column of nodes or edges holds bare ids, which say nothing of which of the two they are.
        Col::Nodes(ids) | Col::Edges(ids) => {
            let live = ids
                .iter()
                .copied()
                .enumerate()
                .filter(|&(_, id)| id != u32::MAX)
                .collect();
            if matches!(col, Col::Nodes(_)) {
                (live, Vec::new())
            } else {
                (Vec::new(), live)
            }
        }
        _ => targets(col, store),
    };
    let ids = |of: &[(usize, u32)]| of.iter().map(|&(_, id)| id).collect::<Vec<u32>>();
    match op {
        SetOp::Set { key, value, .. } => {
            let vals = eval(value, store, batch)?;
            if key == "id"
                && (nodes.iter().any(|&(_, n)| node_id_is_identity(store, n))
                    || edges.iter().any(|&(_, e)| edge_id_is_identity(store, e)))
            {
                return Err(ID_IMMUTABLE_ERR.into());
            }
            let run = |of: Vec<(usize, u32)>| {
                of.into_iter()
                    .map(|(i, id)| (id, vals.value_at(i)))
                    .collect()
            };
            applied.push(Applied::SetRun(key, run(nodes)));
            applied.push(Applied::SetEdgeRun(key, run(edges)));
        }
        SetOp::Remove { key, .. } => {
            applied.push(Applied::RemoveRun(key, ids(&nodes)));
            applied.push(Applied::RemoveEdgeRun(key, ids(&edges)));
        }
        SetOp::AddLabel { label, .. } => {
            applied.extend(nodes.iter().map(|&(_, n)| Applied::AddLabel(n, label)));
        }
        SetOp::RemoveLabel { label, .. } => {
            applied.extend(nodes.iter().map(|&(_, n)| Applied::RemoveLabel(n, label)));
        }
        SetOp::Delete { detach, .. } => {
            applied.extend(edges.iter().map(|&(_, e)| Applied::DeleteEdge(e)));
            applied.extend(nodes.iter().map(|&(_, n)| Applied::DeleteNode(n, *detach)));
        }
    }
    Ok(())
}

/// Execute a `_MERGE`: infer the key from a unique constraint, find the existing
/// node by its key values, and take the create or update path. Runs in a
/// transaction so a constraint violation (or a no-applicable-constraint error)
/// leaves the store untouched.
pub(super) fn execute_merge(
    store: &mut Store,
    label: &str,
    props: &[(String, Value)],
    on_create: &[(String, Expr)],
    on_update: &crate::ir::MergeUpdate,
    tail: Option<&crate::ir::Plan>,
) -> Result<Rows, String> {
    use crate::ir::MergeUpdate;
    let scope = stmt_begin(store);
    let have: Vec<String> = props.iter().map(|(k, _)| k.clone()).collect();
    let key_keys = match store.infer_merge_key(label, &have) {
        Ok(k) => k,
        Err(e) => {
            stmt_rollback(store, scope);
            return Err(e);
        }
    };
    // The pattern's key-tuple bytes, and a finder that matches an existing node.
    let want = key_bytes(&key_keys, |k| pattern_value(props, k));
    let found = store
        .nodes_with_label(label)
        .iter()
        .copied()
        .find(|&id| key_bytes(&key_keys, |k| store.prop(id, k)) == want);

    // The merged node's id, for a `_MERGE … RETURN` tail to project after commit.
    let merged_id;
    match found {
        Some(id) => {
            merged_id = id;
            match on_update {
                MergeUpdate::Nothing => {}
                MergeUpdate::Clobber => {
                    // Set every non-key payload property to the pattern's value.
                    for (k, v) in props {
                        if !key_keys.contains(k) {
                            store.set_prop(id, k, v.clone());
                        }
                    }
                }
                MergeUpdate::Set { assigns, filter } => {
                    let batch = Batch::of(vec![Col::Nodes(vec![id])]);
                    // Evaluate the gate and every assignment BEFORE mutating; a fault
                    // (e.g. a failed CAST) rolls the whole MERGE back rather than
                    // leaving the begun transaction open.
                    let gate = match filter.as_ref().map(|f| eval(f, store, &batch)).transpose() {
                        Ok(g) => g.is_none_or(|c| matches!(c.value_at(0), Value::Bool(true))),
                        Err(e) => {
                            stmt_rollback(store, scope);
                            return Err(e);
                        }
                    };
                    if gate {
                        let writes: Result<Vec<(String, Value)>, String> = assigns
                            .iter()
                            .map(|(k, e)| Ok((k.clone(), eval(e, store, &batch)?.value_at(0))))
                            .collect();
                        match writes {
                            Ok(writes) => {
                                for (k, v) in writes {
                                    store.set_prop(id, &k, v);
                                }
                            }
                            Err(e) => {
                                stmt_rollback(store, scope);
                                return Err(e);
                            }
                        }
                    }
                }
            }
        }
        None => {
            let props_ref: Vec<(&str, Value)> =
                props.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
            // As an INSERT: a string `id` is the node's identity, and is refused when taken (item 3753).
            let id = match insert_node_with_identity(store, &[label], &props_ref) {
                Ok(id) => id,
                Err(e) => {
                    stmt_rollback(store, scope);
                    return Err(e);
                }
            };
            merged_id = id;
            let batch = Batch::of(vec![Col::Nodes(vec![id])]);
            let writes: Result<Vec<(String, Value)>, String> = on_create
                .iter()
                .map(|(k, e)| Ok((k.clone(), eval(e, store, &batch)?.value_at(0))))
                .collect();
            match writes {
                Ok(writes) => {
                    for (k, v) in writes {
                        store.set_prop(id, &k, v);
                    }
                }
                Err(e) => {
                    stmt_rollback(store, scope);
                    return Err(e);
                }
            }
        }
    }

    if let Err(e) = check_deferred_if_standalone(store, scope) {
        stmt_rollback(store, scope);
        return Err(e);
    }
    stmt_commit(store, scope);

    // `_MERGE … RETURN <items>`: seed the merged node at slot 0 and project the read
    // tail against the committed store (a Row-seeded projection, like InsertReturn).
    match tail {
        Some(tail) => {
            let seed = Batch::of(vec![Col::Nodes(vec![merged_id])]);
            let store_ref: &Store = store;
            let batch = super::pull_body(tail, store_ref, &seed)?;
            Ok(super::rows_from_batch(tail, &batch, store_ref))
        }
        None => Ok(empty_rows()),
    }
}

/// Resolve a `_MERGE` edge endpoint: the vertex whose inferred unique key matches
/// the pattern's `props`. A missing key or no match is an error (mirrors the TS
/// engine's `resolveMergeEndpoint`).
fn resolve_merge_endpoint(
    store: &Store,
    label: &str,
    props: &[(String, Value)],
) -> Result<u32, String> {
    let have: Vec<String> = props.iter().map(|(k, _)| k.clone()).collect();
    let key_keys = store.infer_merge_key(label, &have)?;
    let want = key_bytes(&key_keys, |k| pattern_value(props, k));
    store
        .nodes_with_label(label)
        .iter()
        .copied()
        .find(|&id| key_bytes(&key_keys, |k| store.prop(id, k)) == want)
        .ok_or_else(|| {
            format!(
                "E_INVALID_GRAPH_OP: _MERGE endpoint (:{label} {{…}}) not found — its key must match an existing vertex"
            )
        })
}

/// Execute a `_MERGE` edge upsert: resolve both endpoints by their unique key,
/// then upsert the single edge between them keyed by (from, to, `etype`).
#[allow(clippy::too_many_arguments)]
pub(super) fn execute_merge_edge(
    store: &mut Store,
    start_label: &str,
    start_props: &[(String, Value)],
    end_label: &str,
    end_props: &[(String, Value)],
    dir: Dir,
    etype: &str,
    edge_props: &[(String, Value)],
    on_create: &[(usize, String, Expr)],
    on_update: &crate::ir::MergeEdgeUpdate,
) -> Result<Rows, String> {
    use crate::ir::MergeEdgeUpdate;
    let scope = stmt_begin(store);

    let start_id = match resolve_merge_endpoint(store, start_label, start_props) {
        Ok(id) => id,
        Err(e) => {
            stmt_rollback(store, scope);
            return Err(e);
        }
    };
    let end_id = match resolve_merge_endpoint(store, end_label, end_props) {
        Ok(id) => id,
        Err(e) => {
            stmt_rollback(store, scope);
            return Err(e);
        }
    };
    // The pattern positions (start=slot 0, end=slot 1) are fixed; direction only
    // decides which is the edge's tail vs head.
    let (from, to) = match dir {
        Dir::In => (end_id, start_id),
        _ => (start_id, end_id),
    };

    let existing = store
        .out(from)
        .iter()
        .find(|a| a.nbr == to && store.edge_type_name(a.eid).as_deref() == Some(etype))
        .map(|a| a.eid);

    let (eid, created) = match existing {
        Some(e) => (e, false),
        None => match create_edge(store, from, to, etype, edge_props) {
            Ok(e) => (e, true),
            Err(e) => {
                stmt_rollback(store, scope);
                return Err(e);
            }
        },
    };

    // slot 0 = start node, slot 1 = end node, slot 2 = edge — the disposition
    // expressions read and write through this batch.
    let batch = Batch::of(vec![
        Col::Nodes(vec![start_id]),
        Col::Nodes(vec![end_id]),
        Col::Edges(vec![eid]),
    ]);

    // Evaluate every assignment BEFORE mutating, so a fault rolls the whole MERGE
    // back rather than leaving a partial write.
    let eval_writes = |store: &Store,
                       assigns: &[(usize, String, Expr)]|
     -> Result<Vec<(usize, String, Value)>, String> {
        assigns
            .iter()
            .map(|(slot, k, e)| Ok((*slot, k.clone(), eval(e, store, &batch)?.value_at(0))))
            .collect()
    };
    let apply = |store: &mut Store, writes: Vec<(usize, String, Value)>| {
        for (slot, k, v) in writes {
            match slot {
                0 => store.set_prop(start_id, &k, v),
                1 => store.set_prop(end_id, &k, v),
                _ => store.set_edge_prop(eid, &k, v),
            }
        }
    };

    if created {
        match eval_writes(store, on_create) {
            Ok(w) => apply(store, w),
            Err(e) => {
                stmt_rollback(store, scope);
                return Err(e);
            }
        }
    } else {
        match on_update {
            MergeEdgeUpdate::Nothing => {}
            MergeEdgeUpdate::Clobber => {
                for (k, v) in edge_props {
                    store.set_edge_prop(eid, k, v.clone());
                }
            }
            MergeEdgeUpdate::Set { assigns, filter } => {
                let gate = match filter.as_ref().map(|f| eval(f, store, &batch)).transpose() {
                    Ok(g) => g.is_none_or(|c| matches!(c.value_at(0), Value::Bool(true))),
                    Err(e) => {
                        stmt_rollback(store, scope);
                        return Err(e);
                    }
                };
                if gate {
                    match eval_writes(store, assigns) {
                        Ok(w) => apply(store, w),
                        Err(e) => {
                            stmt_rollback(store, scope);
                            return Err(e);
                        }
                    }
                }
            }
        }
    }

    if let Err(e) = check_deferred_if_standalone(store, scope) {
        stmt_rollback(store, scope);
        return Err(e);
    }
    stmt_commit(store, scope);
    Ok(empty_rows())
}

/// Whether node `n`'s `id` PROPERTY is its identity — a string equal to its external
/// id (as set by `INSERT (:P {id: 'x'})`). Such an id is fixed at creation, so a
/// `SET n.id` is rejected; a numeric / absent / divergent `id` is an ordinary,
/// SET-able property. Stateless, matching the TS engine's `vertex_id_is_identity`.
fn node_id_is_identity(store: &Store, n: u32) -> bool {
    if let Value::Str(s) = store.prop(n, "id") {
        store
            .node_ext_id(n)
            .is_some_and(|ext| ext.as_ref() == s.as_ref())
    } else {
        false
    }
}

/// The edge analogue of [`node_id_is_identity`] — matching the TS engine's `edge_id_is_identity`.
fn edge_id_is_identity(store: &Store, e: u32) -> bool {
    if let Value::Str(s) = store.edge_prop(e, "id") {
        store
            .edge_ext_id(e)
            .is_some_and(|ext| ext.as_ref() == s.as_ref())
    } else {
        false
    }
}

/// Create a node for an INSERT, honoring a string `id` property as the element's
/// EXTERNAL identity (like the TS engine's `insert_vertex_with_id`): a string `id` becomes the
/// node's external id — unique across the graph, a duplicate is a constraint violation
/// — AND is still stored as an ordinary property (`RETURN n.id` works). A non-string
/// or absent `id` mints a synthetic external id. (Numeric `id` stays a plain property.)
pub(super) fn insert_node_with_identity(
    store: &mut Store,
    labels: &[&str],
    props: &[(&str, Value)],
) -> Result<u32, String> {
    if let Some((_, Value::Str(id))) = props.iter().find(|(k, _)| *k == "id") {
        if store.node_by_ext(id).is_some() {
            return Err(ID_DUP_ERR.into());
        }
        let ext: std::sync::Arc<str> = std::sync::Arc::from(id.as_ref());
        return Ok(store.add_node_with_id(&ext, labels, props));
    }
    crate::stack::check_insert_id(store)?;
    Ok(store.add_node(labels, props))
}

/// Create an edge for an INSERT, honoring a string `id` property as its external
/// identity (like the TS engine's `insert_edge_with_id`): a string `id` becomes the edge's
/// external id — unique among edges, a duplicate is a constraint violation — and is
/// still stored as a property. A non-string / absent `id` mints a synthetic edge id.
/// Sets the edge's properties in either case.
pub(super) fn insert_edge_with_identity(
    store: &mut Store,
    from: u32,
    to: u32,
    etype: &str,
    props: &[(String, Value)],
) -> Result<u32, String> {
    let eid = if let Some((_, Value::Str(id))) = props.iter().find(|(k, _)| k == "id") {
        if store.edge_by_ext(id).is_some() {
            return Err(ID_DUP_ERR.into());
        }
        let ext: std::sync::Arc<str> = std::sync::Arc::from(id.as_ref());
        store.add_edge_with_id(&ext, from, to, etype)
    } else {
        crate::stack::check_insert_id(store)?;
        store.add_edge(from, to, etype)
    };
    for (k, v) in props {
        store.set_edge_prop(eid, k, v.clone());
    }
    Ok(eid)
}

/// Create an edge for `addE` or an edge `_MERGE`. Those take a string `id` as a plain property and mint the edge's
/// identity, in both engines, except in a stacked transaction, where a minted one would change on every rerun.
pub(super) fn create_edge(
    store: &mut Store,
    from: u32,
    to: u32,
    etype: &str,
    props: &[(String, Value)],
) -> Result<u32, String> {
    if store.is_stacked() {
        return insert_edge_with_identity(store, from, to, etype, props);
    }
    let eid = store.add_edge(from, to, etype);
    for (k, v) in props {
        store.set_edge_prop(eid, k, v.clone());
    }
    Ok(eid)
}

/// `Plan::Insert` and `Plan::InsertReturn`.
pub(super) fn run_insert(
    store: &mut Store,
    nodes: &[crate::ir::InsertNode],
    edges: &[crate::ir::InsertEdge],
) -> Result<Vec<u32>, String> {
    // In a transaction so a constraint violation (or a duplicate string `id`) rolls
    // the whole INSERT back rather than leaving a partial write.
    let scope = stmt_begin(store);
    let result = (|| -> Result<Vec<u32>, String> {
        let mut ids = Vec::with_capacity(nodes.len());
        for spec in nodes {
            let labels: Vec<&str> = spec.labels.iter().map(String::as_str).collect();
            let props: Vec<(&str, Value)> = spec
                .props
                .iter()
                .map(|(k, v)| (k.as_str(), v.clone()))
                .collect();
            ids.push(insert_node_with_identity(store, &labels, &props)?);
        }
        for e in edges {
            insert_edge_with_identity(store, ids[e.from], ids[e.to], &e.etype, &e.props)?;
        }
        // Enforce the declared constraints this INSERT could have violated (unique,
        // required, type, cardinality, validators, invariants) — NOW if standalone,
        // else DEFERRED to the enclosing transaction's COMMIT.
        check_deferred_if_standalone(store, scope)?;
        Ok(ids)
    })();
    match result {
        Ok(ids) => {
            stmt_commit(store, scope);
            Ok(ids)
        }
        Err(e) => {
            stmt_rollback(store, scope);
            Err(e)
        }
    }
}

const NULL_END_ERR: &str =
    "E_INVALID_GRAPH_OP: an end of the edge that INSERT creates is not a node";

/// `Plan::InsertFrom` — a row-driven INSERT (`FOR … INSERT`, `MATCH … INSERT`).
/// Evaluate the templates' property expressions over the input rows (read phase,
/// immutable borrow), then create each row's nodes/edges (write phase). The whole
/// statement is ONE atomic scope — a constraint violation on any row rolls back
/// EVERY row (so `FOR x IN [1,2] INSERT (:U {id:'dup'})` under a unique constraint
/// leaves zero rows), matching `run_insert`'s per-statement atomicity.
pub(super) fn run_insert_from(
    store: &mut Store,
    input: &Plan,
    nodes: &[crate::ir::InsertNodeExpr],
    edges: &[crate::ir::InsertEdgeExpr],
) -> Result<(), String> {
    // Read phase: pull the rows and materialize every template property to an OWNED
    // per-row value vector, so the immutable borrow ends before the write phase.
    let (node_props, edge_props, bound_ids, nrows) = {
        let batch = pull(input, store, needs_lineage(input))?;
        let nrows = batch.rows();
        let eval_props = |props: &[(String, Expr)]| -> Result<Vec<(String, Vec<Value>)>, String> {
            props
                .iter()
                .map(|(k, e)| {
                    let col = eval(e, store, &batch)?;
                    Ok((k.clone(), (0..nrows).map(|i| col.value_at(i)).collect()))
                })
                .collect()
        };
        let node_props: Vec<_> = nodes
            .iter()
            .map(|n| eval_props(&n.props))
            .collect::<Result<_, _>>()?;
        let edge_props: Vec<_> = edges
            .iter()
            .map(|e| eval_props(&e.props))
            .collect::<Result<_, _>>()?;
        // A bound pattern node (`MATCH (a) INSERT (a)-[:E]->…`) resolves to the matched
        // node ids at its slot — captured per row now, used instead of creating a node.
        let bound_ids: Vec<Option<Vec<u32>>> = nodes
            .iter()
            .map(|n| {
                n.bound
                    .map(|slot| match batch.slot(slot) {
                        Col::Nodes(ids) => Ok(ids.clone()),
                        _ => {
                            Err("INSERT references a bound variable that is not a node".to_string())
                        }
                    })
                    .transpose()
            })
            .collect::<Result<_, _>>()?;
        (node_props, edge_props, bound_ids, nrows)
    };
    // Write phase: create every row's nodes/edges under one per-statement scope. A
    // string `id` property is the node's external identity (unique) — a duplicate
    // (across rows or with an existing node) rolls back EVERY row.
    let scope = stmt_begin(store);
    let result = (|| -> Result<(), String> {
        for i in 0..nrows {
            let mut row_ids = Vec::with_capacity(nodes.len());
            for (t, n) in nodes.iter().enumerate() {
                // A bound reference reuses the matched node's id; otherwise create one.
                if let Some(ids) = &bound_ids[t] {
                    if ids[i] == u32::MAX {
                        return Err(NULL_END_ERR.into());
                    }
                    row_ids.push(ids[i]);
                    continue;
                }
                let labels: Vec<&str> = n.labels.iter().map(String::as_str).collect();
                let props: Vec<(&str, Value)> = node_props[t]
                    .iter()
                    .map(|(k, vals)| (k.as_str(), vals[i].clone()))
                    .collect();
                row_ids.push(insert_node_with_identity(store, &labels, &props)?);
            }
            for (t, e) in edges.iter().enumerate() {
                let row_props: Vec<(String, Value)> = edge_props[t]
                    .iter()
                    .map(|(k, vals)| (k.clone(), vals[i].clone()))
                    .collect();
                insert_edge_with_identity(
                    store,
                    row_ids[e.from],
                    row_ids[e.to],
                    &e.etype,
                    &row_props,
                )?;
            }
        }
        check_deferred_if_standalone(store, scope)
    })();
    if let Err(err) = result {
        stmt_rollback(store, scope);
        return Err(err);
    }
    stmt_commit(store, scope);
    Ok(())
}

/// Whether `plan`'s root is a write (INSERT / SET / REMOVE / DELETE / _MERGE /
/// addE). A write must run through [`execute`] (mutable store); a read goes through
/// the immutable [`try_run`] path. The C ABI's `lnk_query` routes on this.
// Only the `capi` ffi layer consults it; without that feature it is unused.
#[cfg_attr(not(feature = "capi"), allow(dead_code))]
pub(crate) fn is_write(plan: &Plan) -> bool {
    match plan {
        Plan::Insert { .. }
        | Plan::InsertFrom { .. }
        | Plan::InsertReturn { .. }
        | Plan::Update { .. }
        | Plan::UpdateReturn { .. }
        | Plan::Merge { .. }
        | Plan::MergeEdge { .. }
        | Plan::AddEdge { .. }
        | Plan::AddEdgeStep { .. }
        | Plan::AddVertexStep { .. }
        | Plan::Staged(_) => true,
        // A `union(<writes>)` (Gremlin `union(addV(...), addV(...))`, or a write `choose`
        // lowered to `union(<write>, <passthrough>)`) is a write if EITHER arm is — the
        // passthrough read arm rides along in `write_frontier`.
        Plan::Union { left, right, .. } => is_write(left) || is_write(right),
        // `fail()` is a read barrier, but it can wrap a write (`addV().fail()`); route on
        // the input so the write still reaches `execute`.
        Plan::Fail { input, .. } => is_write(input),
        _ => false,
    }
}
