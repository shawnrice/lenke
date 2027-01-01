//! Direct-to-JSON egress: serialize results straight from a `Batch` without building `Rows`.
//!
//! `try_run_gql_json` / `try_run_gremlin_json` are the entries; each returns `None` for a shape it
//! does not recognize and the caller falls back to render-then-serialize. The `try_fused_*_json`
//! family collapses a projection into the writer so no intermediate value is materialized.
//!
//! Byte-identity applies in full here: these writers must emit exactly what rendering plus the
//! TypeScript serializer emits. `try_stream_gremlin_json`'s gate order is load-bearing — it
//! EXECUTES its seed rather than inspecting the plan, so a row-floor check has to sit above it
//! (the fix measured 1.81x on an unindexed point lookup).

use super::*;
use crate::batch::{Batch, Col};
use crate::store::Store;
use crate::value::Value;

pub fn try_stream_gremlin_json(
    plan: &Plan,
    store: &Store,
    track: bool,
    min_rows: f64,
) -> Option<String> {
    if track {
        return None; // a path/lineage result is not this shape
    }
    let Plan::Project { input, items } = plan else {
        return None;
    };
    if items.len() != 1 {
        return None; // a Gremlin result is a single column
    }
    // STRUCTURAL gate (measured — see `plan_probe`): stream ONLY the one shape that
    // reliably wins — a SINGLE hop with NO filter. A deeper chain re-runs every hop
    // per block and loses (1.3-7.6x); a filtered chain defeats the row estimate
    // (`has(eq(..))` estimates 144k but matches ~1, so a row gate would wave a 7.6x
    // regression through). Requiring one bare Expand sidesteps both — and there the
    // estimate is trustworthy, so the `min_rows` floor gates the rest.
    // THE ROW FLOOR GOES FIRST, and the order is the whole of audit item 363.
    //
    // `streaming_chain` does not inspect a plan — it EXECUTES its seed, so on an `IndexSeek` it
    // calls `index_seek_ids`, which for an unindexed key is a full scan of the label. Running it
    // before the two gates below meant that every Gremlin read reaching this probe and then
    // DECLINING paid a complete scan for nothing, and the fallback at the end of
    // `try_run_gremlin_json_inner` scanned again. Measured at exactly **2.00x** the GQL egress on
    // the same plan (115.1 against 56.9 us over 80,000 nodes), and the GQL egress fed the GREMLIN
    // plan was 57.9 — so the plan was innocent and the egress was scanning twice.
    //
    // `cost::estimate` reads only `input` and the store's O(1) counts, so hoisting it is free and
    // cannot change the answer: both guards are pure predicates that return `None`, and reordering
    // two independent early returns leaves the function's result identical for every input. Only
    // the time changes.
    //
    // Deliberately HIGH floor: below it the block/serialize overhead loses to the vectorized
    // materialized path — we do NOT opt in early.
    if crate::cost::estimate(input, store).rows < min_rows {
        return None;
    }
    // Only now is the seed worth materializing. A plan that estimates ABOVE the floor and then
    // fails the structural gate below still pays one wasted scan; that is rare by construction
    // (the floor is 1,000,000 rows) and is the residue this item leaves rather than hides.
    let (inner_body, ids) = streaming_chain(input, store)?;
    if !single_hop_no_filter(&inner_body) {
        return None;
    }
    // Run the chain BELOW the projection per block, then serialize the one output value
    // per row directly — fusing render + serialize so the string heap is touched once,
    // not once to `clone` into a `Col::Str`/`Vec<Value>` and again to serialize. When the
    // sole item is a bare `Prop` over the block's node frontier, `write_nodes_prop_json`
    // reads and writes each property in one scattered pass (no `Arc` bump, no `Value`);
    // any other item falls back to project-then-`write_col_json` (still one pass, no
    // `Vec<Value>`). Byte-identical to `pull_body(Project{..})` then `write_value` each.
    const BLOCK: usize = 8192;
    let single_prop = match items.as_slice() {
        [(_, Expr::Prop { slot, key })] => Some((*slot, key.as_str())),
        _ => None,
    };
    let mut out = String::from("[");
    let mut first = true;
    let mut start = 0usize;
    while start < ids.len() {
        let end = (start + BLOCK).min(ids.len());
        let batch = pull_body(
            &inner_body,
            store,
            &Batch::single(Col::Nodes(ids[start..end].to_vec())),
        )
        .ok()?;
        // Fused fast path: one Prop over a fully-present scalar node column.
        if let Some((slot, key)) = single_prop {
            if let Col::Nodes(nids) = batch.slot(slot) {
                if write_nodes_prop_json(&mut out, store, nids, key, &mut first) {
                    start = end;
                    continue;
                }
            }
        }
        // General path: project the item(s) to one column, serialize it in place.
        let cols = eval_all(items.iter().map(|(_, e)| e), store, &batch).ok()?;
        let col = cols.into_iter().next()?;
        write_col_json(&mut out, &col, store, &mut first);
        start = end;
    }
    out.push(']');
    Some(out)
}

