//! Running a [`Plan::Staged`]: a GQL statement that reads, writes and reads again (item 3779).
//!
//! Each stage takes the rows the one before it left and hands on its own. A read runs over the store as the writes before
//! it left it. The whole is one statement: if any part of it fails, none of its writes stay.
use super::*;
use crate::ir::{InsertItem, Merge, MergeEnd, MergeFound, Stage};

pub(super) fn run_staged(store: &mut Store, stages: &[Stage]) -> Result<Rows, String> {
    let scope = stmt_begin(store);
    // A later read may see a row whose edge is gone by then: a deleted edge reads as having no properties (item 3724).
    store.set_eager_edge_cells(true);
    let out = run_stages(store, stages, None).and_then(|batch| {
        let rows = match crate::ir::stage_names(stages) {
            Some(names) => rows_named(Some(names), &batch, store),
            None => empty_rows(),
        };
        check_deferred_if_standalone(store, scope)?;
        Ok(rows)
    });
    store.set_eager_edge_cells(false);
    match out {
        Ok(rows) => {
            stmt_commit(store, scope);
            Ok(rows)
        }
        Err(e) => {
            stmt_rollback(store, scope);
            Err(e)
        }
    }
}

/// The rows `stages` leave, from `seed`, or on their own without one.
fn run_stages(store: &mut Store, stages: &[Stage], seed: Option<Batch>) -> Result<Batch, String> {
    let mut rows = seed;
    for stage in stages {
        let out = match (stage, rows) {
            (Stage::Read(plan), None) => pull(plan, store, needs_lineage(plan))?,
            (Stage::Read(plan), Some(rows)) => pull_body(plan, store, &rows)?,
            (
                Stage::Combine {
                    left,
                    right,
                    all,
                    op,
                },
                rows,
            ) => {
                let l = run_stages(store, left, rows.clone())?;
                let r = run_stages(store, right, rows)?;
                rowwise::combine_bodies(&l, &r, *op, *all, store)
            }
            (write, rows) => {
                let rows = match rows {
                    Some(rows) => rows,
                    None => pull(&Plan::Row, store, false)?,
                };
                write_stage(store, write, write::hold_elements(rows, store))?
            }
        };
        // What a path variable needs of the walk is in a column by now.
        rows = Some(Batch::of(out.slots));
    }
    Ok(rows.unwrap_or_else(|| Batch::of(Vec::new())))
}

fn write_stage(store: &mut Store, stage: &Stage, mut rows: Batch) -> Result<Batch, String> {
    match stage {
        Stage::Update(ops) => write::apply_ops(store, &rows, ops)?,
        Stage::Insert { base, items } => {
            pad(&mut rows, *base);
            for item in items {
                let made = insert_item(store, &rows, item)?;
                rows.slots.push(made);
            }
        }
        Stage::Merge { base, merge } => {
            pad(&mut rows, *base);
            return merge_rows(store, &rows, merge);
        }
        Stage::Call {
            base,
            body,
            width,
            optional,
            fresh,
        } => {
            pad(&mut rows, *base);
            return call_rows(store, &rows, body, *width, *optional, *fresh);
        }
        Stage::Procedure {
            base,
            name,
            config,
            key,
            columns,
            optional,
        } => {
            let n = rows.rows();
            pad(&mut rows, *base);
            let (nodes, values) = procedure(store, name, config)?;
            let found = values.len();
            let op = crate::ir::SetOp::Set {
                slot: 0,
                key: key.clone(),
                value: Expr::Slot(1),
            };
            let result = Batch::of(vec![Col::Nodes(nodes), Col::Gen(values)]);
            write::apply_ops(store, &result, &[op])?;
            let [nodes, values] = &result.slots[..] else {
                return Err("E_INTERNAL: a procedure has two columns".into());
            };
            let (keep, from): (Vec<usize>, Vec<Option<usize>>) = if found == 0 && *optional {
                ((0..n).collect(), vec![None; n])
            } else {
                (0..n)
                    .flat_map(|i| (0..found).map(move |r| (i, Some(r))))
                    .unzip()
            };
            let mut slots: Vec<Col> = rows.slots.iter().map(|c| c.gather(&keep)).collect();
            slots.extend(columns.iter().map(|&value| {
                let of = if value { values } else { nodes };
                match from.iter().copied().collect::<Option<Vec<usize>>>() {
                    Some(from) => of.gather(&from),
                    None => Col::Gen(vec![Value::Null; from.len()]),
                }
            }));
            return guard_intermediate(Batch::of(slots), store);
        }
        Stage::Read(_) | Stage::Combine { .. } => {
            return Err("E_INTERNAL: a read is not a write stage".into())
        }
    }
    Ok(rows)
}

