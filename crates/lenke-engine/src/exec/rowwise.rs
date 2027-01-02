//! Subquery bodies beyond a plain chain of hops (item 3779): the steps `pull_body` hands on, and the one that runs a
//! body per outer row.
use super::*;

/// The steps of a subquery body that `pull_body` has no arm for. They are here, not there, because that function's code
/// layout is measured (see `pull`).
#[inline(never)]
pub(super) fn pull_body_more(plan: &Plan, store: &Store, seed: &Batch) -> Result<Batch, String> {
    Ok(match plan {
        Plan::EachRow {
            input,
            body,
            width,
            reads,
        } => each_row(&pull_body(input, store, seed)?, body, *width, reads, store)?,
        // The right side never reads the outer row (its own `Plan::Row`, if any, is the unit row), so it runs once.
        Plan::Join { left, right, on } => {
            let left = pull_body(left, store, seed)?;
            let mut right = pull(right, store, needs_lineage(right))?;
            right.lineage = None;
            guard_intermediate(hash_join(&left, &right, on), store)?
        }
        Plan::CallInline {
            input,
            body,
            yields,
            outer_width,
            optional,
            parts,
        } => call_inline_on(
            pull_body(input, store, seed)?,
            store,
            body,
            yields,
            *outer_width,
            *optional,
            parts,
        )?,
        Plan::OptionalExpand {
            input,
            from,
            dir,
            edge_label,
            keep_source,
            bind_edge,
            landing_pred,
        } => optional_expand(
            &pull_body(input, store, seed)?,
            store,
            *from,
            *dir,
            edge_label,
            *keep_source,
            *bind_edge,
            landing_pred.as_deref(),
        )?,
        Plan::OptionalScan {
            input,
            label,
            filters,
            node_slot: _,
        } => optional_scan(
            &pull_body(input, store, seed)?,
            store,
            label.as_deref(),
            filters,
        )?,
        Plan::RepeatGroup {
            input,
            from,
            dir,
            edge_label,
            min,
            max,
            mode,
            endpoint_slot: _,
            group_binds,
            k,
            path_need,
            per_rep_pred,
        } => var_length(
            &pull_body(input, store, seed)?,
            store,
            *from,
            *dir,
            edge_label,
            *min,
            *max,
            *mode,
            group_binds,
            per_rep_pred.as_deref(),
            *k,
            None,
            None,
            false,
            *path_need,
        )?,
        Plan::ShortestPath {
            input,
            from,
            dir,
            edge_label,
            min,
            max,
            selector,
            edge_pred,
            path_need,
        } => shortest_path(
            &pull_body(input, store, seed)?,
            store,
            *from,
            *dir,
            edge_label,
            *min,
            *max,
            *selector,
            edge_pred.as_deref(),
            None,
            *path_need,
        )?,
        Plan::NestedGroup {
            input,
            from,
            unit,
            min,
            max,
            mode,
            endpoint_slot: _,
            bind_slots,
            path_need,
            per_rep_pred,
        } => nested_group(
            &pull_body(input, store, seed)?,
            store,
            *from,
            unit,
            *min,
            *max,
            *mode,
            bind_slots,
            per_rep_pred.as_deref(),
            seed.lineage.is_some(),
            *path_need,
        ),
        Plan::Union {
            left,
            right,
            all,
            op,
        } => {
            let l = pull_body(left, store, seed)?;
            let r = pull_body(right, store, seed)?;
            combine_bodies(&l, &r, *op, *all, store)
        }
        other => {
            // Name the operator; do NOT print it. `{other:?}` here dumped the whole
            // subtree — slots, predicates, the lot — at a user who wrote a traversal,
            // which reads as a crash rather than as "that shape isn't supported here".
            return Err(format!(
                "E_UNSUPPORTED: this traversal is not supported inside a filter body \
                 (Gremlin `where(…)` / `filter(…)`, GQL `EXISTS {{ … }}`): the \
                 `{}` operator cannot run there. A filter body walks and tests; lift a \
                 branching or reordering step (union/choose/order/local) out of it, or \
                 end the body in count()/fold().",
                other.op_name()
            ));
        }
    })
}

