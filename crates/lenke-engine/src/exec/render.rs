//! Turning a `Batch` into `Rows` — the one place a stored value becomes an OUTPUT value.
//!
//! `render_cell`/`cell_value` are the per-cell entry; `render_nodes`/`render_edges` are the bulk
//! element paths; `path_*` and `render_gpath_elem` cover path values. `output_names` fixes the
//! COLUMN ORDER, which is observable in the bytes (unlike row order) and is pinned by
//! `column-order.test.ts` on the TypeScript side — a change here needs the byte-identity fuzzers,
//! not just the unit tests.
//!
//! `needs_lineage`/`needs_path_elements` are the gates that decide whether execution has to carry
//! path provenance at all; they are read upstream, so widening one costs every query.

use super::*;
use crate::batch::Col;
use crate::gstr::GStr;
use crate::ir::Plan;
use crate::store::Store;
use crate::value::Value;

/// Whether any cell in a result is boolean `false` — the invariant-violation test.
pub(super) fn rows_have_false(rows: &Rows) -> bool {
    rows.rows
        .iter()
        .any(|r| r.iter().any(|c| matches!(c, Value::Bool(false))))
}

/// The grouping-key bytes of `keys`, reading each key's value via `get`.
pub(super) fn key_bytes(keys: &[String], mut get: impl FnMut(&str) -> Value) -> Vec<u8> {
    let mut buf = Vec::new();
    for k in keys {
        value::group_key_into(&get(k), &mut buf);
    }
    buf
}

/// A pattern property's value by key (NULL if the pattern does not name it).
pub(super) fn pattern_value(props: &[(String, Value)], key: &str) -> Value {
    props
        .iter()
        .find(|(k, _)| k == key)
        .map_or(Value::Null, |(_, v)| v.clone())
}

/// Render a batch cell (slot `col`, row `i`) to a result `Value`. A NODE frontier
/// slot renders as the TS engine's element MAP `{id, labels, properties}` (not its bare id),
/// so `RETURN n` / `RETURN *` match the TS engine byte-for-byte. Everything else materializes
/// as its plain value. (Edge frontier rendering — `{id, from, to, labels,
/// properties}` — needs an eid→endpoints accessor and is a separate step.)
/// Like [`render_cell`] but keeps a graph element UNBOXED — `Value::Node`/`Value::Edge`
/// carrying the dense id, NOT the rendered element map. Used when a node/edge flows into a
/// heterogeneous `Col::Gen` (a mixed branch or `inject`) that a downstream step still has to
/// traverse; egress resolves the ref to its map via [`render_cell`]. This is the un-boxed
/// alternative to eagerly rendering the map (which lost node identity, so `out()`/`hasLabel()`
/// on the result yielded nothing).
pub(super) fn cell_value(col: &Col, i: usize, _store: &Store) -> Value {
    match col {
        Col::Nodes(ids) if ids[i] == u32::MAX => Value::Null,
        Col::Edges(eids) if eids[i] == u32::MAX => Value::Null,
        Col::Nodes(ids) => Value::Node(ids[i]),
        Col::Edges(eids) => Value::Edge(eids[i]),
        _ => col.value_at(i),
    }
}

pub(super) fn render_cell(col: &Col, i: usize, store: &Store) -> Value {
    match col {
        // `u32::MAX` is the OPTIONAL-MATCH null sentinel → NULL, not an element map.
        Col::Nodes(ids) if ids[i] == u32::MAX => Value::Null,
        Col::Edges(eids) if eids[i] == u32::MAX => Value::Null,
        Col::Nodes(ids) => node_result_value(store, ids[i]),
        Col::Edges(eids) => edge_result_value(store, eids[i]),
        // A Gen cell may carry an UNBOXED element ref (Value::Node/Edge from a heterogeneous
        // branch/inject) — resolve it to its element map at egress, the same map a Nodes/Edges
        // cell renders, in a list, map or record too.
        _ => match col.value_at(i) {
            Value::Node(id) => node_result_value(store, id),
            Value::Edge(id) => edge_result_value(store, id),
            v => super::resolve_elem(v, store),
        },
    }
}

// The rendered-element-map test now lives in the value contract (`lenke_engine_core::value`),
// because a THIRD caller needed it and it could not reach it here: `value::cast` is in that
// crate and has to refuse a cast over an element nested in a container (audit item 354). It
// was duplicated between this module and `aggregation`'s `order(local)` check; it is one copy
// now, and the two field sets are one function parameterized by the field set.
pub(super) use lenke_engine_core::value::{edge_map_ext_id, vertex_map_ext_id};

/// Reconstitute an `unfold`ed element column: when every element is a resolvable
/// bare VERTEX (or EDGE) element map (the fold().unfold() round-trip), resolve each
/// `id` back to a live dense id and return a `Col::Nodes` (or `Col::Edges`) so
/// downstream steps operate on the elements again. Otherwise keep the raw `Col::Gen`.
/// Takes `elems` BY VALUE: both callers own the vector and drop it immediately, and the
/// fallback is the common case (a list of plain scalars), where `elems.to_vec()` was copying
/// every element for nothing — 400,000 `Value` clones on the 2-element-list bench.
pub(super) fn reunfold_elements(elems: Vec<Value>, store: &Store) -> Col {
    if elems.is_empty() {
        return Col::Gen(Vec::new());
    }
    let nodes: Option<Vec<u32>> = elems
        .iter()
        .map(|v| vertex_map_ext_id(v).and_then(|ext| store.node_by_ext(ext)))
        .collect();
    if let Some(ids) = nodes {
        return Col::Nodes(ids);
    }
    // Try edges — build a lazy ext→edge map (no reverse map is stored).
    if elems.iter().all(|v| edge_map_ext_id(v).is_some()) {
        let mut by_ext: std::collections::HashMap<GStr, u32> = std::collections::HashMap::new();
        for e in store.all_edges() {
            if let Some(x) = store.edge_ext_id(e) {
                by_ext.entry(x).or_insert(e);
            }
        }
        let eids: Option<Vec<u32>> = elems
            .iter()
            .map(|v| edge_map_ext_id(v).and_then(|ext| by_ext.get(ext).copied()))
            .collect();
        if let Some(eids) = eids {
            return Col::Edges(eids);
        }
    }
    Col::Gen(elems)
}