/// Give `rows` exactly `width` columns, so that what is appended lands where the parser said.
fn pad(rows: &mut Batch, width: usize) {
    let n = rows.rows();
    rows.slots
        .resize_with(width, || Col::Gen(vec![Value::Null; n]));
}

fn one_row(rows: &Batch, i: usize) -> Batch {
    Batch::of(rows.slots.iter().map(|c| c.gather(&[i])).collect())
}

/// `props` for each row.
fn prop_columns(
    store: &Store,
    rows: &Batch,
    props: &[(String, Expr)],
) -> Result<Vec<(String, Col)>, String> {
    props
        .iter()
        .map(|(k, e)| Ok((k.clone(), eval(e, store, rows)?)))
        .collect()
}

fn props_at(cols: &[(String, Col)], i: usize) -> Vec<(String, Value)> {
    cols.iter()
        .map(|(k, c)| (k.clone(), c.value_at(i)))
        .collect()
}

/// The node in column `slot` of row `i`.
fn node_at(store: &Store, rows: &Batch, slot: usize, i: usize, what: &str) -> Result<u32, String> {
    let node = match rows.slot(slot) {
        Col::Nodes(ids) => Some(ids[i]).filter(|&id| id != u32::MAX),
        Col::Edges(_) => None,
        other => match evaluator::element_ref(other.value_at(i), store) {
            Value::Node(id) => Some(id),
            _ => None,
        },
    };
    match node {
        Some(id) if store.is_alive(id) => Ok(id),
        _ => Err(format!(
            "E_INVALID_GRAPH_OP: an end of the edge that {what} creates is not a node"
        )),
    }
}

/// Create one item for every row. Returns its column.
fn insert_item(store: &mut Store, rows: &Batch, item: &InsertItem) -> Result<Col, String> {
    let n = rows.rows();
    let mut ids = Vec::with_capacity(n);
    match item {
        InsertItem::Node { labels, props } => {
            let cols = prop_columns(store, rows, props)?;
            let labels: Vec<&str> = labels.iter().map(String::as_str).collect();
            for i in 0..n {
                let props: Vec<(&str, Value)> = cols
                    .iter()
                    .map(|(k, c)| (k.as_str(), c.value_at(i)))
                    .collect();
                ids.push(write::insert_node_with_identity(store, &labels, &props)?);
            }
            Ok(Col::Nodes(ids))
        }
        InsertItem::Edge {
            from,
            to,
            etype,
            props,
        } => {
            let cols = prop_columns(store, rows, props)?;
            for i in 0..n {
                let from = node_at(store, rows, *from, i, "INSERT")?;
                let to = node_at(store, rows, *to, i, "INSERT")?;
                let props = props_at(&cols, i);
                ids.push(write::insert_edge_with_identity(
                    store, from, to, etype, &props,
                )?);
            }
            Ok(Col::Edges(ids))
        }
    }
}