/// The rows of a part of a plan that is run by itself. The part may hold a path that a condition or column of its own
/// reads, and without the walk recorded that path is null: counts over `MATCH p = …, (b) WHERE path_length(p) = 1` were
/// 0 (item 3779).
pub(super) fn pull_alone(plan: &Plan, store: &Store) -> Result<Batch, String> {
    pull(plan, store, needs_lineage(plan))
}

/// One row of `width` nulls for a query that gave none, each column of the kind it has in `empty`.
pub(super) fn null_row(empty: &Batch, width: usize) -> Batch {
    Batch::of(
        (0..width)
            .map(|i| match empty.slots.get(i) {
                Some(Col::Edges(_)) => Col::Edges(vec![u32::MAX]),
                Some(Col::Nodes(_)) | None => Col::Nodes(vec![u32::MAX]),
                Some(_) => Col::Gen(vec![Value::Null]),
            })
            .collect(),
    )
}

/// [`Plan::OptionalScan`], a correlated left-outer node lookup: for each row, the `label` nodes whose property `k`
/// equals `expr` over that row; else one NULL-node row. The filter exprs are evaluated over the whole input batch
/// (column-at-a-time).
pub(super) fn optional_scan(
    batch: &Batch,
    store: &Store,
    label: Option<&str>,
    filters: &[(String, Expr)],
) -> Result<Batch, String> {
    let candidates: Vec<u32> = match label {
        Some(l) => store.nodes_with_label(l).to_vec(),
        None => (0..store.node_count() as u32)
            .filter(|&id| store.is_alive(id))
            .collect(),
    };
    let wanted: Vec<Col> = filters
        .iter()
        .map(|(_, e)| eval(e, store, batch))
        .collect::<Result<_, _>>()?;
    let mut keep: Vec<usize> = Vec::new();
    let mut nodes: Vec<u32> = Vec::new();
    for row in 0..batch.rows() {
        let before = nodes.len();
        nodes.extend(candidates.iter().filter(|&&c| {
            filters.iter().zip(&wanted).all(|((key, _), col)| {
                // A null equals nothing, another null included.
                let want = col.value_at(row);
                !matches!(want, Value::Null) && value::equals(&store.prop(c, key), &want)
            })
        }));
        if nodes.len() == before {
            nodes.push(u32::MAX);
        }
        keep.resize(nodes.len(), row);
    }
    let mut slots: Vec<Col> = batch.slots.iter().map(|c| c.gather(&keep)).collect();
    slots.push(Col::Nodes(nodes));
    guard_intermediate(Batch::of(slots), store)
}

/// [`Plan::EachRow`]: `body` once per row of `input`, its `width` columns appended to that row.
fn each_row(
    input: &Batch,
    body: &Plan,
    width: usize,
    reads: &[(String, Expr)],
    store: &Store,
) -> Result<Batch, String> {
    let mut keep: Vec<usize> = Vec::new();
    let mut subs: Vec<Batch> = Vec::new();
    for r in 0..input.rows() {
        let one = Batch::of(input.slots.iter().map(|c| c.gather(&[r])).collect());
        let out = if reads.is_empty() {
            pull_body(body, store, &one)?
        } else {
            let values = reads
                .iter()
                .map(|(name, e)| Ok((name.clone(), cell_value(&eval(e, store, &one)?, 0, store))))
                .collect::<Result<Vec<_>, String>>()?;
            let mut body = body.clone();
            crate::bind::bind_params(&mut body, &values)?;
            pull_body(&body, store, &one)?
        };
        let rows = out.rows();
        // An empty result has no column types to agree with, and would turn the others' nodes into plain values.
        if rows > 0 {
            keep.extend(std::iter::repeat_n(r, rows));
            subs.push(Batch::of(out.slots));
        }
    }
    let mut slots: Vec<Col> = input.slots.iter().map(|c| c.gather(&keep)).collect();
    let mut added = concat_batches(&subs, store).slots;
    added.resize_with(width, || Col::Gen(vec![Value::Null; keep.len()]));
    slots.extend(added);
    guard_intermediate(Batch::of(slots), store)
}