/// The canonical result map for an edge — `{id, from, to, labels(sorted),
/// properties(sorted by key)}`, byte-identical to the TS engine's `val_to_value(Edge)`.
/// `from`/`to` are the endpoint EXTERNAL ids.
pub(super) fn edge_result_value(store: &Store, eid: u32) -> Value {
    use std::sync::Arc;
    let id = store
        .edge_ext_id(eid)
        .unwrap_or_else(|| GStr::from(format!("e{eid}")));
    let (src, dst) = store.edge_endpoints(eid).unwrap_or((0, 0));
    let ext = |n: u32| {
        store
            .node_ext_id(n)
            .unwrap_or_else(|| GStr::from(n.to_string()))
    };
    // ALL of the edge's labels, sorted — mirroring `node_result_value`. A
    // multi-label edge (`[KNOWS, CREATED]`) must render its whole label set
    // regardless of which type it was reached through; `edge_type_name` returns
    // only the primary type, which silently dropped the rest.
    let mut labels = store.edge_labels_of_refs(eid);
    labels.sort_unstable();
    let labels = Value::List(labels.into_iter().map(|t| Value::Str(t.into())).collect());
    // The node renderer's three savings, applied here: the key list comes from the cached
    // `Arc<str>` slice (ALREADY sorted, so the filtered subset stays sorted and the per-row
    // `Vec<String>` + sort go away), each key resolves to its per-eid map ONCE instead of being
    // hashed by `has_edge_prop` and again by `edge_prop`, and the field names are not rebuilt.
    let props_map = Value::Map(Arc::new(
        store
            .edge_prop_keys_arc()
            .iter()
            .filter_map(|k| {
                let m = store.edge_prop_map(k)?;
                m.get(&eid)
                    .map(|v| (Value::Str(Arc::clone(k).into()), v.clone()))
            })
            .collect(),
    ));
    Value::Map(Arc::new(vec![
        (field_key(Field::Id), Value::Str(id)),
        (field_key(Field::From), Value::Str(ext(src))),
        (field_key(Field::To), Value::Str(ext(dst))),
        (field_key(Field::Labels), labels),
        (field_key(Field::Properties), props_map),
    ]))
}

/// Render MANY edges to their result maps, resolving the per-key edge-property maps ONCE for
/// the whole batch instead of hashing every key for every edge — the batch twin
/// [`render_nodes`] has had since the node renderer was fixed, and which the edge path never
/// got (audit item 340). Both `Col::Edges` egress sites called [`edge_result_value`] in a loop.
///
/// Byte-identical to per-edge rendering by construction: the same five fields in the same
/// order, properties in `edge_prop_keys_arc()` (sorted) order filtered to present, labels
/// sorted, and `u32::MAX` — the OPTIONAL-MATCH null sentinel — still rendering as NULL.
///
/// The cost it removes is O(edge keys in the STORE) per row, which the corpus fixture cannot
/// show because it has one: measured against the key count it is 1.54 ns per key per row with
/// the maps hoisted against 7.99 without, so a heterogeneous store is where this lands.
pub(super) fn render_edges(store: &Store, eids: &[u32]) -> Vec<Value> {
    use std::sync::Arc;
    let keys = store.edge_prop_keys_arc();
    // `edge_prop_map` is a hash lookup per key; resolved once, it is a slice walk per row.
    let maps: Vec<(&Arc<str>, &crate::store::EdgeMap)> = keys
        .iter()
        .filter_map(|k| store.edge_prop_map(k).map(|m| (k, m)))
        .collect();
    // Hoisted for the same reason as `render_nodes` (item 391): a key `Value` rebuilt per
    // element ran `GStr::new`, which copies the bytes and HEAP-ALLOCATES above
    // `INLINE_CAP` = 12, where a `GStr` clone is one relaxed `fetch_add`. Measured on the node
    // twin: 597.1 -> 453.4 ns/row at a 20-character key, and the length cliff (465.6 at 12
    // against 562.1 at 13) disappears.
    let key_vals: Vec<Value> = maps
        .iter()
        .map(|(k, _)| Value::Str(Arc::clone(k).into()))
        .collect();
    // THE EDGE-LABEL HOIST (item 1069), the mirror of item 1068's and worth more, because the
    // edge side paid THREE costs per row where the node side paid one:
    //
    //   - `edge_labels_of_refs` allocated a `Vec<&str>` per row;
    //   - it resolved each type id through `etype_name_ref`, a LINEAR SCAN of `etype_ids`, so a
    //     graph with T edge types paid O(T) per label per row;
    //   - `Value::Str(&str)` then COPIED the name's bytes, heap-allocating past `INLINE_CAP`.
    //
    // One `Value` per TYPE ID, built once per call, removes all three: the ids come straight off
    // `edge_label_ids` and the `Value` is cloned (a relaxed `fetch_add`).
    //
    // Measured on `edgelabel_1069` at 100,000 rows — the corpus holds BOTH axes at their flat
    // corner (one short edge type), which is why that probe exists:
    //
    //   T=1  len=6   223.3 ns/row       T=1  len=20   236.3
    //   T=8  len=6   223.3              T=8  len=20   235.5
    //   T=64 len=6   222.7              T=64 len=20   258.0
    let etype_vals: Vec<Option<Value>> = store
        .etype_names_by_id()
        .into_iter()
        .map(|n| n.map(|n| Value::Str(n.into())))
        .collect();
    eids.iter()
        .map(|&eid| {
            if eid == u32::MAX {
                return Value::Null;
            }
            let id = store
                .edge_ext_id(eid)
                .unwrap_or_else(|| GStr::from(format!("e{eid}")));
            let (src, dst) = store.edge_endpoints(eid).unwrap_or((0, 0));
            let ext = |n: u32| {
                store
                    .node_ext_id(n)
                    .unwrap_or_else(|| GStr::from(n.to_string()))
            };
            let labels = {
                let (primary, extra) = store.edge_label_ids(eid);
                // Same ORDER as before: the names were collected type-first then secondaries and
                // then sorted, and `sort_label_values` sorts the `Value`s by the same bytes
                // `sort_unstable` sorted the `&str`s by.
                let mut ls: Vec<Value> = Vec::with_capacity(1 + extra.len());

                if let Some(Some(v)) = primary.and_then(|t| etype_vals.get(t as usize)) {
                    ls.push(v.clone());
                }

                for &t in extra {
                    if let Some(Some(v)) = etype_vals.get(t as usize) {
                        ls.push(v.clone());
                    }
                }

                sort_label_values(&mut ls);
                Value::List(ls)
            };
            let mut props: Vec<(Value, Value)> = Vec::new();

            for (j, (_, m)) in maps.iter().enumerate() {
                if let Some(v) = m.get(&eid) {
                    if props.capacity() == 0 {
                        props.reserve(maps.len().min(PROP_PAIRS_RESERVE));
                    }

                    props.push((key_vals[j].clone(), v.clone()));
                }
            }
            Value::Map(Arc::new(vec![
                (field_key(Field::Id), Value::Str(id)),
                (field_key(Field::From), Value::Str(ext(src))),
                (field_key(Field::To), Value::Str(ext(dst))),
                (field_key(Field::Labels), labels),
                (field_key(Field::Properties), Value::Map(Arc::new(props))),
            ]))
        })
        .collect()
}