/// `body` for each row, its columns after the row's own.
fn call_rows(
    store: &mut Store,
    rows: &Batch,
    body: &[Stage],
    width: usize,
    optional: bool,
    fresh: bool,
) -> Result<Batch, String> {
    let returns = crate::ir::stage_names(body).is_some();
    let mut keep: Vec<usize> = Vec::new();
    let mut subs: Vec<Batch> = Vec::new();
    for i in 0..rows.rows() {
        let seed = (!fresh).then(|| {
            let mut one = one_row(rows, i);
            one.slots.push(Col::Num(vec![i as f64]));
            one
        });
        let out = run_stages(store, body, seed)?;
        let n = if returns { out.rows() } else { 0 };
        if n > 0 {
            keep.extend(std::iter::repeat_n(i, n));
            subs.push(out);
        } else if optional {
            keep.push(i);
            subs.push(Batch::of(vec![Col::Gen(vec![Value::Null]); width.max(1)]));
        }
    }
    let mut slots: Vec<Col> = rows.slots.iter().map(|c| c.gather(&keep)).collect();
    let mut added = concat_batches(&subs, store).slots;
    added.resize_with(width, || Col::Gen(vec![Value::Null; keep.len()]));
    slots.extend(added);
    guard_intermediate(Batch::of(slots), store)
}

/// The nodes of one label by their key, so that a `_MERGE` over many rows does not look through the label for each.
struct Keyed {
    label: String,
    keys: Vec<String>,
    found: FnvMap<Vec<u8>, u32>,
}

impl Keyed {
    fn read(store: &Store, label: &str, props: &[(String, Value)]) -> Result<Self, String> {
        let have: Vec<String> = props.iter().map(|(k, _)| k.clone()).collect();
        let keys = store.infer_merge_key(label, &have)?;
        let mut found = FnvMap::default();
        for &id in store.nodes_with_label(label) {
            found
                .entry(key_bytes(&keys, |k| store.prop(id, k)))
                .or_insert(id);
        }
        Ok(Self {
            label: label.to_owned(),
            keys,
            found,
        })
    }

    fn bytes(&self, props: &[(String, Value)]) -> Vec<u8> {
        key_bytes(&self.keys, |k| pattern_value(props, k))
    }

    /// Could `ops` change which node a key finds?
    fn moved_by(&self, ops: &[crate::ir::SetOp]) -> bool {
        ops.iter().any(|op| match op {
            crate::ir::SetOp::Set { key, .. } | crate::ir::SetOp::Remove { key, .. } => {
                self.keys.contains(key)
            }
            _ => true,
        })
    }
}

/// The table for `label`, read again only when something may have changed it.
fn keyed<'a>(
    tables: &'a mut Vec<Keyed>,
    store: &Store,
    label: &str,
    props: &[(String, Value)],
) -> Result<&'a mut Keyed, String> {
    let at = match tables.iter().position(|t| t.label == label) {
        Some(at) => at,
        None => {
            tables.push(Keyed::read(store, label, props)?);
            tables.len() - 1
        }
    };
    Ok(&mut tables[at])
}

fn merge_rows(store: &mut Store, rows: &Batch, merge: &Merge) -> Result<Batch, String> {
    let n = rows.rows();
    let mut tables: Vec<Keyed> = Vec::new();
    let mut out: Vec<Batch> = Vec::with_capacity(n);
    for i in 0..n {
        let mut row = one_row(rows, i);
        let (created, defaults) = match &merge.edge {
            None => merge_node(store, &mut row, &merge.start, &mut tables)?,
            Some((edge, end)) => {
                merge_edge(store, &mut row, (&merge.start, edge, end), &mut tables)?
            }
        };
        let ops = match (&merge.on_update, created) {
            (_, true) => &merge.on_create,
            (MergeFound::Nothing, false) => &Vec::new(),
            (MergeFound::Clobber, false) => &defaults,
            (MergeFound::Set { ops, filter }, false) => {
                let passes = match filter {
                    Some(f) => matches!(eval(f, store, &row)?.value_at(0), Value::Bool(true)),
                    None => true,
                };
                if passes {
                    ops
                } else {
                    &Vec::new()
                }
            }
        };
        if !ops.is_empty() {
            write::apply_ops(store, &row, ops)?;
            tables.retain(|t| !t.moved_by(ops));
        }
        out.push(row);
    }
    if out.is_empty() {
        let mut none = rows.clone();
        let base = none.slots.len();
        pad(&mut none, base + if merge.edge.is_some() { 3 } else { 1 });
        return Ok(none);
    }
    Ok(concat_batches(&out, store))
}