/// Serialize `nids`'s value for property `key` straight into `out` (comma-separated,
/// `first` tracking whether a leading comma is due), when the property is a
/// fully-present scalar column — the fused render+serialize fast path. Returns `false`
/// WITHOUT writing anything when the shape isn't handled (a sentinel id, an absent
/// value, or a non-scalar column), so the caller can fall back for that block. The
/// bytes written are identical to `read_property` → `write_value`: a `Str`/`Dict` cell
/// as a JSON string, `Num` per the number rules, `Bool` as a literal.
fn write_nodes_prop_json(
    out: &mut String,
    store: &Store,
    nids: &[u32],
    key: &str,
    first: &mut bool,
) -> bool {
    if nids.contains(&u32::MAX) {
        return false; // a null sentinel needs the general NULL-carrying path
    }
    let Some(column) = store.column(key) else {
        return false; // missing column → all NULL, let the general path emit nulls
    };
    // All-present check up front: a partial column must not emit a half-written block.
    let present = match column {
        Column::Num { present, .. }
        | Column::Str { present, .. }
        | Column::Dict { present, .. }
        | Column::Bool { present, .. } => present,
        _ => return false,
    };
    if nids.iter().any(|&id| !present[id as usize]) {
        return false;
    }
    let sep = |out: &mut String, first: &mut bool| {
        if !*first {
            out.push(',');
        }
        *first = false;
    };
    match column {
        Column::Str { data, .. } => {
            for &id in nids {
                sep(out, first);
                crate::json::write_string(out, &data[id as usize]);
            }
        }
        Column::Dict { dict, codes, .. } => {
            for &id in nids {
                sep(out, first);
                crate::json::write_string(out, &dict[codes[id as usize] as usize]);
            }
        }
        Column::Num { data, .. } => {
            for &id in nids {
                sep(out, first);
                crate::json::write_value(out, &Value::Num(data[id as usize]));
            }
        }
        Column::Bool { data, .. } => {
            for &id in nids {
                sep(out, first);
                out.push_str(if data[id as usize] { "true" } else { "false" });
            }
        }
        _ => return false,
    }
    true
}

/// Serialize a whole projected `Col` into `out` (comma-separated, `first`-tracked),
/// without the `Col` → `Vec<Value>` step `col_into_values` would take: a typed column
/// (`Str`/`Num`/`Bool`) writes each cell straight, and only a boxed `Gen` column defers
/// to `write_value`. Byte-identical to serializing `col_into_values(col)` cell by cell.
fn write_col_json(out: &mut String, col: &Col, store: &Store, first: &mut bool) {
    let sep = |out: &mut String, first: &mut bool| {
        if !*first {
            out.push(',');
        }
        *first = false;
    };
    match col {
        Col::Str(v) => {
            for s in v {
                sep(out, first);
                crate::json::write_string(out, s);
            }
        }
        Col::Num(v) => {
            for &x in v {
                sep(out, first);
                crate::json::write_value(out, &Value::Num(x));
            }
        }
        Col::Bool(v) => {
            for &b in v {
                sep(out, first);
                out.push_str(if b { "true" } else { "false" });
            }
        }
        // Nodes/Edges render as element maps, Gen carries arbitrary values — both need
        // the full renderer. Reuse `col_into_values` (the identical cells) for these.
        _ => {
            for v in col_into_values(col.clone(), store) {
                sep(out, first);
                crate::json::write_value(out, &v);
            }
        }
    }
}

/// Entry point the FFI's `lnk_query` (Gremlin, JSON) uses: stream the result JSON when the shape
/// and cost allow, else materialize + serialize as before. Kept here (not in the FFI) so
/// it has the plan + streaming machinery; falls back transparently.
pub fn run_gremlin_json(plan: &Plan, store: &Store) -> String {
    try_run_gremlin_json(plan, store).expect("read plan evaluation faulted")
}

/// Fallible Gremlin-JSON entry point: an evaluation fault (a bad cast, a cross-type
/// order, …) returns `Err` instead of panicking, so the FFI can surface it as a null
/// result rather than unwinding across the C boundary (which aborts the process).
pub fn try_run_gremlin_json(plan: &Plan, store: &Store) -> Result<String, String> {
    // The fused/streamed sinks below call `pull` directly (off `try_run`'s path), so a
    // var-length traversal here would recurse on the normal stack — route it to the big
    // one, same as `try_run`.
    on_big_stack(plan, || try_run_gremlin_json_inner(plan, store))
}

/// GQL egress (`lnk_query`, JSON rows): stream a var-length endpoint projection to the
/// `{columns, rows}` document when it applies — so a large closure completes without
/// materializing the row batch — else materialize + serialize. Big-stack-dispatched like
/// `try_run`. Byte-identical to `gql_rows_json(try_run(...))`.
pub fn try_run_gql_json(plan: &Plan, store: &Store) -> Result<String, String> {
    on_big_stack(plan, || {
        if let Some(res) = try_stream_varlen_json(plan, store, true) {
            return res;
        }
        Ok(crate::json::gql_rows_json(&try_run_inner(plan, store)?))
    })
}