/// Render one element of an interleaved Gremlin `path()` per its (cycled) `by`
/// modulator. A vertex or an edge (`is_edge`); `Element` → the element map,
/// `Prop` → a property value, `Id`/`Label` → the ext-id / label string.
// Extract a dense id (`Value::Num`) as `u32` for path element rendering.
pub(super) fn num_as_u32(v: &Value) -> u32 {
    match v {
        Value::Num(n) => *n as u32,
        _ => 0,
    }
}

pub(super) fn render_gpath_elem(
    store: &Store,
    id: u32,
    is_edge: bool,
    by: &crate::ir::GPathBy,
) -> Value {
    use crate::ir::GPathBy;
    match by {
        GPathBy::Element => {
            if is_edge {
                edge_result_value(store, id)
            } else {
                node_result_value(store, id)
            }
        }
        GPathBy::Prop(k) => {
            if is_edge {
                store.edge_prop(id, k)
            } else {
                store.prop(id, k)
            }
        }
        GPathBy::Id => {
            let ext = if is_edge {
                store.edge_ext_id(id)
            } else {
                store.node_ext_id(id)
            };
            ext.map_or(Value::Null, Value::Str)
        }
        GPathBy::Label => {
            if is_edge {
                store
                    .edge_type_name(id)
                    .map_or(Value::Null, |t| Value::Str(t.into()))
            } else {
                store
                    .labels_of(id)
                    .into_iter()
                    .next()
                    .map_or(Value::Null, |l| Value::Str(l.into()))
            }
        }
    }
}

/// Render MANY nodes to their result maps, resolving the property columns ONCE for the
/// whole batch instead of two HashMap-by-key lookups per node per key (what calling
/// [`node_result_value`] per node costs). Byte-identical to per-node rendering: the
/// property map keeps `prop_keys` (sorted) order, filtered to present, and labels stay
/// sorted. The big win for element-materializing shapes — `fold()`, `path`, `valueMap`,
/// `elementMap`, and a bare `g.V()` frontier — where the per-node column re-resolution
/// dominated.
/// Sort a list of `Value::Str` labels by NAME, in place (item 772).
///
/// The labels path allocated TWICE per rendered element: `labels_of_refs` builds a `Vec<&str>`
/// to sort, then the caller builds a `Vec<Value>` from it. Collecting the `Value`s directly and
/// sorting them here is one allocation, and byte-identical: `GStr` orders by
/// `as_bytes().cmp()`, which IS `&str`'s byte order.
///
/// Measured at item 771: `labels(p)` cost 85.91 ns a row to render a ONE-element list.
///
/// The non-`Str` arm is unreachable — every element is built as `Value::Str` two lines above
/// each call — and is `Equal` rather than a panic so a future caller cannot turn a render into
/// an abort. A label list is at most a handful of entries, so `sort_unstable_by` on it is a few
/// comparisons.
fn sort_label_values(labels: &mut [Value]) {
    labels.sort_unstable_by(|a, b| match (a, b) {
        (Value::Str(x), Value::Str(y)) => x.cmp(y),
        _ => std::cmp::Ordering::Equal,
    });
}

/// How much room to reserve for an element's property pairs before filling it (item 771).
///
/// `collect()` from a `filter`/`filter_map` reserves NOTHING, because the iterator's `size_hint`
/// lower bound is 0 — so the pair `Vec` grows 1, 2, 4, … and a three-property node pays three
/// allocations and two copies to build one map. Measured on ONE store with three property
/// columns, so the walk is identical on both sides: rendering a node with 3 of 3 present cost
/// **393.21 ns a row against 104.23 for a node with 0 of 3** — about 96 ns per present
/// property, far more than a column read and two `Value` clones.
///
/// CAPPED, because the obvious `cols.len()` is wrong for the store this matters most on: a
/// heterogeneous people-graph has 50-200 property columns and a handful present per node, so
/// reserving one pair per COLUMN would allocate (and immediately free) kilobytes a row. The cap
/// reserves for the common node and leaves a wide-store outlier to grow from there.
///
/// RESERVED ON THE FIRST PUSH, NOT UP FRONT. `Vec::with_capacity` up front allocates even for a
/// node with NOTHING present, where `collect()` from an empty filter allocated nothing at all —
/// strictly worse, and a heterogeneous store is mostly sparse, which is the case the cap exists
/// for. Reserving when the first pair arrives keeps the empty node allocation-free and still
/// gives the dense node one allocation instead of a growth ladder.
const PROP_PAIRS_RESERVE: usize = 16;

/// Rows below which deduping cannot pay for its own pass, however many repeats there are.
const DEDUP_MIN_ROWS: usize = 1024;

/// How many table entries per ROW the first-index scan may allocate. Keeps a 1,000,000-node graph
/// returning a few thousand rows from allocating a 4 MB table to save nothing — the shape GQL's
/// `Counts` doc records as a 30x regression when a dense structure meets a narrow frontier.
const DEDUP_MAX_TABLE_PER_ROW: usize = 4;