/// Find or create the node of a `_MERGE`, and append it to `row`. Returns whether it was created, and what the default
/// for one that was there assigns: every property of the pattern but the key.
fn merge_node(
    store: &mut Store,
    row: &mut Batch,
    node: &MergeEnd,
    tables: &mut Vec<Keyed>,
) -> Result<(bool, Vec<crate::ir::SetOp>), String> {
    let MergeEnd::Keyed { label, props } = node else {
        return Err("E_INVALID_GRAPH_OP: a _MERGE node needs a label and its key".into());
    };
    let props = props_at(&prop_columns(store, row, props)?, 0);
    let table = keyed(tables, store, label, &props)?;
    let key = table.bytes(&props);
    let (id, created) = match table.found.get(&key) {
        Some(&id) => (id, false),
        None => {
            let named: Vec<(&str, Value)> =
                props.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
            let id = write::insert_node_with_identity(store, &[label], &named)?;
            table.found.insert(key, id);
            (id, true)
        }
    };
    let slot = row.slots.len();
    let defaults = props
        .into_iter()
        .filter(|(k, _)| !table.keys.contains(k))
        .map(|(key, v)| crate::ir::SetOp::Set {
            slot,
            key,
            value: Expr::Lit(v),
        })
        .collect();
    row.slots.push(Col::Nodes(vec![id]));
    Ok((created, defaults))
}

/// The edge form: both ends must be there. Appends the two ends and the edge.
fn merge_edge(
    store: &mut Store,
    row: &mut Batch,
    (start, edge, end): (&MergeEnd, &crate::ir::MergeEdge, &MergeEnd),
    tables: &mut Vec<Keyed>,
) -> Result<(bool, Vec<crate::ir::SetOp>), String> {
    let mut resolve = |end: &MergeEnd| -> Result<u32, String> {
        match end {
            MergeEnd::Bound(slot) => node_at(store, row, *slot, 0, "_MERGE"),
            MergeEnd::Keyed { label, props } => {
                let props = props_at(&prop_columns(store, row, props)?, 0);
                let table = keyed(tables, store, label, &props)?;
                table.found.get(&table.bytes(&props)).copied().ok_or_else(|| {
                    format!(
                        "E_INVALID_GRAPH_OP: _MERGE endpoint (:{label} {{…}}) not found — its key must match an existing vertex"
                    )
                })
            }
        }
    };
    let (start, end) = (resolve(start)?, resolve(end)?);
    let (from, to) = match edge.dir {
        Dir::In => (end, start),
        _ => (start, end),
    };
    let props = props_at(&prop_columns(store, row, &edge.props)?, 0);
    let there = store
        .out(from)
        .iter()
        .find(|a| a.nbr == to && store.edge_type_name(a.eid).as_deref() == Some(&*edge.etype))
        .map(|a| a.eid);
    let eid = match there {
        Some(eid) => eid,
        None => write::create_edge(store, from, to, &edge.etype, &props)?,
    };
    row.slots.push(Col::Nodes(vec![start]));
    row.slots.push(Col::Nodes(vec![end]));
    let slot = row.slots.len();
    row.slots.push(Col::Edges(vec![eid]));
    let defaults = props
        .into_iter()
        .map(|(key, v)| crate::ir::SetOp::Set {
            slot,
            key,
            value: Expr::Lit(v),
        })
        .collect();
    Ok((there.is_none(), defaults))
}