fn try_run_gremlin_json_inner(plan: &Plan, store: &Store) -> Result<String, String> {
    // Fused element/value-map serialization: for a terminal node-map projection, write
    // the JSON straight from the columns and skip building a `Value::Map` tree per row
    // (the dominant cost of these shapes — ~8-10 heap allocs/row otherwise). No cost
    // gate: it is strictly less work than build-then-serialize, so it wins at all sizes.
    if let Some(json) = try_fused_map_json(plan, store) {
        return Ok(json);
    }
    if let Some(json) = try_fused_fold_json(plan, store) {
        return Ok(json);
    }
    if let Some(json) = try_fused_maplit_json(plan, store) {
        return Ok(json);
    }
    // Measured crossover (see `plan_probe`): below ~1M output rows the materialized
    // path ties or wins; the streamed sink pulls 20-29% ahead only at 1M-2.7M+, where
    // it also never builds the full frontier column. Deliberately high — we do NOT opt
    // in eagerly (matches the `pull_top_output_streamed` precedent).
    const STREAM_JSON_ROWS: f64 = 1_000_000.0;
    let track = needs_lineage(plan);
    if let Some(json) = try_stream_gremlin_json(plan, store, track, STREAM_JSON_ROWS) {
        return Ok(json);
    }
    // Stream a var-length endpoint projection straight to JSON — no giant row batch, so a
    // large closure completes (up to a byte cap) where the materialized path would trip
    // the 1M-row trail limit.
    if let Some(res) = try_stream_varlen_json(plan, store, false) {
        return res;
    }
    Ok(crate::json::gremlin_results_json(&try_run(plan, store)?))
}

/// The node-map projection shapes the fused serializer handles, each byte-identical to
/// building the corresponding `Value::Map` then serializing it.
enum NodeMapKind {
    /// A bare node frontier → the NESTED `{id, labels:[…], properties:{…}}` render
    /// (`node_result_value`), where `id` falls back to the dense id as a string.
    Nested,
    /// Gremlin `elementMap()` → the FLAT `{id, label, <props…>}`, where `id`/`label`
    /// are NULL (not a dense-id fallback) when absent.
    Flat,
    /// Gremlin `valueMap()` (`wrap=false`) / `propertyMap()` (`wrap=true`, each value in
    /// a one-element list) → the present properties. `tokens` (from `valueMap(true)`)
    /// also prepends id + label, like `Flat` but without an edge's IN/OUT submaps.
    Value { wrap: bool, tokens: bool },
}

/// `g.V().project(k…).by(e…)` and GQL map projections — a terminal `Project{[MapLit]}`
/// — serialized straight to `[{k:v,…},…]`, skipping the per-row `Value::Map` (its Vec,
/// Arc, and freshly-allocated key Arcs). Values are computed vectorized (`eval_all`) once;
/// a scalar cell writes directly, an element cell falls back to `render_cell` (its element
/// map). Byte-identical to building the map then serializing: same key order, same values.
fn try_fused_maplit_json(plan: &Plan, store: &Store) -> Option<String> {
    let Plan::Project { input, items } = plan else {
        return None;
    };
    let [(
        _,
        Expr::MapLit {
            entries,
            omit_absent,
        },
    )] = items.as_slice()
    else {
        return None;
    };
    if needs_lineage(plan) {
        return None;
    }
    let batch = pull(input, store, false).ok()?;
    let cols = eval_all(entries.iter().map(|(_, e)| e), store, &batch).ok()?;
    // Gremlin project(): drop a bare-property entry that is absent for the row (byte-
    // identical to the `MapLit` evaluator arm, which uses the same `prop_present_mask`).
    let present: Vec<Option<Vec<bool>>> = if *omit_absent {
        entries
            .iter()
            .map(|(_, e)| prop_present_mask(e, store, &batch))
            .collect()
    } else {
        Vec::new()
    };
    let mut out = String::from("[");
    for i in 0..batch.rows() {
        if i > 0 {
            out.push(',');
        }
        out.push('{');
        let mut first = true;
        for (j, ((k, _), col)) in entries.iter().zip(&cols).enumerate() {
            if *omit_absent && present[j].as_ref().is_some_and(|m| !m[i]) {
                continue; // absent property → omit this key
            }
            if !first {
                out.push(',');
            }
            first = false;
            crate::json::write_string(&mut out, k);
            out.push(':');
            match col {
                Col::Str(v) => crate::json::write_string(&mut out, &v[i]),
                Col::Num(v) => crate::json::write_value(&mut out, &Value::Num(v[i])),
                Col::Bool(v) => out.push_str(if v[i] { "true" } else { "false" }),
                other => crate::json::write_value(&mut out, &render_cell(other, i, store)),
            }
        }
        out.push('}');
    }
    out.push(']');
    Some(out)
}