/// Render a node column whose ids REPEAT by rendering each distinct id once and cloning.
///
/// Item 1111 priced `MATCH (p:Person)-[:KNOWS]->(q) RETURN q` at **328 ns a row** against 4.6 for
/// `RETURN q.age` on the identical plan — 98.6% of the row is this render — and found the reason
/// the hop costs 2.2x the scan PER ROW: its 100,000 rows cover only ~19,861 distinct nodes, so the
/// same element map is built about five times over.
///
/// A rendered node is `Value::Map(Arc::new(..))`, so a repeat is **one refcount bump** instead of
/// an external-id lookup, a label `Vec` with a sort, and two `Arc` allocations.
///
/// `None` falls through to the per-row render, and the two cases that return it are the ones where
/// this cannot pay: too few rows to amortize the scan, and a table too large for the row count.
/// The repeat test itself is the third — with fewer than one row in eight shared, the clone saves
/// less than the scan costs, so a scan-shaped column keeps exactly the path it had.
fn render_nodes_shared(store: &Store, ids: &[u32]) -> Option<Vec<Value>> {
    // A `u32::MAX` id is the NULL sentinel an optional hop leaves behind; it never indexes a table.
    let max_id = ids.iter().copied().filter(|&i| i != u32::MAX).max()?;
    let table = max_id as usize + 1;

    if table > ids.len().saturating_mul(DEDUP_MAX_TABLE_PER_ROW) {
        return None;
    }

    // `first[id]` is the index into `distinct` that id was given, or `u32::MAX` for unseen.
    let mut first = vec![u32::MAX; table];
    let mut distinct: Vec<u32> = Vec::new();
    let mut at: Vec<u32> = Vec::with_capacity(ids.len());

    for &id in ids {
        if id == u32::MAX {
            at.push(u32::MAX);

            continue;
        }

        let seen = first[id as usize];

        if seen == u32::MAX {
            let k = distinct.len() as u32;

            first[id as usize] = k;
            distinct.push(id);
            at.push(k);
        } else {
            at.push(seen);
        }
    }

    // Fewer than one row in eight shared is not worth the clone indirection.
    if distinct.len().saturating_mul(8) >= ids.len().saturating_mul(7) {
        return None;
    }

    let rendered = render_nodes_each(store, &distinct);

    Some(
        at.iter()
            .map(|&k| {
                if k == u32::MAX {
                    Value::Null
                } else {
                    rendered[k as usize].clone()
                }
            })
            .collect(),
    )
}

pub(super) fn render_nodes(store: &Store, ids: &[u32]) -> Vec<Value> {
    if ids.len() >= DEDUP_MIN_ROWS {
        if let Some(out) = render_nodes_shared(store, ids) {
            return out;
        }
    }

    render_nodes_each(store, ids)
}