/// A set operator between two bodies, by the rules of the top-level `Plan::Union`: the left side's width, a shorter
/// right row padded with nulls.
pub(super) fn combine_bodies(
    l: &Batch,
    r: &Batch,
    op: crate::ir::CombineOp,
    all: bool,
    store: &Store,
) -> Batch {
    let width = l.slots.len();
    let tuples = |b: &Batch| -> Vec<Vec<Value>> {
        (0..b.rows())
            .map(|i| {
                (0..width)
                    .map(|j| {
                        b.slots
                            .get(j)
                            .map_or(Value::Null, |c| cell_value(c, i, store))
                    })
                    .collect()
            })
            .collect()
    };
    let key_of = |t: &[Value]| -> Vec<u8> {
        let mut buf = Vec::new();
        for v in t {
            value::group_key_into(v, &mut buf);
        }
        buf
    };
    let rows = combine_call_groups(op, all, tuples(l), tuples(r), &key_of);
    let mut cols: Vec<Vec<Value>> = vec![Vec::with_capacity(rows.len()); width];
    for row in rows {
        for (col, v) in cols.iter_mut().zip(row) {
            col.push(v);
        }
    }
    Batch::of(cols.into_iter().map(Col::Gen).collect())
}

/// [`Plan::CallInline`] over outer rows already in hand.
pub(super) fn call_inline_on(
    outer: Batch,
    store: &Store,
    body: &Plan,
    yields: &[(String, Expr)],
    ow: usize,
    optional: bool,
    parts: &[crate::ir::CallPart],
) -> Result<Batch, String> {
    let n = outer.rows();
    let mut seed_slots = outer.slots.clone();
    seed_slots.push(Col::Num((0..n).map(|i| i as f64).collect()));
    let seed = Batch::of(seed_slots);
    if !parts.is_empty() {
        return call_inline_setop(store, &outer, &seed, ow, n, body, yields, parts, optional);
    }
    let sub = pull_body(body, store, &seed)?;
    let mut out_slots: Vec<Col> = (0..ow).map(|i| sub.slot(i).clone()).collect();
    for (_, e) in yields {
        out_slots.push(eval(e, store, &sub)?);
    }
    let mut matched = Batch::of(out_slots);
    // Carry any path the sub-rows accumulated (present only under lineage).
    matched.lineage = sub.lineage.clone();
    if optional {
        // LEFT-outer: an outer row that produced no sub-row survives once,
        // with every yield column NULL. The prov column (slot `ow` of `sub`)
        // records which outer row each sub-row came from.
        let prov = sub.slot(ow);
        let mut seen = vec![false; n];
        for r in 0..sub.rows() {
            if let Value::Num(p) = prov.value_at(r) {
                let i = p as usize;
                if i < n {
                    seen[i] = true;
                }
            }
        }
        let missing: Vec<usize> = (0..n).filter(|&i| !seen[i]).collect();
        if !missing.is_empty() {
            // A yield is null whatever it computes: `RETURN 1` had no row to run for (item 3779). Each keeps its
            // column's kind, so that a property of an absent node still reads as null.
            let k = missing.len();
            let mut fill_slots: Vec<Col> =
                (0..ow).map(|j| outer.slot(j).gather(&missing)).collect();
            fill_slots.extend((0..yields.len()).map(|i| match matched.slot(ow + i) {
                Col::Nodes(_) => Col::Nodes(vec![u32::MAX; k]),
                Col::Edges(_) => Col::Edges(vec![u32::MAX; k]),
                _ => Col::Gen(vec![Value::Null; k]),
            }));
            let fill = Batch::of(fill_slots);
            // The null-fill rows carry no path; drop lineage rather than
            // desync it (OPTIONAL CALL over a path binding is niche).
            matched.lineage = None;
            matched = concat_batches(&[matched, fill], store);
        }
    }
    Ok(matched)
}