/// `g.V().fold()` / `g.E().fold()` — a whole node/edge frontier collected into ONE list —
/// serialized straight to `[[<element maps>]]`, skipping the `Value::List` of `Value::Map`
/// trees the general `Collect` aggregate builds (the same per-node allocation the terminal
/// map writer eliminates, here for the list-wrapped fold). Only a keyless, non-distinct
/// `Collect(Slot)` over a node/edge frontier; anything else falls back.
fn try_fused_fold_json(plan: &Plan, store: &Store) -> Option<String> {
    let Plan::Aggregate { input, keys, aggs } = plan else {
        return None;
    };
    if !keys.is_empty() || aggs.len() != 1 || needs_lineage(plan) {
        return None;
    }
    let agg = &aggs[0];
    if agg.func != AggFn::Collect || agg.distinct {
        return None;
    }
    let Some(Expr::Slot(s)) = &agg.arg else {
        return None;
    };
    let batch = pull(input, store, false).ok()?;
    let cols = resolve_node_cols(store, &[]);
    let mut out = String::from("[[");
    // An empty frontier narrowed below this slot (`outE('X').limit(0).fold()` — limit(0)
    // leaves a zero-row batch that may drop the edge column) folds to the empty list. Guard
    // the slot read: `batch.slot()` would panic-index (crashing the FFI as E_INVALID_VALUE).
    let Some(frontier) = batch.slots.get(*s) else {
        out.push_str("]]");
        return Some(out);
    };
    match frontier {
        Col::Nodes(ids) => {
            for (n, &id) in ids.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                if id == u32::MAX {
                    out.push_str("null");
                } else {
                    write_node_nested_map(&mut out, store, id, &cols);
                }
            }
        }
        Col::Edges(eids) => {
            let ecols = resolve_edge_cols(store, &[]);
            for (n, &eid) in eids.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                if eid == u32::MAX {
                    out.push_str("null");
                } else {
                    write_edge_nested_map(&mut out, store, eid, &ecols);
                }
            }
        }
        _ => return None, // a folded scalar list is not an element-map fold
    }
    out.push_str("]]");
    Some(out)
}

#[cfg(test)]
thread_local! {
    /// How many Gremlin results item 2722 rendered from the batch the fused sink had already pulled.
    pub(crate) static RENDERED_HELD_BATCH: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Serialize a terminal single-column ELEMENT-map projection directly to JSON, skipping the
/// per-row `Value::Map` tree. Returns `None` (→ the caller's slower path) for a scalar
/// projection, a lineage-tracked plan, or a non-`Slot` map argument.
///
/// It takes an EDGE frontier too: `g.E()` and GQL `MATCH ()-[e]->() RETURN e` are both accepted,
/// measured at item 2551. This docstring previously listed "an edge frontier" among the declined
/// shapes, which was false — the route table in `tests.rs` now pins what is accepted so the two
/// cannot drift apart again.
fn try_fused_map_json(plan: &Plan, store: &Store) -> Option<String> {
    if needs_lineage(plan) {
        return None;
    }
    // `input` is the plan whose batch to pull; `slot` the frontier column within it.
    let (input, kind, slot, filter): (&Plan, NodeMapKind, usize, Vec<String>) = match plan {
        Plan::Project { input, items } if items.len() == 1 => match &items[0].1 {
            // A bare frontier projection renders as the nested element map (render_cell).
            Expr::Slot(s) => (input.as_ref(), NodeMapKind::Nested, *s, Vec::new()),
            Expr::Call { name, args }
                if matches!(name.as_str(), "element_map" | "value_map" | "property_map") =>
            {
                let Some(Expr::Slot(s)) = args.first() else {
                    return None; // a non-slot element arg (rare) keeps the general path
                };
                let filter = args[1..]
                    .iter()
                    .filter_map(|e| match e {
                        Expr::Lit(Value::Str(s)) => Some(s.to_string()),
                        _ => None,
                    })
                    .collect();
                // value_map/property_map carry an include-tokens Bool (skipped as a key above).
                let tokens = args[1..]
                    .iter()
                    .any(|e| matches!(e, Expr::Lit(Value::Bool(true))));
                let kind = match name.as_str() {
                    "element_map" => NodeMapKind::Flat,
                    "value_map" => NodeMapKind::Value {
                        wrap: false,
                        tokens,
                    },
                    _ => NodeMapKind::Value { wrap: true, tokens },
                };
                (input.as_ref(), kind, *s, filter)
            }
            _ => return None,
        },
        // A projection-LESS read frontier (`g.V()`, `g.E()`, a bare filtered/dedup'd
        // frontier): `try_run` renders slot 0 as its nested element map when
        // `output_names` is None. Mirror that exact single-column path, fused.
        other if output_names(other).is_none() => (other, NodeMapKind::Nested, 0, Vec::new()),
        _ => return None,
    };
    let batch = pull(input, store, false).ok()?;
    // The projection-LESS arm admits any plan without output names, which includes one whose result
    // is NOT an element frontier — `groupCount()` (`GroupToMap`), a scalar aggregate. Declining after
    // the pull threw the whole result away and `try_run` computed it AGAIN: every such Gremlin query
    // ran twice (item 2722 — `out()x3.groupCount().by('k')` 45 ms against `try_run`'s 22). Render the
    // batch we hold exactly as `try_run` renders an unnamed single column instead.
    if std::ptr::eq(input, plan)
        && !matches!(
            batch.slots.get(slot),
            Some(Col::Nodes(_) | Col::Edges(_)) | None
        )
    {
        let n = batch.rows();
        let col = batch
            .slots
            .into_iter()
            .next()
            .unwrap_or_else(|| Col::Gen(vec![Value::Null; n]));
        let rows = super::Rows {
            names: vec!["_".to_string()],
            rows: super::Flat {
                data: super::col_into_values(col, store),
                ncols: 1,
            },
        };
        #[cfg(test)]
        RENDERED_HELD_BATCH.with(|c| c.set(c.get() + 1));
        return Some(crate::json::gremlin_results_json(&rows));
    }
    let mut out = String::from("[");
    // An empty frontier narrowed below this slot (a zero-row batch after `limit(0)`) renders
    // as no rows. Guard the slot read — `batch.slot()` would panic-index the FFI.
    let Some(frontier) = batch.slots.get(slot) else {
        return Some(String::from("[]"));
    };
    match frontier {
        Col::Nodes(ids) => {
            let cols = resolve_node_cols(store, &filter);
            for (n, &id) in ids.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                if id == u32::MAX {
                    out.push_str("null"); // the OPTIONAL-match null sentinel
                    continue;
                }
                match &kind {
                    NodeMapKind::Nested => write_node_nested_map(&mut out, store, id, &cols),
                    NodeMapKind::Flat => write_node_flat_map(&mut out, store, id, &cols),
                    NodeMapKind::Value { wrap, tokens } => {
                        write_node_value_map(&mut out, store, id, &cols, *wrap, *tokens);
                    }
                }
            }
        }
        Col::Edges(eids) => {
            let cols = resolve_edge_cols(store, &filter);
            for (n, &eid) in eids.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                if eid == u32::MAX {
                    out.push_str("null");
                    continue;
                }
                match &kind {
                    NodeMapKind::Nested => write_edge_nested_map(&mut out, store, eid, &cols),
                    NodeMapKind::Flat => write_edge_flat_map(&mut out, store, eid, &cols),
                    NodeMapKind::Value { wrap, tokens } => {
                        write_edge_value_map(&mut out, store, eid, &cols, *wrap, *tokens);
                    }
                }
            }
        }
        // A scalar column (e.g. a projected value) is not an element map — fall back.
        _ => return None,
    }
    out.push(']');
    Some(out)
}