fn render_nodes_each(store: &Store, ids: &[u32]) -> Vec<Value> {
    use crate::store::Column;
    use std::sync::Arc;
    let keys = store.prop_keys_arc();
    let cols: Vec<(&Arc<str>, &Column)> = keys
        .iter()
        .filter_map(|k| store.column(k).map(|c| (k, c)))
        .collect();
    // The property KEY `Value` is the same for every node, so build the K of them ONCE.
    // `Value::Str(Arc::clone(k).into())` per cell was an `Arc` clone immediately dropped plus
    // `GStr::new(&s)`, which COPIES the bytes — inline up to `INLINE_CAP` = 12 and a HEAP
    // ALLOCATION with a refcount header above it. A `GStr` clone is instead one relaxed
    // `fetch_add` for a heap string and a 16-byte struct copy for an inline one, so hoisting
    // is a clear win past 12 characters and neutral below it (item 391).
    //
    // The length axis is why this is worth doing: 465.6 ns/row at a 12-char key against 562.1
    // at 13 and ~595 at 20-40 — +24 ns PER PROPERTY the moment a name stops being inline, and
    // real schemas are full of `employeeNumber` and `departmentName`. Item 390 measured this
    // loop at 55 ns/property using keys "a".."d" and so never touched the heap path at all.
    let key_vals: Vec<Value> = cols
        .iter()
        .map(|(k, _)| Value::Str(Arc::clone(k).into()))
        .collect();
    // THE SAME HOIST FOR LABEL NAMES (item 1068), which item 391 did for property keys at four
    // sites and left here. `Value::Str(l.into())` on a `&str` runs `GStr::new`, which COPIES the
    // bytes — inline to `INLINE_CAP` = 12 and a HEAP ALLOCATION above it — so a label name longer
    // than twelve characters was allocating once PER NODE PER LABEL for a name shared by the whole
    // bucket. One `Value` per label ID instead, cloned per row: a relaxed `fetch_add` for a heap
    // string, a 16-byte copy for an inline one.
    //
    // The CORPUS CANNOT SHOW THIS, exactly as item 391's could not: its fixture labels are
    // `Person`/`Company`, both inline. The axis is name LENGTH, and real schemas are full of
    // `EmploymentRecord` and `PurchaseOrderLine`.
    let label_vals: Vec<Value> = store
        .label_names_table()
        .iter()
        .map(|n| Value::Str(n.as_str().into()))
        .collect();
    // COLUMN-MAJOR, not row-major (item 828). Row-major asked, for each row, "is this row present
    // in column 0? column 1? … column K?" — so a wide store cost K probes into K SEPARATE presence
    // vectors per row, one cache line each, and `element p` grew from 169.8 ns/row at K=0 to 1785.7
    // at K=200 (item 806's ladder) with item 827 confirming 313 -> 1181 through a whole query.
    //
    // Walking the columns OUTSIDE and the rows inside asks the same questions in the other order:
    // one presence vector at a time, probed at ASCENDING positions (a label bucket is sorted), so
    // the inner loop streams one allocation instead of striding across K.
    //
    // BYTE-IDENTICAL BY CONSTRUCTION, which is the whole reason this is a loop reorder and not a
    // representation change: `cols` is in `prop_keys_arc()` order, which is sorted, so appending
    // column by column leaves each row's pairs in exactly the order the row-major build produced.
    //
    // The cost is holding every row's `props` at once rather than one at a time. They are the
    // OUTPUT — each is about to become a `Value::Map`'s contents — so the total allocation is
    // unchanged and only its timing moves.
    let mut props_per_row: Vec<Vec<(Value, Value)>> = vec![Vec::new(); ids.len()];

    // ONE MATCH PER COLUMN, not two per CELL (item 1071). The generic loop asked
    // `c.present_at(id)` and then `c.read(id)`, and each of those matches the column's variant and
    // probes its presence bitmap — so a present cell paid two variant matches and three bitmap
    // reads where the variant is FIXED for the whole inner loop and one read suffices.
    //
    // Item 390's ablation put 47% of an element render in this loop, the largest share and the one
    // the two map-allocation attacks (392, 1070) left untouched.
    //
    // BYTE-IDENTICAL BY CONSTRUCTION, which is why this is a specialization and not a rewrite: the
    // generic path pushes when `present_at` = `present[i] || nulls[i]`, with the value from `read`,
    // which yields the datum when `present[i]` and `Value::Null` otherwise. Each arm below is
    // exactly that pair of conditions, inlined — a STORED null (`SET k = null`, which is
    // `present=false, nulls=true`) still pushes a `Value::Null` pair, and an absent cell still
    // pushes nothing.
    for (j, (_, c)) in cols.iter().enumerate() {
        // `present`/`nulls` are passed in rather than referred to by name: a `macro_rules!` body
        // is hygienic, so the match arm's bindings are not in scope inside it.
        macro_rules! walk {
            ($present:expr, $nulls:expr, $val:expr) => {
                for (r, &id) in ids.iter().enumerate() {
                    if id == u32::MAX {
                        continue;
                    }

                    let i = id as usize;
                    let props = &mut props_per_row[r];

                    if $present[i] {
                        if props.capacity() == 0 {
                            props.reserve(cols.len().min(PROP_PAIRS_RESERVE));
                        }

                        props.push((key_vals[j].clone(), $val(i)));
                    } else if $nulls[i] {
                        if props.capacity() == 0 {
                            props.reserve(cols.len().min(PROP_PAIRS_RESERVE));
                        }

                        props.push((key_vals[j].clone(), Value::Null));
                    }
                }
            };
        }

        match c {
            Column::Num {
                data,
                present,
                nulls,
            } => walk!(present, nulls, |i: usize| Value::Num(data[i])),
            Column::Str {
                data,
                present,
                nulls,
            } => walk!(present, nulls, |i: usize| Value::Str(data[i].clone())),
            Column::Dict {
                dict,
                codes,
                present,
                nulls,
            } => walk!(present, nulls, |i: usize| Value::Str(
                dict[codes[i] as usize].clone()
            )),
            Column::Bool {
                data,
                present,
                nulls,
            } => walk!(present, nulls, |i: usize| Value::Bool(data[i])),
            Column::Temporal {
                data,
                present,
                nulls,
                ..
            } => walk!(present, nulls, |i: usize| Value::Temporal(data[i])),
            // `Gen` has no `nulls` bitset — it stores a `Value::Null` in `data` directly — so it
            // keeps the generic path rather than being given a near-duplicate arm.
            Column::Gen { .. } => {
                for (r, &id) in ids.iter().enumerate() {
                    if id == u32::MAX {
                        continue;
                    }

                    if c.present_at(id as usize) {
                        let props = &mut props_per_row[r];

                        if props.capacity() == 0 {
                            props.reserve(cols.len().min(PROP_PAIRS_RESERVE));
                        }

                        props.push((key_vals[j].clone(), c.read(id as usize)));
                    }
                }
            }
        }
    }

    ids.iter()
        .zip(props_per_row)
        .map(|(&id, props)| {
            if id == u32::MAX {
                return Value::Null;
            }
            let ext = store
                .node_ext_id(id)
                .unwrap_or_else(|| GStr::from(id.to_string()));
            // `labels_of_refs` borrows each name and sorts once, where `labels_of` cloned a
            // `String` per label and sorted, and then this sorted again. Same order: both sort
            // the same names by the same byte ordering.
            let labels_list = {
                // Through the IDS, so the hoisted `label_vals` can be cloned. Same order as
                // before: the `Value`s are still sorted by bytes afterwards, and `label_vals` is
                // indexed by id rather than carrying any order of its own.
                let mut ls: Vec<Value> = store
                    .label_ids_of(id)
                    .iter()
                    .map(|&l| label_vals[l as usize].clone())
                    .collect();

                sort_label_values(&mut ls);
                Value::List(ls)
            };
            Value::Map(Arc::new(vec![
                (field_key(Field::Id), Value::Str(ext)),
                (field_key(Field::Labels), labels_list),
                (field_key(Field::Properties), Value::Map(Arc::new(props))),
            ]))
        })
        .collect()
}

/// Resolve the node property columns an element/value map reads, in the SAME order and
/// membership the per-node path produced — sorted keys (every present property, or the
/// `filter` list sorted), each paired with its column. Hoists the per-node
/// `prop_keys()` clone+sort and per-key HashMap probes out of the row loop; the caller
/// then does one `present_at`/`read` per column per node. Byte-identical: `prop_keys_arc`
/// is already sorted, a filter list is sorted here, and a filtered-then-sorted present
/// subset is the same set in the same order.
pub(super) fn resolve_node_cols<'a>(
    store: &'a Store,
    filter: &[String],
) -> Vec<(std::sync::Arc<str>, &'a crate::store::Column)> {
    use std::sync::Arc;
    if filter.is_empty() {
        store
            .prop_keys_arc()
            .iter()
            .filter_map(|k| store.column(k).map(|c| (Arc::clone(k), c)))
            .collect()
    } else {
        let mut keys = filter.to_vec();
        keys.sort();
        keys.into_iter()
            .filter_map(|k| store.column(&k).map(|c| (Arc::from(k.as_str()), c)))
            .collect()
    }
}