/// A resolved read handle for one edge property — the dense numeric overlay when fresh,
/// else the boxed per-eid map. `cell(eid)` returns the present value or `None`, matching
/// `store.edge_prop`/`has_edge_prop` byte-for-byte (the overlay is kept in step with the
/// boxed source, and only homogeneously-numeric keys get one).
enum EdgeCol<'a> {
    Num(&'a [f64], &'a [bool]),
    Boxed(&'a crate::store::EdgeMap),
}

impl EdgeCol<'_> {
    fn cell(&self, eid: u32) -> Option<Value> {
        match self {
            EdgeCol::Num(data, present) => {
                let i = eid as usize;
                (i < present.len() && present[i]).then(|| Value::Num(data[i]))
            }
            EdgeCol::Boxed(map) => map.get(&eid).cloned(),
        }
    }
}

/// Resolve the edge property read handles once, in the SAME sorted-key order and
/// membership the per-edge path produced — hoisting `edge_prop_keys()` clone+sort and
/// the per-key `edge_prop_map`/`edge_num_column` lookups out of the row loop.
fn resolve_edge_cols<'a>(
    store: &'a Store,
    filter: &[String],
) -> Vec<(std::sync::Arc<str>, EdgeCol<'a>)> {
    use std::sync::Arc;
    let keys: Vec<String> = if filter.is_empty() {
        store.edge_prop_keys() // already sorted
    } else {
        let mut k = filter.to_vec();
        k.sort();
        k
    };
    keys.into_iter()
        .filter_map(|k| {
            let col = match store.edge_num_column(&k) {
                Some((d, p)) => EdgeCol::Num(d, p),
                None => EdgeCol::Boxed(store.edge_prop_map(&k)?),
            };
            Some((Arc::from(k.as_str()), col))
        })
        .collect()
}

/// A node's external id as a JSON string, falling back to its dense id (the `id`/`from`/
/// `to` rule for the NESTED renders).
fn write_node_ext_or_dense(out: &mut String, store: &Store, n: u32) {
    match store.node_ext_id(n) {
        Some(ext) => crate::json::write_string(out, &ext),
        None => crate::json::write_string(out, &n.to_string()),
    }
}