/// The canonical result map for a node — `{id, labels(sorted), properties(sorted by
/// key)}`, byte-identical to the TS engine's `val_to_value(Node)`.
/// Map a lineage node-id slice (`Value::Num(dense_id)` entries) to full vertex
/// element maps — the materialization behind `nodes(p)` and a Path's `vertices`.
/// A per-column render MEMO for the path accessors (item 809).
///
/// `nodes(p)` and `edges(p)` render one element map per element per ROW, and the paths in one
/// column share their elements heavily: `ANY SHORTEST (x)->*(y)` from one anchored source is a BFS
/// TREE, so a node at depth `d` lies on every path into its subtree and is rendered once per such
/// path. On the bench's 50,000-node social graph that is 47,007 rows whose path lengths sum to far
/// more renders than there are distinct nodes.
///
/// This is the shape item 355's rule says YES to — "a memo helps a REVISITED element and taxes a
/// VISITED-ONCE one" — and it is why five of `side()`'s six call sites were refused a memo at item
/// 591 while this one takes it: here an element is revisited once per path through it, by
/// construction of a shortest-path tree.
///
/// **It also LOWERS peak memory**, which is why there is no size cap. Without it every row's list
/// owns its own rendered copy of each shared prefix element and all rows are live at once in the
/// `Col`; with it they share one `Arc`, so the memo's entries replace duplicates rather than adding
/// to them.
///
/// Byte-identical by construction: `node_result_value`/`edge_result_value` are pure functions of
/// `(store, id)`, the store does not change during a column's evaluation, and a `Value::Map` clone
/// is an `Arc` refcount bump of the identical content.
pub(super) type RenderMemo = std::collections::HashMap<u32, Value>;

/// Map a lineage node-id slice to full node element maps, through a memo shared across the
/// rows of one column — behind `nodes(p)`, a Path value and Gremlin `path()`.
pub(super) fn path_node_values_memo(
    store: &Store,
    ids: &[Value],
    memo: &mut RenderMemo,
) -> Vec<Value> {
    ids.iter()
        .map(|v| match v {
            Value::Num(n) => memo
                .entry(*n as u32)
                .or_insert_with(|| node_result_value(store, *n as u32))
                .clone(),
            other => other.clone(),
        })
        .collect()
}

/// Map a lineage edge-id slice to full edge element maps, through the same memo — behind
/// `edges(p)` and a Path value.
pub(super) fn path_edge_values_memo(
    store: &Store,
    ids: &[Value],
    memo: &mut RenderMemo,
) -> Vec<Value> {
    ids.iter()
        .map(|v| match v {
            Value::Num(n) => memo
                .entry(*n as u32)
                .or_insert_with(|| edge_result_value(store, *n as u32))
                .clone(),
            other => other.clone(),
        })
        .collect()
}

pub(super) fn node_result_value(store: &Store, id: u32) -> Value {
    use std::sync::Arc;
    let ext = store
        .node_ext_id(id)
        .unwrap_or_else(|| GStr::from(id.to_string()));
    // `label_names_of` BORROWS each name and does NOT sort, so the `Value`s are collected once
    // and sorted in place (item 772) — one allocation where this had two. Same order: `GStr`
    // compares by bytes, which is what sorting the `&str`s did.
    let labels_list = {
        let mut ls: Vec<Value> = store
            .label_names_of(id)
            .map(|l| Value::Str(l.into()))
            .collect();

        sort_label_values(&mut ls);
        Value::List(ls)
    };
    // Present properties on this node, keyed in `prop_keys()` order — which is ALREADY
    // sorted, so the filtered subset stays sorted (the TS engine's props_map ordering) with no
    // re-sort and no intermediate Vec.
    //
    // ONE key lookup per property, not two: `has_prop` and `prop` each re-hash the key, and this
    // runs for every key on every row. `present_at`/`read` on the resolved column answer exactly
    // what they did — `has_prop` IS `present_at`, so a stored present-null still counts as
    // present and still renders as NULL.
    let props_map = Value::Map(Arc::new(
        store
            .prop_keys_arc()
            .iter()
            .filter_map(|k| {
                let col = store.column(k)?;
                col.present_at(id as usize)
                    .then(|| (Value::Str(Arc::clone(k).into()), col.read(id as usize)))
            })
            .collect(),
    ));
    Value::Map(Arc::new(vec![
        (field_key(Field::Id), Value::Str(ext)),
        (field_key(Field::Labels), labels_list),
        (field_key(Field::Properties), props_map),
    ]))
}

/// A field name in an element map.
#[derive(Copy, Clone)]
pub(super) enum Field {
    Id,
    Labels,
    Properties,
    From,
    To,
}

/// The element maps' field names, built ONCE for the process. `Value::Str` wraps a `GStr`, so
/// cloning one is a refcount bump, while `Value::Str("id".into())` allocates — and that was
/// three allocations per node row and five per edge row. Measured over 200,000 nodes it was
/// 34.9ns of a node element's 275.8ns, the single largest removable share.
pub(super) fn field_key(f: Field) -> Value {
    static KEYS: std::sync::OnceLock<[Value; 5]> = std::sync::OnceLock::new();
    KEYS.get_or_init(|| {
        [
            Value::Str("id".into()),
            Value::Str("labels".into()),
            Value::Str("properties".into()),
            Value::Str("from".into()),
            Value::Str("to".into()),
        ]
    })[f as usize]
        .clone()
}

/// A self-describing edge record `{id, label, outV, inV, properties}` — the shape
/// the TS engine's `subgraph_edge` builds (single `label` string; endpoints as external ids;
/// properties sorted by key).
pub(super) fn subgraph_edge_value(store: &Store, eid: u32) -> Value {
    use std::sync::Arc;
    let ext = |id: u32| store.node_ext_id(id).map_or(Value::Null, Value::Str);
    let (src, dst) = store.edge_endpoints(eid).unwrap_or((0, 0));
    let mut keys: Vec<String> = store
        .edge_prop_keys()
        .into_iter()
        .filter(|k| store.has_edge_prop(eid, k))
        .collect();
    keys.sort();
    // Exact, not capped: `keys` is already filtered to the present ones, so its length IS the
    // pair count and `map` over it reserves correctly on its own. Left explicit so the three
    // sites read the same way.
    let mut props: Vec<(Value, Value)> = Vec::with_capacity(keys.len());

    for k in keys {
        let v = store.edge_prop(eid, &k);
        props.push((Value::Str(k.into()), v));
    }
    Value::Map(Arc::new(vec![
        (
            Value::Str("id".into()),
            store.edge_ext_id(eid).map_or(Value::Null, Value::Str),
        ),
        (
            Value::Str("label".into()),
            store
                .edge_type_name(eid)
                .map_or(Value::Null, |s| Value::Str(s.into())),
        ),
        (Value::Str("outV".into()), ext(src)),
        (Value::Str("inV".into()), ext(dst)),
        (Value::Str("properties".into()), Value::Map(Arc::new(props))),
    ]))
}

/// The empty result a write statement returns (no columns, no rows).
pub(super) fn empty_rows() -> Rows {
    Rows {
        names: Vec::new(),
        rows: Flat::default(),
    }
}

/// The output column names a plan produces, seen through row-shape-preserving
/// operators (`Distinct`, `OrderPage`, `Filter`) down to the naming one. `None` means no
/// explicit projection — the row is the raw slot-0 frontier.
pub(crate) fn output_names(plan: &Plan) -> Option<Vec<String>> {
    match plan {
        Plan::Project { items, .. } => Some(items.iter().map(|(n, _)| n.clone()).collect()),
        Plan::Aggregate { keys, aggs, .. } => {
            let mut names: Vec<String> = keys.iter().map(|(n, _)| n.clone()).collect();
            names.extend(aggs.iter().map(|a| a.name.clone()));
            Some(names)
        }
        // A `Filter` keeps its input's columns, so it is seen through like `Distinct` (item 2774). Before, a
        // `Filter` over a WIDE projection named nothing and rendered slot 0 alone: `Filter <- Project [p0, p1]`
        // answered one column where `Project [p0, p1]` answered two. GQL never builds that top (RETURN is the
        // outermost operator), but the rewrite fuzzer's raw plans did, and item 2774's move of a filter BELOW such
        // a projection then changed the column count: the optimized plan was right and the raw reference was not.
        // A bare filtered frontier (`Filter <- Scan`) still names nothing, so its rendering is unchanged.
        Plan::Distinct { input }
        | Plan::OrderPage { input, .. }
        | Plan::SortLocal { input, .. }
        | Plan::Filter { input, .. } => output_names(input),
        // UNION names come from the LEFT arm (the TS engine's rule).
        Plan::Union { left, .. } => output_names(left),
        _ => None,
    }
}