/// A `{id, label}` endpoint stub for the flat edge `elementMap` — `id`/`label` NULL when
/// absent (matching the `node_id`/`node_label` closures).
/// PRICED AND OPEN, NOT BUILT (item 722): this and the two other `labels_of(id).first()` sites below use
/// the WORST of the three label reads the store offers. `labels_of` builds a `Vec<String>`,
/// cloning every label, sorts it, and takes the smallest; `min_label_name` does the same bucket
/// probe with no allocation; and `min_label_map` inverts the buckets ONCE for the whole store,
/// cached on `node_count` — O(total membership) build, then O(1) a row.
///
/// `evaluator.rs` already picks between the last two on frontier size
/// (`if n >= store.node_count() / 4`), with the trade-off written out: inverting the store costs
/// more than a handful of probes. These helpers are per-ELEMENT and see no row count, so using the
/// map here means plumbing it through the render path — which is why item 722 priced it and left
/// it rather than guessing a threshold it could not place.
///
/// THESE SITES ARE ON THE GREMLIN `elementMap` / `valueMap` PATH ONLY — `try_fused_map_json` is
/// reached from `try_run_gremlin_json_inner`, not from `try_run_gql_json` (item 723). Item 721's
/// 3.4x label-count measurement was taken on the GQL path and so does NOT price these; it prices
/// `labels_of_refs` in `render.rs`. A change here needs its own harness, pointed at a Gremlin
/// element-map query, or it will measure nothing — which is exactly what item 721 did.
///
/// The hazard, when it is attempted: on a cache MISS the map costs O(total membership), charged to
/// however many rows the query returns, so a one-row query against a mutating store misses every
/// time — `bench:usage`'s interleaved rows are where that would show.
fn write_node_stub(out: &mut String, store: &Store, v: u32) {
    out.push_str("{\"id\":");
    match store.node_ext_id(v) {
        Some(ext) => crate::json::write_string(out, &ext),
        None => out.push_str("null"),
    }
    out.push_str(",\"label\":");
    match store.labels_of(v).first() {
        Some(l) => crate::json::write_string(out, l),
        None => out.push_str("null"),
    }
    out.push('}');
}