/// Whether any expression in the plan reads the path (`Expr::Path`) — the signal
/// that lineage must be tracked. Computed once, for the whole plan.
fn scan_path(plan: &Plan, leaf: &dyn Fn(&Expr) -> bool) -> bool {
    fn reads_path_inner(e: &Expr, leaf: &dyn Fn(&Expr) -> bool) -> bool {
        if leaf(e) {
            return true;
        }
        match e {
            // Which path reads COUNT is the caller's `leaf`, checked above.
            Expr::Path
            | Expr::PathAccess { .. }
            | Expr::GremlinPath { .. }
            | Expr::GremlinFullPath { .. } => false,
            Expr::Compare { left, right, .. }
            | Expr::In {
                needle: left,
                haystack: right,
            } => reads_path_inner(left, leaf) || reads_path_inner(right, leaf),
            Expr::Not(x) => reads_path_inner(x, leaf),
            Expr::And(a, b)
            | Expr::Or(a, b)
            | Expr::Xor(a, b)
            | Expr::Arith {
                left: a, right: b, ..
            } => reads_path_inner(a, leaf) || reads_path_inner(b, leaf),
            Expr::Call { args, .. } | Expr::GraphPred { args, .. } | Expr::List { items: args } => {
                args.iter().any(|e| reads_path_inner(e, leaf))
            }
            Expr::Record { fields }
            | Expr::MapLit {
                entries: fields, ..
            } => fields.iter().any(|(_, e)| reads_path_inner(e, leaf)),
            Expr::Field { base, .. } => reads_path_inner(base, leaf),
            Expr::Index { base, index, .. } => {
                reads_path_inner(base, leaf) || reads_path_inner(index, leaf)
            }
            Expr::Case {
                branches,
                otherwise,
            } => {
                branches
                    .iter()
                    .any(|(c, v)| reads_path_inner(c, leaf) || reads_path_inner(v, leaf))
                    || otherwise
                        .as_deref()
                        .is_some_and(|e| reads_path_inner(e, leaf))
            }
            Expr::Cast { expr, .. } | Expr::IsNull { expr, .. } => reads_path_inner(expr, leaf),
            // An EXISTS body reads its OWN (sub-)path, never the outer one, and the
            // seed is built without lineage — so it never forces outer tracking.
            Expr::Slot(_)
            | Expr::Prop { .. }
            | Expr::Lit(_)
            | Expr::Param(_)
            | Expr::PropertyExists { .. }
            | Expr::IsLabeled { .. }
            | Expr::Exists { .. }
            | Expr::CountSubquery { .. }
            | Expr::ScalarSubquery { .. }
            | Expr::CollectSubquery { .. }
            | Expr::AggSubquery { .. }
            | Expr::UncorrelatedExists { .. }
            | Expr::UncorrelatedCount { .. }
            | Expr::UncorrelatedScalar { .. } => false,
        }
    }
    match plan {
        Plan::Scan { .. }
        | Plan::NodeSeed { .. }
        | Plan::EdgeScan
        | Plan::EdgeSeed { .. }
        | Plan::EdgeEndpointSeed { .. }
        | Plan::Row
        | Plan::IndexSeek { .. }
        | Plan::RangeSeek { .. }
        | Plan::Insert { .. }
        | Plan::InsertReturn { .. }
        | Plan::Merge { .. }
        | Plan::MergeEdge { .. }
        | Plan::AddEdge { .. }
        | Plan::AddEdgeStep { .. }
        | Plan::AddVertexStep { .. }
        | Plan::CallProcedure { .. }
        | Plan::TxControl { .. }
        | Plan::InsertFrom { .. }
        // Each of its reads is run, and asked, by itself.
        | Plan::Staged(_) => false,
        // otherV off a bare edge reads the lineage reference vertex.
        Plan::EdgeVertex { input, other, .. } => *other || scan_path(input, leaf),
        Plan::Sample { input, .. }
        | Plan::Enumerate { input, .. }
        | Plan::Expand { input, .. }
        | Plan::OptionalExpand { input, .. }
        | Plan::VarLength { input, .. }
        | Plan::RepeatGroup { input, .. }
        | Plan::NestedGroup { input, .. }
        | Plan::ShortestPath { input, .. }
        | Plan::Distinct { input }
        | Plan::Fail { input, .. }
        | Plan::DistinctBy { input, .. }
        | Plan::Tail { input, .. }
        | Plan::NullPadIfEmpty { input, .. }
        | Plan::GroupToMap { input }
        | Plan::AlgoAnnotate { input, .. }
        | Plan::SortLocal { input, .. } => scan_path(input, leaf),
        // tree() reads the path lineage itself, so its INPUT must track it.
        Plan::Tree { .. } => true,
        Plan::MapSlot { input, value, .. } => {
            reads_path_inner(value, leaf) || scan_path(input, leaf)
        }
        Plan::Subgraph { input, .. } => scan_path(input, leaf),
        Plan::ShortestPathEnum { input, .. } => scan_path(input, leaf),
        Plan::OptionalScan { input, filters, .. } => {
            filters.iter().any(|(_, e)| reads_path_inner(e, leaf)) || scan_path(input, leaf)
        }
        Plan::Unwind { input, list, .. } => reads_path_inner(list, leaf) || scan_path(input, leaf),
        Plan::Branch { input, bodies } => {
            scan_path(input, leaf) || bodies.iter().any(|p| scan_path(p, leaf))
        }
        Plan::PerElementBranch {
            input, cond, arms, ..
        } => {
            scan_path(input, leaf)
                || cond.as_deref().is_some_and(|p| scan_path(p, leaf))
                || arms.iter().any(|p| scan_path(p, leaf))
        }
        Plan::Reconverge { input, .. } => scan_path(input, leaf),
        Plan::IntervalExpand {
            input, qlo, qhi, ..
        } => reads_path_inner(qlo, leaf) || reads_path_inner(qhi, leaf) || scan_path(input, leaf),
        Plan::Filter { input, pred } => reads_path_inner(pred, leaf) || scan_path(input, leaf),
        // A `PathRecord` writes the step-history, so the plan must track lineage; the `input`
        // is walked for the same reason `Filter` walks its own (the decision is plan-global).
        Plan::PathRecord { .. } => true,
        Plan::Project { input, items } => {
            items.iter().any(|(_, e)| reads_path_inner(e, leaf)) || scan_path(input, leaf)
        }
        Plan::Aggregate { input, keys, aggs } => {
            keys.iter().any(|(_, e)| reads_path_inner(e, leaf))
                || aggs
                    .iter()
                    .any(|a| a.arg.as_ref().is_some_and(|e| reads_path_inner(e, leaf)))
                || scan_path(input, leaf)
        }
        Plan::OrderPage { input, keys, .. } => {
            keys.iter().any(|k| reads_path_inner(&k.expr, leaf)) || scan_path(input, leaf)
        }
        Plan::Join { left, right, .. } | Plan::Union { left, right, .. } => {
            scan_path(left, leaf) || scan_path(right, leaf)
        }
        // Its body builds the paths it reads itself, as a `CallInline` body does.
        Plan::EachRow { input, .. } => scan_path(input, leaf),
        // The subquery yields append columns; whether the OUTER plan needs a path
        // depends on its input (a path read inside the subquery is not surfaced).
        Plan::CallInline { input, yields, .. } => {
            scan_path(input, leaf) || yields.iter().any(|(_, e)| reads_path_inner(e, leaf))
        }
        Plan::Update { input, ops } => {
            scan_path(input, leaf)
                || ops.iter().any(|op| match op {
                    crate::ir::SetOp::Set { value, .. } => reads_path_inner(value, leaf),
                    crate::ir::SetOp::Remove { .. }
                    | crate::ir::SetOp::AddLabel { .. }
                    | crate::ir::SetOp::RemoveLabel { .. }
                    | crate::ir::SetOp::Delete { .. } => false,
                })
        }
        Plan::UpdateReturn { input, ops, tail } => {
            scan_path(input, leaf)
                || scan_path(tail, leaf)
                || ops.iter().any(|op| match op {
                    crate::ir::SetOp::Set { value, .. } => reads_path_inner(value, leaf),
                    crate::ir::SetOp::Remove { .. }
                    | crate::ir::SetOp::AddLabel { .. }
                    | crate::ir::SetOp::RemoveLabel { .. }
                    | crate::ir::SetOp::Delete { .. } => false,
                })
        }
    }
}

/// Whether any expression in the plan reads the path (`Expr::Path`) — the signal that
/// lineage must be tracked. Computed once, for the whole plan.
pub(crate) fn needs_lineage(plan: &Plan) -> bool {
    scan_path(plan, &|e| {
        matches!(
            e,
            Expr::Path
                | Expr::PathAccess { .. }
                | Expr::GremlinPath { .. }
                | Expr::GremlinFullPath { .. }
        )
    })
}

/// Whether any expression reads a path ELEMENT, as opposed to only its size. This is the
/// complement of `path_length(p)` / `cardinality(p)`: false means every path read in the
/// plan is a size, so the traversal can record sizes and skip building the chains.
///
/// It shares `scan_path` with [`needs_lineage`] deliberately. That walk enumerates every
/// `Plan` and every `Expr` variant with no wildcard arm, so a variant added later fails to
/// compile until it is classified here too — a second hand-written walk would instead go on
/// silently returning "no element read" for the new shape, and suppressing a path somebody
/// reads is a wrong answer, not a crash.
pub(crate) fn needs_path_elements(plan: &Plan) -> bool {
    scan_path(plan, &|e| match e {
        Expr::PathAccess { part } => !matches!(
            part,
            crate::ir::PathPart::Length | crate::ir::PathPart::Cardinality
        ),
        // A bare path, and both Gremlin path forms, hand back the elements themselves.
        Expr::Path | Expr::GremlinPath { .. } | Expr::GremlinFullPath { .. } => true,
        _ => false,
    })
}