/// `{id, from, to, labels:[type?], properties:{sorted present}}` — the nested edge render,
/// byte-identical to `edge_result_value(store, eid)` serialized.
fn write_edge_nested_map(
    out: &mut String,
    store: &Store,
    eid: u32,
    cols: &[(std::sync::Arc<str>, EdgeCol<'_>)],
) {
    out.push_str("{\"id\":");
    match store.edge_ext_id(eid) {
        Some(ext) => crate::json::write_string(out, &ext),
        None => crate::json::write_string(out, &format!("e{eid}")),
    }
    let (src, dst) = store.edge_endpoints(eid).unwrap_or((0, 0));
    out.push_str(",\"from\":");
    write_node_ext_or_dense(out, store, src);
    out.push_str(",\"to\":");
    write_node_ext_or_dense(out, store, dst);
    out.push_str(",\"labels\":[");
    let mut labels = store.edge_labels_of_refs(eid);
    labels.sort_unstable();
    for (i, t) in labels.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        crate::json::write_string(out, t);
    }
    out.push_str("],\"properties\":{");
    let mut first = true;
    for (k, col) in cols {
        if let Some(v) = col.cell(eid) {
            if !first {
                out.push(',');
            }
            first = false;
            crate::json::write_string(out, k);
            out.push(':');
            crate::json::write_value(out, &v);
        }
    }
    out.push_str("}}");
}

/// `{id, label, IN:{…}, OUT:{…}, <sorted props flat>}` — the flat Gremlin `elementMap()`
/// on an edge (IN is the destination, OUT the source; `id`/`label` NULL when absent).
fn write_edge_flat_map(
    out: &mut String,
    store: &Store,
    eid: u32,
    cols: &[(std::sync::Arc<str>, EdgeCol<'_>)],
) {
    out.push_str("{\"id\":");
    match store.edge_ext_id(eid) {
        Some(ext) => crate::json::write_string(out, &ext),
        None => out.push_str("null"),
    }
    out.push_str(",\"label\":");
    match store.edge_type_name(eid) {
        Some(t) => crate::json::write_string(out, &t),
        None => out.push_str("null"),
    }
    if let Some((src, dst)) = store.edge_endpoints(eid) {
        out.push_str(",\"IN\":");
        write_node_stub(out, store, dst);
        out.push_str(",\"OUT\":");
        write_node_stub(out, store, src);
    }
    for (k, col) in cols {
        if let Some(v) = col.cell(eid) {
            out.push(',');
            crate::json::write_string(out, k);
            out.push(':');
            crate::json::write_value(out, &v);
        }
    }
    out.push('}');
}

/// `{sorted present edge props}` — Gremlin `valueMap()`/`propertyMap()` on an edge.
/// With `tokens` (from `valueMap(true)`) id + label are prepended (no IN/OUT, unlike
/// the flat elementMap); the token values are never list-wrapped.
fn write_edge_value_map(
    out: &mut String,
    store: &Store,
    eid: u32,
    cols: &[(std::sync::Arc<str>, EdgeCol<'_>)],
    wrap: bool,
    tokens: bool,
) {
    out.push('{');
    let mut first = true;
    if tokens {
        out.push_str("\"id\":");
        match store.edge_ext_id(eid) {
            Some(ext) => crate::json::write_string(out, &ext),
            None => out.push_str("null"),
        }
        out.push_str(",\"label\":");
        match store.edge_type_name(eid) {
            Some(t) => crate::json::write_string(out, &t),
            None => out.push_str("null"),
        }
        first = false;
    }
    for (k, col) in cols {
        if let Some(v) = col.cell(eid) {
            if !first {
                out.push(',');
            }
            first = false;
            crate::json::write_string(out, k);
            out.push(':');
            if wrap {
                out.push('[');
                crate::json::write_value(out, &v);
                out.push(']');
            } else {
                crate::json::write_value(out, &v);
            }
        }
    }
    out.push('}');
}

/// Write one present property column cell straight to `out` (the caller guarantees
/// `present_at(i)`), avoiding the `Arc`/`Value` a `Column::read` would build for the
/// scalar cases. Byte-identical to `write_value(&col.read(i))`.
///
/// A PRESENT-NULL IS NOT A VALUE, and that is the whole reason for the first check.
/// `present_at` is `present || nulls`, so the caller's guard passes for a stored null —
/// while `Column::read` gates on `present` ALONE and yields `Null`. Without this the typed
/// arms below read `data[i]` for a slot that holds nothing: `0` for `Num`, `false` for
/// `Bool`, the default for `Str`/`Dict`. Measured on a 4-node NDJSON graph where one `k` is
/// a stored null, `g.V()` answered `{"k":0}` and `g.V().valueMap()` the same, while
/// `values('k')` (which goes through `read`) answered `[2,null,1]` and the TS engine, the
/// `Value` tree and `render_nodes` all said `null`. This path is Gremlin's JSON egress, so
/// it is what the FFI and the TS-facing API return.
fn write_col_cell_json(out: &mut String, col: &crate::store::Column, i: usize) {
    use crate::store::Column;
    if !col.has_value_at(i) {
        out.push_str("null");

        return;
    }
    match col {
        Column::Str { data, .. } => crate::json::write_string(out, &data[i]),
        Column::Dict { dict, codes, .. } => {
            crate::json::write_string(out, &dict[codes[i] as usize]);
        }
        Column::Num { data, .. } => crate::json::write_value(out, &Value::Num(data[i])),
        Column::Bool { data, .. } => out.push_str(if data[i] { "true" } else { "false" }),
        // Temporal / Gen: defer to the value renderer (the leaf types the fast path skips).
        other => crate::json::write_value(out, &other.read(i)),
    }
}

/// `{id, labels:[sorted], properties:{sorted present}}` — the nested node render, written
/// directly. Byte-identical to `node_result_value(store, id)` serialized.
fn write_node_nested_map(
    out: &mut String,
    store: &Store,
    id: u32,
    cols: &[(std::sync::Arc<str>, &crate::store::Column)],
) {
    let i = id as usize;
    out.push_str("{\"id\":");
    match store.node_ext_id(id) {
        Some(ext) => crate::json::write_string(out, &ext),
        None => crate::json::write_string(out, &id.to_string()),
    }
    out.push_str(",\"labels\":[");
    for (j, l) in store.labels_of(id).iter().enumerate() {
        if j > 0 {
            out.push(',');
        }
        crate::json::write_string(out, l);
    }
    out.push_str("],\"properties\":{");
    let mut first = true;
    for (k, col) in cols {
        if col.present_at(i) {
            if !first {
                out.push(',');
            }
            first = false;
            crate::json::write_string(out, k);
            out.push(':');
            write_col_cell_json(out, col, i);
        }
    }
    out.push_str("}}");
}

/// `{id, label, <sorted present props flat>}` — the flat Gremlin `elementMap()` shape.
/// `id`/`label` are NULL when absent (no dense-id fallback, unlike the nested render).
fn write_node_flat_map(
    out: &mut String,
    store: &Store,
    id: u32,
    cols: &[(std::sync::Arc<str>, &crate::store::Column)],
) {
    let i = id as usize;
    out.push_str("{\"id\":");
    match store.node_ext_id(id) {
        Some(ext) => crate::json::write_string(out, &ext),
        None => out.push_str("null"),
    }
    out.push_str(",\"label\":");
    match store.labels_of(id).first() {
        Some(l) => crate::json::write_string(out, l),
        None => out.push_str("null"),
    }
    // id and label are always emitted, so every property is comma-prefixed.
    for (k, col) in cols {
        if col.present_at(i) {
            out.push(',');
            crate::json::write_string(out, k);
            out.push(':');
            write_col_cell_json(out, col, i);
        }
    }
    out.push('}');
}

/// `{sorted present props}` — Gremlin `valueMap()` (`wrap=false`) or `propertyMap()`
/// (`wrap=true`, each value wrapped in a one-element list). With `tokens` (from
/// `valueMap(true)`) id + label are prepended (NULL when absent), like the flat map
/// but without an edge's IN/OUT — the token values are never list-wrapped.
fn write_node_value_map(
    out: &mut String,
    store: &Store,
    id: u32,
    cols: &[(std::sync::Arc<str>, &crate::store::Column)],
    wrap: bool,
    tokens: bool,
) {
    let i = id as usize;
    out.push('{');
    let mut first = true;
    if tokens {
        out.push_str("\"id\":");
        match store.node_ext_id(id) {
            Some(ext) => crate::json::write_string(out, &ext),
            None => out.push_str("null"),
        }
        out.push_str(",\"label\":");
        match store.labels_of(id).first() {
            Some(l) => crate::json::write_string(out, l),
            None => out.push_str("null"),
        }
        first = false;
    }
    for (k, col) in cols {
        if col.present_at(i) {
            if !first {
                out.push(',');
            }
            first = false;
            crate::json::write_string(out, k);
            out.push(':');
            if wrap {
                out.push('[');
                write_col_cell_json(out, col, i);
                out.push(']');
            } else {
                write_col_cell_json(out, col, i);
            }
        }
    }
    out.push('}');
}

#[cfg(test)]
mod tests {
    use super::*;

    /*
     * Item 2551: these three rungs are tried in a chain — `try_fused_map_json`, then
     * `try_fused_fold_json`, then `try_fused_maplit_json` — and NOTHING pinned which one answers
     * which shape. `json_out.rs` had no tests at all.
     *
     * MEASURED: replacing any of the three with `return None` (so the caller falls back to the
     * general build-then-serialize path) left **all 1371 tests passing**. That is expected and it
     * is the problem: the fast and slow paths are byte-identical by design, so no differential,
     * fuzzer or conformance test can see the route. Only `try_stream_varlen_json` was pinned, by
     * two tests, which is why it is the control for this instrument.
     *
     * So this is the 2550 pattern applied where no plan marker exists: the rungs are PURE
     * functions of `(&Plan, &Store)`, so the route is pinned by calling them directly. Every
     * expectation below was measured by printing all three verdicts for each query, not reasoned
     * out — and one of them refuted this module's own docstring (`g.E()` is accepted).
     *
     * The table asserts EXACTLY ONE rung accepts each shape. That is the half `rung-precedence-
     * decides-speed` cares about: a willing rung starved by a broader one above it is invisible to
     * timing, and a shape silently moving between rungs is what this catches.
     */
    fn fixture() -> Store {
        let mut b = crate::store::Builder::default();
        let a = b.node(
            &["Person"],
            &[("name", crate::value::Value::Str("alice".into()))],
        );
        let c = b.node(
            &["Person"],
            &[("name", crate::value::Value::Str("bob".into()))],
        );
        b.edge(a, c, "KNOWS");
        b.build()
    }

    /// Which rung, if any, answers this plan — as a stable string so a failure NAMES the drift.
    fn route(query: &str, store: &Store) -> String {
        let plan = if query.starts_with("g.") {
            crate::gremlin::parse(query)
        } else {
            crate::gql::parse(query)
        }
        .unwrap_or_else(|e| panic!("{query}: {e}"));

        let taken: Vec<&str> = [
            ("map", try_fused_map_json(&plan, store).is_some()),
            ("fold", try_fused_fold_json(&plan, store).is_some()),
            ("maplit", try_fused_maplit_json(&plan, store).is_some()),
        ]
        .iter()
        .filter_map(|(name, hit)| if *hit { Some(*name) } else { None })
        .collect();

        match taken.len() {
            0 => "general path".to_string(),
            1 => taken[0].to_string(),
            _ => format!("MORE THAN ONE: {taken:?}"),
        }
    }

    #[test]
    fn each_fused_json_shape_is_answered_by_exactly_one_rung() {
        let store = fixture();

        // (query, the rung that must answer it). Measured, item 2551.
        for (query, want) in [
            // `map`: an element frontier rendered as a map — nodes AND edges.
            ("g.V()", "map"),
            ("g.E()", "map"),
            ("g.V().valueMap()", "map"),
            ("MATCH (n:Person) RETURN n", "map"),
            ("MATCH (n:Person)-[e:KNOWS]->(m) RETURN e", "map"),
            // `fold`: a whole frontier collected into one list.
            ("g.V().fold()", "fold"),
            ("g.E().fold()", "fold"),
            // `maplit`: a keyed projection, one key and several.
            ("g.V().project('a').by('name')", "maplit"),
            ("g.V().project('a','b').by('name').by(id)", "maplit"),
            // DECLINED — these must reach the general path, or a rung has grown too broad.
            ("g.V().values('name')", "general path"),
            ("MATCH (n:Person) RETURN n.name", "general path"),
            ("MATCH (n:Person) RETURN count(*)", "general path"),
            (
                "MATCH (n:Person) RETURN collect(n) AS `all`",
                "general path",
            ),
        ] {
            assert_eq!(
                route(query, &store),
                want,
                "{query} changed rung — a fused path was lost, widened, or starved by one above it",
            );
        }
    }

    /// The table above is only meaningful if the rungs can DISAGREE. If every row read
    /// "general path" it would pass with all three rungs disabled — the exact mutant that survived
    /// 1371 tests.
    #[test]
    fn the_route_table_is_productive() {
        let store = fixture();
        let routes: Vec<String> = [
            "g.V()",
            "g.V().fold()",
            "g.V().project('a').by('name')",
            "g.V().values('name')",
        ]
        .iter()
        .map(|q| route(q, &store))
        .collect();

        assert_eq!(
            routes,
            vec!["map", "fold", "maplit", "general path"],
            "all four outcomes must be reachable, or the table cannot detect a lost rung",
        );
    }
}
