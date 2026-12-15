//! The general aggregate — the path every `Plan::Aggregate` takes when no fast path in
//! [`super::fastpath`] claims its shape.
//!
//! `aggregate` is the entry; `group_by`/`assign_groups` bucket rows and `fold_grouped` reduces
//! each bucket. `try_frontier_group_fold` and `try_dict_grouping` are the two shortcuts that live
//! here rather than in `fastpath` because they reuse this module's grouping machinery.
//!
//! The `sort_local_*` family is Gremlin's `order(local)`, which sorts WITHIN a value rather than
//! across rows. Summation order is fixed for byte-identity: `sum`/`avg` must fold in the same
//! order as the TypeScript engine, so these folds are not free to be reassociated.

use super::evaluator::*;
use super::order::FRONTIER_FOLD_MIN;
use super::*;
use crate::batch::{Batch, Col};
use crate::gstr::GStr;
use crate::ir::{Agg, AggFn};
use crate::store::{Column, Store};
use crate::value::{self, Value};

pub(super) fn aggregate(
    batch: &Batch,
    store: &Store,
    keys: &[(String, Expr)],
    aggs: &[Agg],
) -> Result<Batch, String> {
    let n = batch.rows();

    // With no keys the whole input is one group, and a scalar aggregate over EMPTY input
    // still emits that one group (SQL: `count(*)` over nothing is 0, one row). A single
    // dict-column key groups by CODE (first-seen) without decoding + string-hashing every
    // row — same group assignment as `assign_groups` on the decoded strings (a code and
    // its string share first-occurrence), so identical groups, order, and per-group
    // summation. Only a dict key over a node frontier takes it; every other key evals its
    // columns and groups as before.
    let (group_of, _first_row, n_groups, key_out) =
        if let Some((g, fr, kc)) = try_dict_grouping(keys, store, batch) {
            let ng = fr.len();
            (g, fr, ng, vec![kc])
        } else if let Some((g, kc, ng)) = try_node_prop_grouping(keys, store, batch) {
            // A single node PROPERTY key (Str/Num/Bool) grouped with the TYPED set read straight
            // off storage — no full `Col::Str` of `Arc` clones + byte key that eval + assign_
            // groups would build. Works on ANY materialized batch (a join, a filtered frontier,
            // a chain), so a grouped aggregate over a comma-join takes it too. Byte-identical.
            (g, Vec::new(), ng, vec![kc])
        } else if keys.is_empty() {
            (vec![0u32; n], Vec::new(), 1, Vec::new())
        } else {
            let key_cols: Vec<Col> = eval_all(keys.iter().map(|(_, e)| e), store, batch)?;
            let (g, fr) = assign_groups(&key_cols, n);
            let ng = fr.len();
            let ko = key_cols.iter().map(|c| c.gather(&fr)).collect();
            (g, fr, ng, ko)
        };

    let mut slots: Vec<Col> = key_out;

    for agg in aggs {
        // Raw min/max over a NUMERIC node-property arg: fold the `f64` off the column with
        // `cmp_num_total`, skipping the `Col::Num` eval and the per-cell `Value` boxing
        // `fold_grouped` pays. Byte-identical (same total order, null skip, all-null → NULL).
        // Only on a large frontier — on a small/filtered batch the random reads lose to
        // eval-then-fold on the compact column.
        if matches!(agg.func, AggFn::Min | AggFn::Max) && n >= FRONTIER_FOLD_MIN {
            if let Some(Expr::Prop { slot, key }) = &agg.arg {
                if let (Col::Nodes(frontier), Some(Column::Num { data, present, .. })) =
                    (batch.slot(*slot), store.column(key))
                {
                    slots.push(Col::Gen(fold_num_minmax(
                        frontier,
                        &group_of,
                        n_groups,
                        data,
                        present,
                        agg.func == AggFn::Min,
                    )));
                    continue;
                }
            }
        }
        let arg_col = agg
            .arg
            .as_ref()
            .map(|e| eval(e, store, batch))
            .transpose()?;
        // Ungrouped fold (`g.V()…fold()` / GQL `collect(x)`) over a VALUE column: the
        // whole input is one list, so CONSUME the column and MOVE each cell into it — no
        // per-element clone the grouped render path pays. Big for a fold of strings
        // (numbers were already cheap Copy). Elements (Nodes/Edges) still take the render
        // path — they must build an element map either way, so moving buys nothing there.
        // Byte-identical: row order and rendering are unchanged.
        let movable = keys.is_empty()
            && !agg.distinct // DISTINCT must dedup — fall through to fold_grouped
            && matches!(agg.func, AggFn::Collect | AggFn::CollectList)
            && matches!(
                arg_col,
                Some(Col::Str(_) | Col::Num(_) | Col::Bool(_) | Col::Gen(_) | Col::Nodes(_))
            );
        if movable {
            let mut list = col_into_values(arg_col.unwrap(), store);
            if agg.func == AggFn::CollectList {
                list.retain(|v| !v.is_null()); // collect_list drops NULLs (Collect keeps)
            }
            slots.push(Col::Gen(vec![Value::List(list)]));
            continue;
        }
        // A NUMERIC aggregate over a raw ELEMENT column (a vertex/edge frontier — e.g. a
        // union/coalesce/optional arm that yields elements, whose 'unknown' frontier slips
        // past the Gremlin parser's static current_is_element guard) is a type error: a
        // Vertex/Edge is not a number. `value_at` surfaces a node as its dense id, which
        // would SILENTLY SUM THE IDS; TinkerPop throws ClassCastException and pure-TS faults,
        // so fault here to match (`g.V().union(out(), …).sum()`). Collect/fold over elements
        // is fine (it builds a list of element maps), so only the numeric reducers fault.
        // A graph ELEMENT (a vertex/edge, carried unboxed in a Gen column) is neither numeric
        // nor comparable, so it faults for EVERY numeric reducer (min/max included).
        let elem_col = match arg_col.as_ref() {
            Some(Col::Nodes(v)) => !v.is_empty(),
            Some(Col::Edges(v)) => !v.is_empty(),
            Some(Col::Gen(vs)) => vs
                .iter()
                .any(|v| matches!(v, Value::Node(_) | Value::Edge(_))),
            _ => false,
        };
        // A path/list is not a NUMBER, so `sum`/`mean` fault (`union(path(), …).sum()`), but it
        // IS ordered (a list has a total order), so `min`/`max` over lists is fine (GQL
        // `min(m.tags)`) — only the strictly-numeric reducers reject it.
        let list_col = matches!(arg_col.as_ref(), Some(Col::Gen(vs))
            if vs.iter().any(|v| matches!(v, Value::List(_))));
        let numeric_only = matches!(
            agg.func,
            AggFn::Sum | AggFn::Avg | AggFn::StddevPop | AggFn::StddevSamp
        );
        let numeric_reducer = numeric_only
            || matches!(
                agg.func,
                AggFn::Min | AggFn::Max | AggFn::PercentileCont | AggFn::PercentileDisc
            );
        if (numeric_reducer && elem_col) || (numeric_only && list_col) {
            return Err(format!(
                "{}() over graph elements is not supported — a vertex/edge is not a number; \
                 project with values('<key>') first",
                agg.name
            ));
        }
        slots.push(Col::Gen(fold_grouped(
            agg,
            arg_col.as_ref(),
            &group_of,
            n_groups,
            store,
        )?));
    }

    let out = Batch::of(slots);
    // A Gremlin `group().by(k).by(values(v).<sum|mean|min|max>())` DROPS a group whose members carry no `v` (owner
    // ruling Q1, item 3727; TinkerPop 3.7.3 probed), where a group of only stored nulls still maps to `null`. Only
    // the input knows absent from null, so the presence mask decides which groups saw a value.
    if !keys.is_empty() {
        if let Some(mask) = aggs
            .iter()
            .find(|a| a.empty_no_row)
            .and_then(|a| a.arg.as_ref())
            .and_then(|e| super::prop_present_mask(e, store, batch))
        {
            let mut saw = vec![false; n_groups];
            for (i, &g) in group_of.iter().enumerate() {
                if mask[i] {
                    saw[g as usize] = true;
                }
            }
            if saw.contains(&false) {
                let keep: Vec<usize> = (0..n_groups).filter(|&g| saw[g]).collect();
                return Ok(out.gather(&keep));
            }
        }
    }
    Ok(out)
}

/// Group a node frontier by ONE of its properties, in first-seen order, reading the key
/// straight off storage with a TYPED set — `FnvMap<&str>` for Str (no `Arc` clone, no
/// `Col::Str` materialization), a per-code `Vec` for Dict, `FnvMap<u64>` group-bits for Num,
/// a 2-slot table for Bool. Returns `(group_of, key_out, n_groups)`, byte-identical to
/// `assign_groups`/`try_dict_grouping` over the same key (a value and its code/hash share a
/// first occurrence, absence is one Null group). This is the expensive half of a grouped
/// aggregate over a big frontier — the general path pays a full `Col::Str` of `Arc` clones
/// plus a byte key here; this pays neither.
pub(super) fn frontier_group_by(
    store: &Store,
    key: &str,
    frontier: &[u32],
) -> Option<(Vec<u32>, Vec<Value>, usize)> {
    let col = store.column(key)?;
    let mut group_of: Vec<u32> = Vec::with_capacity(frontier.len());
    let mut key_out: Vec<Value> = Vec::new();
    let mut null_group: Option<u32> = None;
    macro_rules! null_g {
        () => {{
            *null_group.get_or_insert_with(|| {
                let g = key_out.len() as u32;
                key_out.push(Value::Null);
                g
            })
        }};
    }
    match col {
        Column::Str { data, present, .. } => {
            let mut seen: FnvMap<&str, u32> = FnvMap::default();
            for &node in frontier {
                let g = if node != u32::MAX && present[node as usize] {
                    let s = data[node as usize].as_ref();
                    if let Some(&g) = seen.get(s) {
                        g
                    } else {
                        let g = key_out.len() as u32;
                        seen.insert(s, g);
                        key_out.push(Value::Str(data[node as usize].clone()));
                        g
                    }
                } else {
                    null_g!()
                };
                group_of.push(g);
            }
        }
        Column::Dict {
            dict,
            codes,
            present,
            ..
        } => {
            let mut code_to_group: Vec<u32> = vec![u32::MAX; dict.len()];
            for &node in frontier {
                let g = if node != u32::MAX && present[node as usize] {
                    let c = codes[node as usize] as usize;
                    if code_to_group[c] == u32::MAX {
                        code_to_group[c] = key_out.len() as u32;
                        key_out.push(Value::Str(dict[c].clone()));
                    }
                    code_to_group[c]
                } else {
                    null_g!()
                };
                group_of.push(g);
            }
        }
        Column::Num { data, present, .. } => {
            let mut seen: FnvMap<u64, u32> = FnvMap::default();
            for &node in frontier {
                let g = if node != u32::MAX && present[node as usize] {
                    let bits = value::num_group_bits(data[node as usize]);
                    if let Some(&g) = seen.get(&bits) {
                        g
                    } else {
                        let g = key_out.len() as u32;
                        seen.insert(bits, g);
                        key_out.push(Value::Num(data[node as usize]));
                        g
                    }
                } else {
                    null_g!()
                };
                group_of.push(g);
            }
        }
        Column::Bool { data, present, .. } => {
            let mut slot: [Option<u32>; 2] = [None, None];
            for &node in frontier {
                let g = if node != u32::MAX && present[node as usize] {
                    let b = usize::from(data[node as usize]);
                    *slot[b].get_or_insert_with(|| {
                        let g = key_out.len() as u32;
                        key_out.push(Value::Bool(data[node as usize]));
                        g
                    })
                } else {
                    null_g!()
                };
                group_of.push(g);
            }
        }
        _ => return None, // Temporal / Gen → the general path
    }
    let n = key_out.len();
    Some((group_of, key_out, n))
}

/// Fused grouped aggregate over a large hop-chain frontier: build `group_of` with the typed
/// [`frontier_group_by`] (skipping the full key `Col::Str` + byte key the general
/// [`aggregate`] pays) and reuse [`fold_grouped`] for the aggregates — byte-identical, but
/// without materializing the exploded frontier's KEY column. Wins exactly the case the
/// diagnostics isolated: a high-cardinality string group key over a multi-hop frontier.
/// `None` unless the key and every agg arg are plain properties of the chain frontier.
const FUSED_GROUP_ROWS: f64 = 100_000.0;

// The estimated-row gate of `try_frontier_group_fold`, OVERRIDABLE under `cfg(test)`. No unit test
// passed the 100,000-row gate (item 2641, by panic injection: zero tests reached the route's work),
// so the route had no test past it — and item 2641's ORDERING against the streamed fold could not be
// pinned either. Same technique as `with_stream_threshold`.
#[cfg(test)]
thread_local! {
    static FUSED_GROUP_OVERRIDE: std::cell::Cell<Option<f64>> = const { std::cell::Cell::new(None) };
    pub(crate) static FRONTIER_GROUP_SERVED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn fused_group_rows() -> f64 {
    FUSED_GROUP_OVERRIDE
        .with(|c| c.get())
        .unwrap_or(FUSED_GROUP_ROWS)
}

#[cfg(not(test))]
fn fused_group_rows() -> f64 {
    FUSED_GROUP_ROWS
}

/// Run `f` with `try_frontier_group_fold`'s row gate forced (`0.0` engages it for any size).
#[cfg(test)]
pub(crate) fn with_fused_group_rows<T>(rows: f64, f: impl FnOnce() -> T) -> T {
    let prev = FUSED_GROUP_OVERRIDE.with(|c| c.replace(Some(rows)));
    let out = f();
    FUSED_GROUP_OVERRIDE.with(|c| c.set(prev));
    out
}

pub(super) fn try_frontier_group_fold(
    input: &Plan,
    keys: &[(String, Expr)],
    aggs: &[Agg],
    store: &Store,
) -> Option<Batch> {
    let [(
        _,
        Expr::Prop {
            slot: kslot,
            key: kkey,
        },
    )] = keys
    else {
        return None;
    };
    if kkey.contains('.') {
        return None;
    }
    let width = chain_width(input).or_else(|| chain_pull_width(input))?;
    if *kslot != width - 1 {
        return None;
    }
    // Every agg arg must be a plain frontier property (or none, for count(*)) — so it reads
    // off the single-slot frontier batch after a slot remap. Any richer arg → general path.
    for a in aggs {
        match &a.arg {
            None => {}
            Some(Expr::Prop { slot, key }) if *slot == width - 1 && !key.contains('.') => {}
            _ => return None,
        }
    }
    // Gate on the ESTIMATED frontier size BEFORE any traversal/pull, so a SELECTIVE filter
    // (a small frontier) bails here with ZERO wasted work. Pulling and then bailing on a
    // post-hoc size check would double the pull for the fallback — a measured 0.30x
    // regression. The estimator models filter selectivity (an indexed `=` is exact); a wrong
    // estimate only costs time (byte-identical routes), never a row.
    if crate::cost::estimate(input, store).rows < fused_group_rows() {
        return None;
    }
    // A pure Scan/Expand chain gets its frontier cheaply and directly; a FILTERED chain is
    // pulled ONCE (the pull applies every filter) and its endpoint slot IS the filtered
    // frontier — same rows, same order the general path would group.
    let frontier = match frontier_ids(input, store) {
        Some(f) => f,
        None => {
            let b = pull(input, store, false).ok()?;
            let Col::Nodes(f) = b.slot(width - 1) else {
                return None;
            };
            f.clone()
        }
    };
    let (group_of, key_out, n_groups) = frontier_group_by(store, kkey, &frontier)?;
    let mut slots: Vec<Col> = vec![Col::Gen(key_out)];
    let mut fb: Option<Batch> = None; // built lazily (only for args that need fold_grouped)
    for agg in aggs {
        // min/max over a NUMERIC frontier property folds RAW off the column (`f64`,
        // `cmp_num_total`) — no per-row `value_at` boxing to `Value` + general `cmp_total`,
        // which the diagnostics showed is the whole remaining cost over a big frontier.
        if matches!(agg.func, AggFn::Min | AggFn::Max) {
            if let Some(Expr::Prop { key, .. }) = &agg.arg {
                if let Some(Column::Num { data, present, .. }) = store.column(key) {
                    slots.push(Col::Gen(fold_num_minmax(
                        &frontier,
                        &group_of,
                        n_groups,
                        data,
                        present,
                        agg.func == AggFn::Min,
                    )));
                    continue;
                }
            }
        }
        // count(*) needs no arg column; anything else reads the arg off the frontier (slot 0
        // of `fb`) and reuses the general byte-identical fold.
        let arg_col = match &agg.arg {
            None => None,
            Some(Expr::Prop { key, .. }) => {
                let b = fb.get_or_insert_with(|| Batch::single(Col::Nodes(frontier.clone())));
                Some(
                    eval(
                        &Expr::Prop {
                            slot: 0,
                            key: key.clone(),
                        },
                        store,
                        b,
                    )
                    .ok()?,
                )
            }
            _ => return None,
        };
        slots.push(Col::Gen(
            fold_grouped(agg, arg_col.as_ref(), &group_of, n_groups, store).ok()?,
        ));
    }
    #[cfg(test)]
    FRONTIER_GROUP_SERVED.with(|c| c.set(c.get() + 1));
    Some(Batch::of(slots))
}

/// Per-group min/max of a NUMERIC frontier column, folded RAW: `f64` compared with
/// `cmp_num_total` (the same total order [`fold_grouped`]'s `cmp_total` uses for two
/// numbers), a NULL/absent cell skipped, an all-null group → NULL. Avoids boxing every cell
/// to a `Value` and the general comparison — byte-identical, far cheaper over a big frontier.
fn fold_num_minmax(
    frontier: &[u32],
    group_of: &[u32],
    n_groups: usize,
    data: &[f64],
    present: &[bool],
    want_min: bool,
) -> Vec<Value> {
    let mut best: Vec<Option<f64>> = vec![None; n_groups];
    for (i, &g) in group_of.iter().enumerate() {
        let node = frontier[i];
        if node == u32::MAX || !present[node as usize] {
            continue;
        }
        let x = data[node as usize];
        let slot = &mut best[g as usize];
        *slot = Some(match *slot {
            None => x,
            Some(cur) => {
                let ord = value::cmp_num_total(x, cur);
                if (want_min && ord.is_lt()) || (!want_min && ord.is_gt()) {
                    x
                } else {
                    cur
                }
            }
        });
    }
    best.into_iter()
        .map(|o| o.map_or(Value::Null, Value::Num))
        .collect()
}

/// First-seen grouping for a SINGLE dict-column key, by code — avoiding the per-row dict
/// decode + string hash `assign_groups` would pay. Returns `(group_of, first_row,
/// key_output_col)`; the key output is each group's decoded value (absent → NULL), built
/// once per group. `None` unless the sole key is `Prop{slot, <dict col>}` over a node
/// frontier. Byte-identical grouping: a code and its string share their first occurrence.
fn try_dict_grouping(
    keys: &[(String, Expr)],
    store: &Store,
    batch: &Batch,
) -> Option<(Vec<u32>, Vec<usize>, Col)> {
    let [(_, Expr::Prop { slot, key })] = keys else {
        return None;
    };
    let Some(Column::Dict {
        dict,
        codes,
        present,
        ..
    }) = store.column(key)
    else {
        return None;
    };
    let Col::Nodes(ids) = batch.slot(*slot) else {
        return None;
    };
    let mut code_to_group: Vec<u32> = vec![u32::MAX; dict.len()];
    let mut null_group: Option<u32> = None;
    let mut first_row: Vec<usize> = Vec::new();
    let mut key_vals: Vec<Value> = Vec::new();
    let mut group_of: Vec<u32> = Vec::with_capacity(ids.len());
    for (i, &id) in ids.iter().enumerate() {
        let g = if id != u32::MAX && present[id as usize] {
            let c = codes[id as usize] as usize;
            if code_to_group[c] == u32::MAX {
                code_to_group[c] = first_row.len() as u32;
                first_row.push(i);
                key_vals.push(Value::Str(dict[c].clone()));
            }
            code_to_group[c]
        } else {
            *null_group.get_or_insert_with(|| {
                let g = first_row.len() as u32;
                first_row.push(i);
                key_vals.push(Value::Null);
                g
            })
        };
        group_of.push(g);
    }
    Some((group_of, first_row, Col::Gen(key_vals)))
}

/// Assign a dense, first-seen group id to every row from its key columns.
/// Returns `(group_of, first_row)`: `group_of[i]` is row `i`'s group,
/// `first_row[g]` the row that opened group `g`. A single native key column is
/// grouped on its raw type with no boxing; anything else falls back to a reused
/// byte key ([`value::group_key_into`]). Both honor the one grouping contract.
pub(super) fn assign_groups(key_cols: &[Col], n: usize) -> (Vec<u32>, Vec<usize>) {
    if let [only] = key_cols {
        match only {
            Col::Num(v) => return group_by(n, v.iter().map(|&x| value::num_group_bits(x))),
            // Node ids are small non-negative integers: their id IS the key, and
            // it matches `value_at` (which surfaces a node as `Num(id)`, whose
            // group bits are the same integer).
            Col::Nodes(v) | Col::Edges(v) => return group_by(n, v.iter().map(|&x| u64::from(x))),
            Col::Bool(v) => return group_by(n, v.iter().map(|&b| u64::from(b))),
            Col::Str(v) => return group_by_arc(v),
            // A homogeneous DATE column groups on its `days` (item 848). A temporal key
            // materializes as `Col::Gen`, so before item 848 it fell to the byte-key path below,
            // which calls `group_key_into` -> `t.format()` and allocates an ISO String PER ROW.
            // Measured at 200,000 rows over 1,000 distinct keys: `GROUP BY <date>` with
            // `count(*)` cost 21,463us against a `Num` key's 1,137 (18.9x) and `sum` 22,285
            // against 1,929 (11.6x).
            //
            // TWO PASSES AND NO ALLOCATION: the first confirms every cell is a `Date` or `Null`,
            // the second groups. That replaces n String allocations with 2n reads, and it is why
            // the check is not "look at the first value" — a `Col::Gen` is the MIXED column, so
            // the homogeneous case has to be established rather than assumed.
            //
            // The equivalence is the general path's, for item 840's reason: `group_key` keys a
            // temporal by its rendering, and `Date::format` is injective on `days`. `u64::MAX` is
            // the Null group and no date can collide with it — `d.days as u32` widens to at most
            // 0xFFFF_FFFF. First-seen order is unchanged, since `group_by` assigns in row order
            // exactly as the byte-key loop does.
            //
            // Only `Date`: the kinds carrying a sub-second or zone part have not had their
            // field-vs-render injectivity established, so they keep the byte key.
            Col::Gen(v)
                if v.iter().all(|x| {
                    matches!(
                        x,
                        Value::Null | Value::Temporal(crate::temporal::Temporal::Date(_))
                    )
                }) =>
            {
                return group_by(
                    n,
                    v.iter().map(|x| match x {
                        Value::Temporal(crate::temporal::Temporal::Date(d)) => {
                            u64::from(d.days as u32)
                        }
                        _ => u64::MAX,
                    }),
                );
            }
            // EVERY OTHER raw-keyable kind (item 1022), and MIXED kinds among them. The `Date`
            // arm above packs into a `u64` and cannot widen to `(secs, nanos, offset)`;
            // `group_by` is generic over its key, so this one groups on the structural tuple
            // `distinct::temporal_group_key` returns — whose leading KIND RANK is why a mixed
            // `Col::Gen` is safe here: `Time(5, 7)` and `DateTime(5, 7)` carry equal fields and
            // are different values that `group_key` keeps apart.
            //
            // The arm above stays for `Date` rather than being folded in, for item 1015's
            // measured reason: a narrow key beats a general one, and generalizing a date key cost
            // its own column 2.0x there.
            //
            // The injectivity the old comment called unestablished was established at item 1015,
            // from `temporal.rs`: `fmt_frac` pads then trims, `fmt_year` and `fmt_offset` widen
            // rather than truncate, `civil_from_days` is a bijection, and a zoned instant is the
            // rendered local value minus the rendered offset. `Duration` is still excluded —
            // `temporal_group_key` returns `None` for it, so the guard below rejects the column
            // and it keeps the byte key.
            //
            // Measured (`temporal_distinct_1015`'s frontier column, 200,000 rows / 1,000
            // distinct): `datetime` **40,388 us** and `zoned` **57,161** against `num`'s 1,787
            // and the already-fast `date` arm's 2,230.
            Col::Gen(v)
                if v.iter().all(|x| match x {
                    Value::Null => true,
                    Value::Temporal(t) => super::distinct::temporal_group_key(*t).is_some(),
                    _ => false,
                }) =>
            {
                return group_by(
                    n,
                    v.iter().map(|x| match x {
                        Value::Temporal(t) => super::distinct::temporal_group_key(*t),
                        // `None` IS the Null group, and it cannot collide with any key because
                        // every keyable temporal yields `Some`.
                        _ => None,
                    }),
                );
            }
            Col::Gen(_) => {} // mixed with non-temporals: fall through to the byte-key path
        }
    }
    // General path: self-delimiting byte key per row, reused buffer, allocate
    // only when a row opens a new group.
    let mut of: FnvMap<Vec<u8>, u32> = FnvMap::default();
    let mut group_of = Vec::with_capacity(n);
    let mut first_row = Vec::new();
    let mut buf = Vec::new();
    for i in 0..n {
        buf.clear();
        for kc in key_cols {
            value::group_key_into(&kc.value_at(i), &mut buf);
        }
        let g = match of.get(buf.as_slice()) {
            Some(&g) => g,
            None => {
                let g = first_row.len() as u32;
                of.insert(buf.clone(), g);
                first_row.push(i);
                g
            }
        };
        group_of.push(g);
    }
    (group_of, first_row)
}

/// Group by a per-row key of a `Hash + Eq` type (the typed fast path).
fn group_by<K: std::hash::Hash + Eq>(
    n: usize,
    keys: impl Iterator<Item = K>,
) -> (Vec<u32>, Vec<usize>) {
    let mut of: FnvMap<K, u32> = FnvMap::default();
    let mut group_of = Vec::with_capacity(n);
    let mut first_row = Vec::new();
    for (i, k) in keys.enumerate() {
        let g = match of.get(&k) {
            Some(&g) => g,
            None => {
                let g = first_row.len() as u32;
                of.insert(k, g);
                first_row.push(i);
                g
            }
        };
        group_of.push(g);
    }
    (group_of, first_row)
}

/// Group a string column keyed on the `Arc<str>` itself: a row that opens a new
/// group stores a clone of the shared pointer (a refcount bump), NOT a freshly
/// allocated `Box<str>` — so a million distinct strings cost a million refcount
/// bumps, not a million heap allocations + copies. Lookups borrow `&str`, so a
/// repeated string never touches the allocator.
fn group_by_arc(keys: &[GStr]) -> (Vec<u32>, Vec<usize>) {
    // Pre-size for the worst case (all-distinct) so the map never rehashes while
    // filling — the rehash chain dominated an all-unique million-key merge.
    let mut of: FnvMap<GStr, u32> =
        FnvMap::with_capacity_and_hasher(keys.len(), Default::default());
    let mut group_of = Vec::with_capacity(keys.len());
    let mut first_row = Vec::new();
    for (i, k) in keys.iter().enumerate() {
        let g = match of.get(k.as_ref()) {
            Some(&g) => g,
            None => {
                let g = first_row.len() as u32;
                of.insert(k.clone(), g);
                first_row.push(i);
                g
            }
        };
        group_of.push(g);
    }
    (group_of, first_row)
}

/// Sort one cell in place for `order(local)`: a `List` by its elements, a `Map`
/// by its values (TinkerPop's default local map ordering), anything else
/// unchanged. Order is the value contract's `cmp_total`; `descending` reverses.
/// Does a locally-sorted cell's SORT KEY resolve to a graph element? Elements have no natural
/// order, and `order(local)` over them FAULTS — the same rule the global `order()` applies via
/// `order_page`'s `fault_on_element`, which this step never got.
///
/// GROUND TRUTH (`tinkerpop/gremlin-console`, `createModern()`):
/// `g.V().fold().order(Scope.local)` and `g.E().fold().order(Scope.local)` both throw
/// `ClassCastException`, while `g.V().values('name').fold().order(Scope.local)` sorts. The TS
/// engine already throws `E_SYNTAX` with this message for the same shapes; native answered,
/// which is the divergence the `order(local)` fuzzer arm found on its first run (item 88).
///
/// Only the keys ACTUALLY USED are checked: `by(keys)` sorts a Map on its keys, so a Map of
/// `name -> vertex` is orderable that way and faults only on its values (TinkerPop agrees —
/// `groupCount().by('name').order(Scope.local).by(keys)` sorts).
/// The whole element check for one batch, OUT OF LINE.
///
/// It lives here rather than inline in `pull`'s `SortLocal` arm because that match has 54 arms
/// and code added to one of them moves the rest: the inline version measured a REPRODUCIBLE
/// 1.21x on `query/gql|filter age>50` (294.2us against 356.0us, min of three each way, ranges
/// not overlapping) — a query with no local sort in it at all. One `#[cold]` call keeps the
/// arm's footprint to nothing and the regression went away.
#[cold]
/// Gremlin `order(local)` over a whole batch: the ENTIRE body of the `SortLocal` arm,
/// deliberately out of line.
///
/// `pull`'s match has 54 arms and code added to one of them moves the rest. Measured: the
/// element check written INLINE in the arm cost a reproducible 1.21x on
/// `query/gql|filter age>50` (303.8 -> 367.3 ns/row, min of three interleaved A/B rounds) —
/// a counting query with no local sort anywhere in it. Removing just the call restored it,
/// so it was layout, not work. Hoisting the whole arm out leaves `pull` SMALLER than before
/// the check existed.
///
/// `lineage` is preserved here and dropped by [`sort_local_body`]; that difference is the
/// pre-existing one between the `pull` and `pull_body` arms, not a new choice.
pub(super) fn sort_local_batch(
    batch: Batch,
    descending: bool,
    by_key: bool,
) -> Result<Batch, String> {
    let Some(sorted) = sort_local_slot(&batch, descending, by_key)? else {
        return Ok(batch);
    };
    let mut slots: Vec<Col> = batch.slots.clone();
    if !slots.is_empty() {
        slots[0] = Col::Gen(sorted);
    }
    let mut out = Batch::of(slots);
    out.lineage = batch.lineage;
    Ok(out)
}

/// [`sort_local_batch`] for a branch body, which assembles with `Batch::of` and so does not
/// carry lineage across.
pub(super) fn sort_local_body(
    batch: Batch,
    descending: bool,
    by_key: bool,
) -> Result<Batch, String> {
    let Some(sorted) = sort_local_slot(&batch, descending, by_key)? else {
        return Ok(batch);
    };
    let mut slots: Vec<Col> = batch.slots.clone();
    if !slots.is_empty() {
        slots[0] = Col::Gen(sorted);
    }
    Ok(Batch::of(slots))
}

/// The sorted slot-0 cells, or `None` when the step is a pass-through.
///
/// NOTHING TO SORT, so leave the batch alone. `sort_local_cell` returns anything that is not
/// a `List` or a `Map` unchanged, and ONLY a `Col::Gen` can hold one: every typed column
/// (`Nodes`, `Edges`, `Num`, `Bool`, `Str`) holds scalars. So over a typed slot 0 this step
/// was already the identity on the VALUES — while still replacing the column with `Col::Gen`.
///
/// That de-opt was a WRONG ANSWER, not a slow path. `Col::Nodes` boxes to `Value::Num(id)`,
/// so the frontier stopped being a frontier: measured on a 40-vertex degree-3 fixture,
/// `g.V().out('R').count()` is 120 and `g.V().order(local).out('R').count()` was 0 — the hop
/// found nothing — and `g.V().order(local).values('name').count()` was 0 for the same reason.
/// It cost 7.62ns a row on a scalar slot for that privilege.
fn sort_local_slot(
    batch: &Batch,
    descending: bool,
    by_key: bool,
) -> Result<Option<Vec<Value>>, String> {
    if !matches!(batch.slots.first(), Some(Col::Gen(_))) {
        return Ok(None);
    }
    // An element has no natural order, so sorting a list/map OF elements faults — the same
    // rule `order_page` applies to a global `order()`, with the same message, which this step
    // never had. Checked before any sorting so the error does not depend on how far the loop
    // got.
    check_sort_local_elements(batch, by_key)?;
    let n = batch.rows();
    Ok(Some(
        (0..n)
            .map(|i| sort_local_cell(batch.slot(0).value_at(i), descending, by_key))
            .collect(),
    ))
}

pub(super) fn check_sort_local_elements(batch: &Batch, by_key: bool) -> Result<(), String> {
    for i in 0..batch.rows() {
        if sort_local_key_is_element(&batch.slot(0).value_at(i), by_key) {
            return Err(
                "order() over graph elements is not supported — elements have no \
                        natural order; use order().by('<key>')"
                    .into(),
            );
        }
    }
    Ok(())
}

pub(super) fn sort_local_key_is_element(v: &Value, by_key: bool) -> bool {
    // An element reaches a locally-sorted list in EITHER form. A `Gen` cell from a branch
    // carries the unboxed `Value::Node`/`Value::Edge` ref, but `fold()` RENDERS first, so the
    // common shape — `g.V().fold().order(local)` — is a list of element MAPS
    // (`{id, labels, properties}`). Checking only the refs found nothing and the fault never
    // fired; `vertex_map_ext_id`/`edge_map_ext_id` are the repo's existing test for the
    // rendered form, keyed on the exact field set.
    let is_elem = |x: &Value| {
        matches!(x, Value::Node(_) | Value::Edge(_))
            || super::render::vertex_map_ext_id(x).is_some()
            || super::render::edge_map_ext_id(x).is_some()
    };
    match v {
        Value::List(items) => items.iter().any(is_elem),
        Value::Map(pairs) => pairs
            .iter()
            .any(|(k, val)| is_elem(if by_key { k } else { val })),
        _ => false,
    }
}

/// Gremlin's orderability for ONE comparison: NULL is the least value, then the shared
/// `cmp_total` for everything else.
///
/// `cmp_total`'s rank puts `Null` at 7 — nulls LAST — because that is the ISO `ORDER BY`
/// default, and `ir::SortKey` records the split: GQL sets `nulls_first: false` for both ASC
/// and DESC, Gremlin sets `nulls_first: !descending`. The GLOBAL `order()` honours that flag
/// in `order::row_cmp`, which is why `g.V().values('k').order()` already agrees with TS and
/// with TinkerPop. `order(local)` went straight to `cmp_total` and so sorted nulls last:
/// native answered `[1, 2, null]` where TS and TinkerPop both say `[null, 1, 2]`.
///
/// Ranking null least and letting the caller's DESC reversal carry it to the end reproduces
/// TinkerPop exactly, where DESC is a plain reversal of the whole comparator — verified in a
/// real console on `createModern()`:
///
/// ```text
/// g.inject(2, null, 1).order()                    -> [null, 1, 2]
/// g.inject(2, null, 1).order().by(Order.desc)     -> [2, 1, null]
/// g.inject(2, null, 1).fold().order(Scope.local)  -> [[null, 1, 2]]
/// g.inject("b", null, "a").order()                -> [null, a, b]
/// g.inject(2, null, "a").order()                  -> [null, 2, a]
/// ```
fn cmp_local_gremlin(a: &Value, b: &Value) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    match (a.is_null(), b.is_null()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => value::cmp_total(a, b),
    }
}

pub(super) fn sort_local_cell(v: Value, descending: bool, by_key: bool) -> Value {
    let dir = |ord: std::cmp::Ordering| if descending { ord.reverse() } else { ord };
    match v {
        Value::List(mut items) => {
            items.sort_by(|a, b| dir(cmp_local_gremlin(a, b)));
            Value::List(items)
        }
        Value::Map(pairs) => {
            let mut pairs = (*pairs).clone();
            // `by(values)` (the default) sorts on the entry value; `by(keys)` on the key.
            pairs.sort_by(|a, b| {
                let (l, r) = if by_key { (&a.0, &b.0) } else { (&a.1, &b.1) };
                dir(cmp_local_gremlin(l, r))
            });
            Value::Map(std::sync::Arc::new(pairs))
        }
        other => other,
    }
}

/// Fold one aggregate to one value per group in a single streaming pass over the
/// group labelling. Null policy and ordering come from the value contract;
/// nothing here restates them.
/// The running state of ONE group's `sum`/`avg`: total + count of non-null NUMERIC values.
///
/// SUM ALSO folds a group of DURATIONs component-wise (ISO-8601 duration addition is always
/// well-defined — months, days, seconds and nanos add independently; only an i64 overflow
/// faults). AVG cannot: dividing months by an arbitrary count is ill-defined, so a duration
/// under AVG stays a DATA EXCEPTION. A group that MIXES numbers and durations, a non-DURATION
/// temporal (date/time), or any other non-null non-numeric value is a data exception —
/// sum()/avg() never coerce (the SQL rule of binary arithmetic). NULLs are skipped. SUM of an
/// empty/all-null group is 0, AVG NULL.
///
/// A LEFT fold in feed order. Feeding the same values in the same order gives the same bits,
/// which is what lets the block-streamed fold be byte-identical to the materialized one.
#[derive(Clone, Default)]
pub(super) struct SumAcc {
    total: f64,
    cnt: u64,
    dur: Option<crate::temporal::Duration>,
}

impl SumAcc {
    #[inline]
    pub(super) fn feed(&mut self, v: Value, agg: &Agg) -> Result<(), String> {
        use crate::temporal::Temporal;
        match v {
            Value::Null => {}
            Value::Num(x) => {
                if self.dur.is_some() {
                    return Err("sum() cannot mix numbers and durations".into());
                }
                self.total += x;
                self.cnt += 1;
            }
            Value::Temporal(Temporal::Duration(d)) if agg.func == AggFn::Sum => {
                if self.cnt > 0 {
                    return Err("sum() cannot mix numbers and durations".into());
                }
                self.dur = Some(match self.dur {
                    Some(acc) => acc
                        .add(&d)
                        .ok_or_else(|| "duration sum is out of range".to_string())?,
                    None => d,
                });
            }
            // A Gremlin multi-key `values('v','k')` arg is a LIST — flatten it,
            // summing each numeric element (skipping non-numeric/null).
            Value::List(items) if agg.null_on_empty => {
                for el in &items {
                    if let Value::Num(x) = el {
                        self.total += x;
                        self.cnt += 1;
                    }
                }
            }
            // A non-numeric SCALAR (a vertex/edge/string) is a data exception in
            // BOTH engines — sum()/avg() never coerce. TinkerPop's `sum()` over
            // vertices throws (you can't add a Vertex), so `g.V().sum()` faults
            // rather than silently skipping. (Gremlin still differs only in that an
            // EMPTY/all-null sum() is NULL — handled in `finish` — not GQL/SQL's 0.)
            _ => return Err("sum()/avg() require numeric values".into()),
        }
        Ok(())
    }

    /// The fold of a store `Column::Num` read at `ids`, in order, WITHOUT building the column
    /// (item 2647): `read_property` evaluates a present cell to `Value::Num(data[id])` and an absent
    /// one to `Null`, which `feed` skips — so adding `data[id]` where `present[id]` holds is the
    /// same left fold, the same bits. A number after a duration is `feed`'s mixing error.
    #[inline]
    pub(super) fn feed_column(
        &mut self,
        ids: &[u32],
        data: &[f64],
        present: &[bool],
    ) -> Result<(), String> {
        // The duration check HOISTED: after a duration, the first present cell is the mixing
        // error; otherwise the hot loop carries only the `present` branch.
        if self.dur.is_some() {
            if ids.iter().any(|&id| present[id as usize]) {
                return Err("sum() cannot mix numbers and durations".into());
            }
            return Ok(());
        }
        let (mut total, mut cnt) = (self.total, self.cnt);
        for &id in ids {
            let i = id as usize;
            if present[i] {
                total += data[i];
                cnt += 1;
            }
        }
        self.total = total;
        self.cnt = cnt;
        Ok(())
    }

    /// `feed(Value::Num(x))` for every `x` in order, without boxing a `Value` per row (item 2645).
    /// A `Col::Num` holds no NULLs (`value_at` is always `Value::Num`), so the per-row `feed`
    /// reduces to the duration check plus `total += x; cnt += 1` — the SAME left fold, in the same
    /// order, so the same bits. The duration check is hoisted: a number after a duration is
    /// `feed`'s mixing error, raised here for a non-empty slice.
    #[inline]
    pub(super) fn feed_nums(&mut self, xs: &[f64]) -> Result<(), String> {
        if xs.is_empty() {
            return Ok(());
        }
        if self.dur.is_some() {
            return Err("sum() cannot mix numbers and durations".into());
        }
        for &x in xs {
            self.total += x;
        }
        self.cnt += xs.len() as u64;
        Ok(())
    }

    pub(super) fn finish(&self, agg: &Agg) -> Value {
        use crate::temporal::Temporal;
        if let Some(d) = self.dur {
            Value::Temporal(Temporal::Duration(d)) // SUM of durations
        } else if agg.func == AggFn::Sum {
            if self.cnt == 0 && agg.null_on_empty {
                Value::Null // Gremlin sum() of nothing is NULL
            } else {
                Value::Num(self.total) // 0.0 when cnt == 0 (GQL/SQL)
            }
        } else if self.cnt == 0 {
            Value::Null // AVG of nothing
        } else {
            Value::Num(self.total / self.cnt as f64)
        }
    }
}

// A FORCED block size for the streamed fold, under `cfg(test)` only, so a small fixture can
// force many blocks — otherwise the block loop is only ever entered at a scale no unit test
// builds, which is exactly how `pull_top_output_streamed` went uncompared (item 2426). `None`
// (always, outside tests) means the adaptive sizing below.
#[cfg(test)]
thread_local! {
    static FOLD_BLOCK: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(super) fn forced_fold_block() -> Option<usize> {
    FOLD_BLOCK.with(|c| c.get())
}

#[cfg(not(test))]
pub(super) fn forced_fold_block() -> Option<usize> {
    None
}

/// Run `f` with the streamed fold's block size FIXED at `block` source ids. `usize::MAX`
/// disables the arm (no source list exceeds it); a small value forces many blocks.
#[cfg(test)]
pub(crate) fn with_fold_block<T>(block: usize, f: impl FnOnce() -> T) -> T {
    let prev = FOLD_BLOCK.with(|c| c.replace(Some(block)));
    let out = f();
    FOLD_BLOCK.with(|c| c.set(prev));
    out
}

// How many queries the streamed fold SERVED, so a differential test can prove it reached the
// arm rather than comparing the materialized path with itself.
#[cfg(test)]
thread_local! {
    pub(crate) static FOLD_SERVED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    // Of those, how many ran in FRONTIER mode (item 2642). The mode changes no answer — only the
    // per-block work — so only this counter can pin that a pure chain takes it.
    pub(crate) static FOLD_FRONTIER_SERVED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    // Blocks whose numeric argument was read straight off the store column (item 2647). The direct
    // read changes no answer, only the per-block work, so only this counter can pin its gate.
    pub(crate) static FOLD_DIRECT_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// How many blocks the `min` / `max` direct read folded (item 2706) — `FOLD_DIRECT_READS` is shared
    /// with `sum`, so a query holding both could not pin this arm with it.
    pub(crate) static FOLD_DIRECT_MINMAX: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    // Queries the streamed general DISTINCT (`distinct::try_streamed_distinct`, item 2652) served.
    pub(crate) static DISTINCT_STREAMED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    // Queries the streamed top-K (`order::try_streamed_top_k`, item 2656) served.
    pub(crate) static TOPK_STREAMED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
thread_local! {
    /// How many folds ran in item 2726's source-tagged frontier mode.
    pub(crate) static FOLD_TAGGED_SERVED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The streamed fold's FIRST block, in source ids. Inputs no larger than this decline: one
/// block is the materialized batch, so there is nothing to bound.
const FOLD_FIRST_BLOCK: usize = 1024;
/// The ROW count each later block aims at. A block is a count of SOURCES and each source can
/// fan out to F^k rows, so a fixed source count bounds nothing — at fanout 6 and three hops an
/// 8,192-source block is 1.8M rows and the peak still grew 55.75 MiB. Later blocks are sized
/// from the rows-per-source observed so far.
const FOLD_TARGET_ROWS: usize = 65_536;
const FOLD_MAX_BLOCK: usize = 65_536;

/// The streamed fold's group index, PERSISTENT across blocks and TYPED like `assign_groups`: a
/// single native key column groups on its raw representation (number bits, node/edge id, bool,
/// `Arc` string), anything else on the general byte key. `assign_groups` documents the typed arms
/// as equal to the byte key, so each is the one grouping contract.
///
/// The KIND is fixed by the first block. A typed kind only reads a column of its OWN
/// representation, so a later block whose key column materialized differently (a `Num` column in
/// one block, a mixed `Gen` in the next) returns `None` and the fold declines — two encodings in
/// one map would split a group. The byte kind accepts any column, since its key is defined for
/// every value.
pub(super) enum GroupIx {
    Unset,
    Num(FnvMap<u64, u32>),
    /// Two NUMBER key columns (item 2695): the pair of canonical bits, as `group_key_into` keys each
    /// number (`num_group_bits` after a tag) — the same groups the `Bytes` arm forms, without
    /// encoding and hashing a byte key per row. `RETURN a.k, z.k, count(*)` over three hops: 218 ms.
    Num2(FnvMap<(u64, u64), u32>),
    Id(FnvMap<u64, u32>, bool), // `true` = edge ids, `false` = node ids
    Bool(FnvMap<u64, u32>),
    Str(FnvMap<GStr, u32>),
    Bytes(FnvMap<Vec<u8>, u32>, Vec<u8>),
}

/// Assign one block's rows to groups through a persistent typed map, recording each row that
/// OPENS a group in `opened` — so groups number in first-seen order across blocks.
fn assign_persistent<K: std::hash::Hash + Eq>(
    map: &mut FnvMap<K, u32>,
    keys: impl Iterator<Item = K>,
    n_groups: &mut usize,
    group_of: &mut Vec<u32>,
    opened: &mut Vec<usize>,
) {
    for (i, k) in keys.enumerate() {
        let g = match map.get(&k) {
            Some(&g) => g,
            None => {
                let g = *n_groups as u32;
                map.insert(k, g);
                *n_groups += 1;
                opened.push(i);
                g
            }
        };
        group_of.push(g);
    }
}

impl GroupIx {
    /// `None` when this block's key column cannot be read by the kind the first block fixed.
    pub(super) fn assign(
        &mut self,
        key_cols: &[Col],
        n: usize,
        n_groups: &mut usize,
        group_of: &mut Vec<u32>,
        opened: &mut Vec<usize>,
    ) -> Option<()> {
        if let GroupIx::Unset = self {
            *self = match key_cols {
                [Col::Num(_)] => GroupIx::Num(FnvMap::default()),
                [Col::Num(_), Col::Num(_)] => GroupIx::Num2(FnvMap::default()),
                [Col::Nodes(_)] => GroupIx::Id(FnvMap::default(), false),
                [Col::Edges(_)] => GroupIx::Id(FnvMap::default(), true),
                [Col::Bool(_)] => GroupIx::Bool(FnvMap::default()),
                [Col::Str(_)] => GroupIx::Str(FnvMap::default()),
                _ => GroupIx::Bytes(FnvMap::default(), Vec::new()),
            };
        }
        match (self, key_cols) {
            (GroupIx::Num(m), [Col::Num(v)]) => assign_persistent(
                m,
                v.iter().map(|&x| value::num_group_bits(x)),
                n_groups,
                group_of,
                opened,
            ),
            (GroupIx::Num2(m), [Col::Num(a), Col::Num(b)]) => assign_persistent(
                m,
                a.iter()
                    .zip(b)
                    .map(|(&x, &y)| (value::num_group_bits(x), value::num_group_bits(y))),
                n_groups,
                group_of,
                opened,
            ),
            (GroupIx::Id(m, false), [Col::Nodes(v)]) | (GroupIx::Id(m, true), [Col::Edges(v)]) => {
                assign_persistent(
                    m,
                    v.iter().map(|&x| u64::from(x)),
                    n_groups,
                    group_of,
                    opened,
                )
            }
            (GroupIx::Bool(m), [Col::Bool(v)]) => assign_persistent(
                m,
                v.iter().map(|&b| u64::from(b)),
                n_groups,
                group_of,
                opened,
            ),
            (GroupIx::Str(m), [Col::Str(v)]) => {
                for (i, k) in v.iter().enumerate() {
                    let g = match m.get(k.as_ref()) {
                        Some(&g) => g,
                        None => {
                            let g = *n_groups as u32;
                            m.insert(k.clone(), g);
                            *n_groups += 1;
                            opened.push(i);
                            g
                        }
                    };
                    group_of.push(g);
                }
            }
            (GroupIx::Bytes(m, buf), cols) => {
                for i in 0..n {
                    buf.clear();
                    for kc in cols {
                        value::group_key_into(&kc.value_at(i), buf);
                    }
                    let g = match m.get(buf.as_slice()) {
                        Some(&g) => g,
                        None => {
                            let g = *n_groups as u32;
                            m.insert(buf.clone(), g);
                            *n_groups += 1;
                            opened.push(i);
                            g
                        }
                    };
                    group_of.push(g);
                }
            }
            _ => return None,
        }
        Some(())
    }
}

/// THE FOLD-PER-BLOCK ARM (items 2639, 2640): a `count`/`sum`/`avg` over a STREAMABLE chain,
/// keyless (2639) or GROUPED (2640), run one block of source ids at a time with running
/// per-group accumulators, so the chain's output is never materialized whole. Items 2425-2427
/// measured the multi-hop aggregate holding memory proportional to the PATH count to return a
/// handful of rows (`hop3sum` 32.75 MiB at 1.28M paths; a 97-group `GROUP BY` the same 32.75),
/// which in wasm is an OOM ceiling; `pull_top_output_streamed` streams only a `Project` and still
/// returns every row, so it bounded nothing (item 2427).
///
/// BYTE-IDENTICAL by construction, not within a tolerance: blocks run in source-id order and
/// each block's rows are the materialized batch's rows for those sources, in the same order
/// (the contract `pull_top_output_streamed` already relies on), so every accumulator sees the
/// same values in the same order. `count` adds exact integers; `sum`/`avg` run `SumAcc`, the
/// same left fold `fold_grouped` runs.
///
/// GROUPS use `assign_groups`' GENERAL byte key (`value::group_key_into` per key column) in a map
/// that persists across blocks. That byte key is the grouping contract the typed fast paths are
/// proven equal to, and assigning in row order across blocks gives the same first-seen group
/// order as one pass over the whole batch. Each group's KEY is gathered from the block row that
/// opened it, as a `Col` of the key's own type (a node key must stay a node, not its id), and the
/// per-block key batches are concatenated at the end.
///
/// ERRORS ARE NOT REPRODUCED HERE — on ANY error this returns `None` and the caller runs the
/// materialized path, which then raises exactly the error it always did. Streamed, the first
/// fault seen is the first in BLOCK order, which can differ from the materialized order when
/// two different rows fault (a filter in block 2 vs an argument in block 1); re-running is the
/// only way to keep the message identical, and it costs only queries that fail anyway.
///
/// Declines a single block: one block is the materialized batch, so there is nothing to save.
/// How many `Expand` hops a chain has (through label filters).
fn expand_count(plan: &Plan) -> usize {
    match plan {
        Plan::Expand { input, .. } => 1 + expand_count(input),
        Plan::Filter { input, .. } => expand_count(input),
        _ => 0,
    }
}

#[cfg(test)]
thread_local! {
    /// How many fold blocks evaluated an argument once per distinct node (item 2725).
    pub(crate) static FOLD_ARG_MEMO: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Item 2725: a fold ARGUMENT over a FRONTIER block — one `Nodes` column, each endpoint repeated by its path
/// multiplicity — evaluated once per DISTINCT node in first-seen order and gathered back to the rows. The
/// argument reads the endpoint alone (the frontier mode admits nothing else) and is a pure function of it, so
/// every row gets the value per-row evaluation gives it, in the same row order: the fold's accumulation is
/// bit-identical. The same SET of nodes is evaluated, so the same argument raises. Only for a large block (at
/// least 1,024 rows and a quarter of the node count), so the O(nodes) index never costs more than four times
/// the block. `coalesce(values('zz'), values('n')).sum()` evaluated its CASE on 720,000 rows over 20,000
/// nodes. Anything else is the plain per-row `eval`.
pub(super) fn eval_arg_per_node(
    arg: &Expr,
    store: &Store,
    b: &Batch,
    frontier: bool,
) -> Result<Col, String> {
    let n = store.node_count();
    let rows = b.rows();
    let ids = match (frontier, b.slots.as_slice()) {
        (true, [Col::Nodes(ids)]) if rows >= 1024 && rows.saturating_mul(4) >= n => ids,
        _ => return eval(arg, store, b),
    };
    // Each row's index into the distinct nodes; `u32::MAX` marks an unseen node.
    let mut slot_of = vec![u32::MAX; n];
    let mut uniq: Vec<u32> = Vec::new();
    let mut sentinel_at: Option<u32> = None;
    let mut gather: Vec<usize> = Vec::with_capacity(rows);
    for &id in ids {
        let at = match slot_of.get_mut(id as usize) {
            Some(cell) => {
                if *cell == u32::MAX {
                    *cell = uniq.len() as u32;
                    uniq.push(id);
                }
                *cell
            }
            // The optional-unmatched sentinel is evaluated once too, as its own distinct "node".
            None => *sentinel_at.get_or_insert_with(|| {
                uniq.push(u32::MAX);
                (uniq.len() - 1) as u32
            }),
        };
        gather.push(at as usize);
    }
    let col = eval(arg, store, &Batch::single(Col::Nodes(uniq)))?;
    #[cfg(test)]
    FOLD_ARG_MEMO.with(|c| c.set(c.get() + 1));
    Ok(col.gather(&gather))
}

/// A frontier-mode argument the fold can read straight off the store: `Prop { slot: 0 }` (the
/// retargeted frontier) on a plain key backed by a `Column::Num`. A dotted key reads a nested
/// value through the evaluator, so it declines.
fn direct_num_column<'a>(arg: Option<&Expr>, store: &'a Store) -> Option<(&'a [f64], &'a [bool])> {
    let Some(Expr::Prop { slot: 0, key }) = arg else {
        return None;
    };
    if key.contains('.') {
        return None;
    }
    match store.column(key)? {
        Column::Num { data, present, .. } => Some((data, present)),
        _ => None,
    }
}

/// A plain `collect` streams only while its filter keeps fewer than 1 in this many materialized rows
/// (item 2873). Above it, the materialized path's exact-size list wins.
const COLLECT_MAX_KEEP_DENOM: usize = 8;

pub(super) fn try_streamed_fold(
    input: &Plan,
    keys: &[(String, Expr)],
    aggs: &[Agg],
    store: &Store,
) -> Option<Batch> {
    if aggs.is_empty() {
        return None;
    }
    // DISTINCT aggregates and `collect`/`collect_list` fold through the generic per-row path below
    // (item 2653): `collect(DISTINCT z.k)` over three hops needed 1.49 GB at fanout 8 to return a
    // 97-element list, because a DISTINCT made this arm decline.
    //
    // A NON-distinct `collect` is NOT admitted: its list IS the answer, so streaming cannot bound
    // it, and pushing one value at a time into a growing list over-allocates where the materialized
    // path moves a column into an exact-size list — measured 427 -> 620 MiB at fanout 6 (972 ->
    // 1260 at 8) when it was admitted.
    let foldable = aggs.iter().all(|a| match a.func {
        AggFn::Count => !(a.distinct && a.arg.is_none()),
        AggFn::Sum | AggFn::Avg => a.arg.is_some(),
        // A plain `collect` is admitted here and then held to a FILTERED body below (item 2873).
        AggFn::Collect | AggFn::CollectList => a.arg.is_some(),
        // Item 2663: the moments `stddev` folds, in the same order `aggregate`'s one-pass loop
        // adds them, so the result is bit-identical. Not DISTINCT (that would need the generic
        // per-row path's sink, not worth it unmeasured).
        AggFn::StddevPop | AggFn::StddevSamp => a.arg.is_some() && !a.distinct,
        // Item 2667: min/max keep `fold_grouped`'s running best per group under `cmp_total`, fed
        // in the same order, so ties resolve to the same first-seen value.
        AggFn::Min | AggFn::Max => a.arg.is_some() && !a.distinct,
        // Item 2670: a percentile needs each group's SORTED multiset, which a count per value
        // reproduces exactly — except a `-0.0` / `0.0` mix, whose order is the arrival order
        // (`percentile_of` sorts stably); a group that sees both zero signs declines.
        AggFn::PercentileCont | AggFn::PercentileDisc => a.arg.is_some() && !a.distinct,
        // No wildcard: every `AggFn` is classified above, so a new one fails to compile here
        // until it is (a silent `_ => false` would quietly materialize it).
    });
    if !foldable {
        return None;
    }
    let forced = forced_fold_block().map(|b| b.max(1));
    let first = forced.unwrap_or(FOLD_FIRST_BLOCK);

    // FRONTIER MODE (item 2642): a PURE Scan/Expand chain whose keys and arguments read only the
    // last slot needs only that slot — `try_frontier_aggregate`'s gate exactly. Each block is then
    // the seeded FRONTIER (`frontier_ids_from`), one column, instead of `pull_body`'s every slot
    // per row: that route measured 1.05-1.17x faster than the full-row fold for exactly this
    // reason, and this keeps its narrow work while bounding its peak (97.63 MiB at fanout 6 for
    // ONE `sum`). Otherwise the chain streams through `pull_body`.
    // `frontier_walk_width` (item 2679): the frontier walk below re-applies an endpoint predicate, so
    // a filtered chain (`WHERE z.k > 50 RETURN sum(z.k)`) can take frontier mode too.
    let frontier_slot = super::frontier_walk_width(input)
        .map(|w| w - 1)
        .filter(|&last| {
            frontier_walkable(input)
                && keys.iter().all(|(_, e)| refs_only_slot(e, last))
                && aggs
                    .iter()
                    .all(|a| a.arg.as_ref().is_none_or(|e| refs_only_slot(e, last)))
        });
    // SOURCE-TAGGED frontier mode (item 2726): keys and arguments read only the chain's FIRST slot (the
    // source) and its LAST (the endpoint) — `RETURN a.k, avg(z.n)` — so a block needs just those two
    // columns. Each source's frontier is walked on its own (`frontier_ids_from` of one source is that
    // source's contiguous run of the block's frontier, item 2642), and the block is `[source repeated per
    // row, endpoint]`: the same rows in the same order the full-row stream gives, so every accumulation is
    // bit-identical. The full-row stream materialized every slot of 4.3M rows: 87.5 ms at fanout 6.
    let tagged_last: Option<usize> = match frontier_slot {
        Some(_) => None,
        None => super::frontier_walk_width(input)
            .map(|w| w - 1)
            .filter(|&last| {
                let within = |e: &Expr| refs_only_slot(&remap_slot(e, last, 0), 0);
                last >= 1
                    && frontier_walkable(input)
                    && keys.iter().all(|(_, e)| within(e))
                    && aggs.iter().all(|a| a.arg.as_ref().is_none_or(within))
            }),
    };
    let (body, ids) = match frontier_slot.or(tagged_last) {
        Some(_) => (None, frontier_ids(chain_leaf(input), store)?),
        None => {
            let (b, ids) = streaming_chain(input, store)?;
            (Some(b), ids)
        }
    };
    // A NON-distinct `collect` streams ONLY over a body that splits at a filter (item 2873). Unfiltered,
    // its list IS the answer and streaming loses (item 2653's 427 -> 620 MiB, above). Behind a filter
    // the materialized path holds the whole UNFILTERED frontier to keep the survivors:
    // `out()x3.cyclicPath().values('k').fold()` grew 330.38 / 803.69 MiB at fanout 6 / 8.
    let plain_collect = aggs
        .iter()
        .any(|a| matches!(a.func, AggFn::Collect | AggFn::CollectList) && !a.distinct);
    if plain_collect
        && body
            .as_ref()
            .is_none_or(|b| super::split_at_filter(b).is_none())
    {
        return None;
    }
    if ids.len() <= first {
        return None;
    }
    // The expressions as the per-block batch sees them: retargeted onto slot 0 in frontier mode.
    let (keys_r, aggs_r): (Vec<(String, Expr)>, Vec<Agg>) = match frontier_slot {
        Some(last) => (
            keys.iter()
                .map(|(n, e)| (n.clone(), remap_slot(e, last, 0)))
                .collect(),
            aggs.iter()
                .map(|a| Agg {
                    arg: a.arg.as_ref().map(|e| remap_slot(e, last, 0)),
                    ..a.clone()
                })
                .collect(),
        ),
        None => match tagged_last {
            Some(last) => (
                keys.iter()
                    .map(|(n, e)| (n.clone(), remap_slot(e, last, 1)))
                    .collect(),
                aggs.iter()
                    .map(|a| Agg {
                        arg: a.arg.as_ref().map(|e| remap_slot(e, last, 1)),
                        ..a.clone()
                    })
                    .collect(),
            ),
            None => (keys.to_vec(), aggs.to_vec()),
        },
    };
    let (keys, aggs) = (&keys_r[..], &aggs_r[..]);
    // A ONE-column frontier block: the direct column reads and item 2725's per-node memo assume it.
    let single = frontier_slot.is_some();
    // Item 2726: in the tagged mode, keys that read only the source (slot 0) are grouped per run.
    let source_keys = tagged_last.is_some() && keys.iter().all(|(_, e)| refs_only_slot(e, 0));

    enum Acc {
        Rows(Vec<f64>),
        NonNull(Vec<f64>),
        Sum(Vec<SumAcc>),
        List(Vec<Vec<Value>>),
        // `stddev_pop` / `stddev_samp`: per group `(sum, sum of squares, count)` — exactly the
        // three running values `aggregate`'s StddevPop/StddevSamp arm keeps (item 2663).
        Moments(Vec<(f64, f64, u64)>),
        // `min` / `max`: per group the best value so far, and (Gremlin's `numeric_only`) the group's comparable class
        // (`scalar::comparable_class`; owner ruling 2026-12-13, Q2) — `fold_grouped`'s `best` and `is_num_group`.
        Best(Vec<Option<Value>>, Vec<Option<u8>>),
        // `percentile_cont` / `percentile_disc`: per group, the count of each finite value (by
        // its bits), and which zero signs it has seen (bit 0: `0.0`, bit 1: `-0.0`) (item 2670).
        Pct(Vec<PctGroup>, Vec<u8>),
    }
    impl Acc {
        fn grow(&mut self, n_groups: usize) {
            match self {
                Acc::Rows(v) | Acc::NonNull(v) => v.resize(n_groups, 0.0),
                Acc::Sum(v) => v.resize(n_groups, SumAcc::default()),
                Acc::List(v) => v.resize_with(n_groups, Vec::new),
                Acc::Moments(v) => v.resize(n_groups, (0.0, 0.0, 0)),
                Acc::Best(b, k) => {
                    b.resize(n_groups, None);
                    k.resize(n_groups, None);
                }
                Acc::Pct(m, z) => {
                    m.resize_with(n_groups, || PctGroup::Counts(FnvMap::default(), 0));
                    z.resize(n_groups, 0);
                }
            }
        }
    }
    let mut accs: Vec<Acc> = aggs
        .iter()
        .map(|a| match (a.func, &a.arg) {
            (AggFn::Count, None) => Acc::Rows(Vec::new()),
            (AggFn::Count, Some(_)) => Acc::NonNull(Vec::new()),
            (AggFn::Collect | AggFn::CollectList, _) => Acc::List(Vec::new()),
            (AggFn::StddevPop | AggFn::StddevSamp, _) => Acc::Moments(Vec::new()),
            (AggFn::Min | AggFn::Max, _) => Acc::Best(Vec::new(), Vec::new()),
            (AggFn::PercentileCont | AggFn::PercentileDisc, _) => Acc::Pct(Vec::new(), Vec::new()),
            _ => Acc::Sum(Vec::new()),
        })
        .collect();
    // Per DISTINCT aggregate, per group: the `group_key_into` keys already fed — `fold_grouped`'s
    // DISTINCT pre-filter (a repeat routed to a sink group), kept ACROSS blocks.
    let mut seen: Vec<Option<Vec<FnvSet<Vec<u8>>>>> =
        aggs.iter().map(|a| a.distinct.then(Vec::new)).collect();
    let mut kbuf: Vec<u8> = Vec::new();

    // Keyless: ONE group, open before any row arrives — so a fold over nothing still emits its
    // single row (SQL: `count(*)` over nothing is 0), exactly as `aggregate` does.
    let mut n_groups = usize::from(keys.is_empty());
    for acc in &mut accs {
        acc.grow(n_groups);
    }
    for sets in seen.iter_mut().flatten() {
        sets.resize_with(n_groups, FnvSet::default);
    }
    let mut group_ix = GroupIx::Unset;
    let mut key_parts: Vec<Batch> = Vec::new();
    let mut group_of: Vec<u32> = Vec::new();
    let mut opened: Vec<usize> = Vec::new();

    let sized = body.as_ref().map(super::SizedBody::new);
    let (mut start, mut block, mut rows_seen) = (0usize, first, 0usize);
    while start < ids.len() {
        let end = start.saturating_add(block).min(ids.len());
        // `made` counts what the block MATERIALIZED, before a top filter (item 2658): sizing from
        // the survivors let a selective filter grow every block to the cap.
        let (b, made) = match &sized {
            Some(sized) => sized
                .run(store, &Batch::single(Col::Nodes(ids[start..end].to_vec())))
                .ok()?,
            None if tagged_last.is_some() => {
                let (end_ids, src) = super::frontier_tagged_from(input, store, &ids[start..end])?;
                let made = end_ids.len();
                (Batch::of(vec![Col::Nodes(src), Col::Nodes(end_ids)]), made)
            }
            None => {
                let f = frontier_ids_from(input, store, &ids[start..end])?;
                let made = f.len();
                (Batch::single(Col::Nodes(f)), made)
            }
        };
        let n = b.rows();
        // A plain `collect` keeps streaming only when the PROBE block shows the filter is SELECTIVE
        // (item 2873). If it keeps most of what it materialized, the list is about the size of the
        // unfiltered stream, and growing it block by block costs MORE than the materialized path's
        // exact-size list: admitted unconditionally, `simplePath()` (which keeps ~all rows) went
        // 495.13 -> 638.88 MiB at fanout 6 and 803.69 -> 1262.44 at 8. Declining here costs only the
        // probe block, which the materialized path redoes.
        if plain_collect && start == 0 && n.saturating_mul(COLLECT_MAX_KEEP_DENOM) > made {
            return None;
        }
        rows_seen += made;
        start = end;
        // Size the next block from the fan-out observed so far: ~FOLD_TARGET_ROWS rows, at
        // least one source (the loop must advance), at most FOLD_MAX_BLOCK.
        block = forced.unwrap_or_else(|| {
            (FOLD_TARGET_ROWS.saturating_mul(start) / rows_seen.max(1)).clamp(1, FOLD_MAX_BLOCK)
        });

        group_of.clear();
        // An EMPTY block opens no group and must not fix or contest the map's KIND: an empty
        // expand materializes its columns in whatever representation `empty()` picks, which need
        // not match a populated block's (item 2640 measured 10 needless declines from exactly
        // this before the guard).
        if !keys.is_empty() && n > 0 && source_keys {
            // Item 2726: every key reads only the SOURCE, which is constant along a source's run of rows —
            // evaluate and group once per run, then repeat the run's group across its rows. The runs are in
            // row order, so groups open in the same first-seen order the per-row assignment gives.
            let Col::Nodes(src) = b.slot(0) else {
                return None;
            };
            let mut run_src: Vec<u32> = Vec::new();
            let mut run_len: Vec<usize> = Vec::new();
            for &v in src {
                if run_src.last() == Some(&v) {
                    *run_len.last_mut()? += 1;
                } else {
                    run_src.push(v);
                    run_len.push(1);
                }
            }
            let runs = Batch::single(Col::Nodes(run_src));
            let key_cols: Vec<Col> = eval_all(keys.iter().map(|(_, e)| e), store, &runs).ok()?;
            opened.clear();
            let mut run_group: Vec<u32> = Vec::new();
            group_ix.assign(
                &key_cols,
                run_len.len(),
                &mut n_groups,
                &mut run_group,
                &mut opened,
            )?;
            for (&g, &len) in run_group.iter().zip(&run_len) {
                group_of.extend(std::iter::repeat_n(g, len));
            }
            if !opened.is_empty() {
                key_parts.push(Batch::of(
                    key_cols.iter().map(|c| c.gather(&opened)).collect(),
                ));
                for acc in &mut accs {
                    acc.grow(n_groups);
                }
                for sets in seen.iter_mut().flatten() {
                    sets.resize_with(n_groups, FnvSet::default);
                }
            }
        } else if !keys.is_empty() && n > 0 {
            let key_cols: Vec<Col> = eval_all(keys.iter().map(|(_, e)| e), store, &b).ok()?;
            opened.clear();
            group_ix.assign(&key_cols, n, &mut n_groups, &mut group_of, &mut opened)?;
            if !opened.is_empty() {
                key_parts.push(Batch::of(
                    key_cols.iter().map(|c| c.gather(&opened)).collect(),
                ));
                for acc in &mut accs {
                    acc.grow(n_groups);
                }
                for sets in seen.iter_mut().flatten() {
                    sets.resize_with(n_groups, FnvSet::default);
                }
            }
        }
        // The direct column read pays only past ONE hop (item 2647, measured, unexplained): at 2-3
        // hops it is 1.15-1.37x faster than evaluating a `Col::Num` per block, but on a ONE-hop
        // frontier it is a consistent 5-8% SLOWER per row (F=1..16), so a one-hop chain keeps the
        // gather-then-sum path.
        let multi_hop = expand_count(input) >= 2;
        // KEYLESS rows all fold into group 0 through the direct loops below (item 2639's, kept
        // because routing them through `group_of` cost the keyless fold ~8% — measured at 2640).
        let keyless = keys.is_empty();

        for ((agg, acc), seen) in aggs.iter().zip(accs.iter_mut()).zip(seen.iter_mut()) {
            // The GENERIC per-row path (item 2653): a DISTINCT aggregate, or a `collect`. Row by
            // row in block order — `fold_grouped`'s order — a DISTINCT repeat (same group, same
            // `group_key_into` key) is skipped exactly as its sink would skip it, and every fed row
            // goes through the same fold step `fold_grouped` runs for that function.
            if agg.distinct || matches!(acc, Acc::List(_)) {
                let col = eval_arg_per_node(agg.arg.as_ref()?, store, &b, single).ok()?;
                if matches!(agg.func, AggFn::Sum | AggFn::Avg) {
                    let elem_or_list = match &col {
                        Col::Nodes(v) => !v.is_empty(),
                        Col::Edges(v) => !v.is_empty(),
                        Col::Gen(vs) => vs
                            .iter()
                            .any(|v| matches!(v, Value::Node(_) | Value::Edge(_) | Value::List(_))),
                        _ => false,
                    };
                    if elem_or_list {
                        return None;
                    }
                }
                for i in 0..n {
                    let g = group_of.get(i).map_or(0, |&g| g as usize); // keyless: group_of is empty -> group 0
                    if let Some(sets) = seen.as_mut() {
                        // count(DISTINCT x) never counts a NULL, and its own arm never records one.
                        if agg.func == AggFn::Count && col.is_null_at(i) {
                            continue;
                        }
                        kbuf.clear();
                        value::group_key_into(&col.value_at(i), &mut kbuf);
                        if sets[g].contains(kbuf.as_slice()) {
                            continue;
                        }
                        sets[g].insert(kbuf.clone());
                    }
                    match acc {
                        Acc::Rows(t) => t[g] += 1.0,
                        Acc::NonNull(t) => {
                            if !col.is_null_at(i) {
                                t[g] += 1.0;
                            }
                        }
                        Acc::Sum(sacc) => sacc[g].feed(col.value_at(i), agg).ok()?,
                        Acc::List(lists) => {
                            // A folded VERTEX/EDGE renders as its element map, as in `fold_grouped`;
                            // `collect_list` drops NULLs (after the dedup), `collect` keeps them.
                            let v = render_cell(&col, i, store);
                            if agg.func == AggFn::CollectList && v.is_null() {
                                continue;
                            }
                            lists[g].push(v);
                        }
                        // A DISTINCT stddev / min / max is not admitted (see `foldable`).
                        Acc::Moments(_) | Acc::Best(..) | Acc::Pct(..) => return None,
                    }
                }
                continue;
            }
            match acc {
                // The same `+= 1.0` per row `fold_grouped` keeps: exact integers in f64.
                // Keyless: the block's row count, which equals `fold_grouped`'s `+= 1.0` per row
                // since every partial is an integer below 2^53 and so exact in f64.
                Acc::Rows(t) if keyless => t[0] += n as f64,
                Acc::Rows(t) => {
                    for &g in &group_of {
                        t[g as usize] += 1.0;
                    }
                }
                Acc::NonNull(t) => {
                    let col = eval_arg_per_node(agg.arg.as_ref()?, store, &b, single).ok()?;
                    if keyless {
                        for i in 0..n {
                            if !col.is_null_at(i) {
                                t[0] += 1.0;
                            }
                        }
                    } else {
                        for (i, &g) in group_of.iter().enumerate() {
                            if !col.is_null_at(i) {
                                t[g as usize] += 1.0;
                            }
                        }
                    }
                }
                // FRONTIER mode, keyless, a plain numeric property: read the store column at the
                // block's frontier directly instead of evaluating a `Col::Num` per block (item
                // 2647). `try_fused_hop_mask_agg` does the same and was 1.5x the fold on a one-hop.
                Acc::Sum(s)
                    if keyless
                        && multi_hop
                        && single
                        && direct_num_column(agg.arg.as_ref(), store).is_some() =>
                {
                    let (data, present) = direct_num_column(agg.arg.as_ref(), store)?;
                    let Col::Nodes(ids) = b.slot(0) else {
                        return None;
                    };
                    s[0].feed_column(ids, data, present).ok()?;
                    #[cfg(test)]
                    FOLD_DIRECT_READS.with(|c| c.set(c.get() + 1));
                }
                Acc::Sum(s) => {
                    // `nullif(x, <number>)` over a NUMBER column (item 2684): a row equal to the
                    // literal is NULL, which a sum skips, and any other row is the RAW `x` — so
                    // feed `x`'s column without the equal rows. `eval_nullif` built a boxed `Gen`
                    // of every row (and a broadcast column of the literal) for the fold to unbox
                    // again: `sum(nullif(z.k, 3))` 65 ms at fanout 6 against `sum(z.k)`'s 20.
                    // `x` is evaluated exactly as before, so a faulting `x` declines the same way;
                    // a literal cannot fault; `==` is `eval_nullif`'s own numeric comparison
                    // (NaN equals nothing, `-0.0 == 0.0`), and the kept values are raw.
                    if let Some(Expr::Call { name, args }) = agg.arg.as_ref() {
                        if let (true, [x, Expr::Lit(Value::Num(c))]) =
                            (name == "nullif", args.as_slice())
                        {
                            if let Col::Num(xs) = eval(x, store, &b).ok()? {
                                let c = *c;
                                if keyless {
                                    let kept: Vec<f64> =
                                        xs.iter().copied().filter(|&v| v != c).collect();
                                    s[0].feed_nums(&kept).ok()?;
                                } else {
                                    for (&v, &g) in xs.iter().zip(&group_of) {
                                        if v != c {
                                            s[g as usize]
                                                .feed_nums(std::slice::from_ref(&v))
                                                .ok()?;
                                        }
                                    }
                                }
                                continue;
                            }
                        }
                    }
                    let col = eval_arg_per_node(agg.arg.as_ref()?, store, &b, single).ok()?;
                    // `aggregate` faults a numeric reducer over a graph-ELEMENT or LIST column
                    // before folding; decline rather than re-derive which message it picks.
                    let elem_or_list = match &col {
                        Col::Nodes(v) => !v.is_empty(),
                        Col::Edges(v) => !v.is_empty(),
                        Col::Gen(vs) => vs
                            .iter()
                            .any(|v| matches!(v, Value::Node(_) | Value::Edge(_) | Value::List(_))),
                        _ => false,
                    };
                    if elem_or_list {
                        return None;
                    }
                    match (&col, keyless) {
                        // A NUMBER column, unboxed (item 2645): the per-row `Value` was 3x the
                        // fused mask route on a one-hop `sum` (0.77 ms against 0.26).
                        (Col::Num(xs), true) => s[0].feed_nums(xs).ok()?,
                        (Col::Num(xs), false) => {
                            for (&x, &g) in xs.iter().zip(&group_of) {
                                s[g as usize].feed_nums(std::slice::from_ref(&x)).ok()?;
                            }
                        }
                        (_, true) => {
                            let acc = &mut s[0];
                            for i in 0..n {
                                acc.feed(col.value_at(i), agg).ok()?;
                            }
                        }
                        (_, false) => {
                            for (i, &g) in group_of.iter().enumerate() {
                                s[g as usize].feed(col.value_at(i), agg).ok()?;
                            }
                        }
                    }
                }
                // Every `collect` took the generic path above.
                Acc::List(_) => return None,
                // The same one-pass loop as `aggregate`'s StddevPop/StddevSamp arm, row by row in
                // block order: NULL skipped, a number added to sum and sum of squares. Anything
                // else is the data exception that arm raises — decline, so it raises it.
                // The direct read `Acc::Sum` takes in frontier mode (item 2647), for `stddev_pop` /
                // `stddev_samp` (item 2693): the same left fold in the same frontier order, an absent
                // cell skipped where the evaluated column reads NULL — so the same bits, without a
                // `Col::Num` per block. `stddev_pop(z.k)` over three hops: 41 ms against `sum`'s 20.
                Acc::Moments(m)
                    if keyless
                        && multi_hop
                        && single
                        && direct_num_column(agg.arg.as_ref(), store).is_some() =>
                {
                    let (data, present) = direct_num_column(agg.arg.as_ref(), store)?;
                    let Col::Nodes(ids) = b.slot(0) else {
                        return None;
                    };
                    let e = &mut m[0];
                    for &id in ids {
                        let i = id as usize;
                        if present[i] {
                            let x = data[i];
                            e.0 += x;
                            e.1 += x * x;
                            e.2 += 1;
                        }
                    }
                    #[cfg(test)]
                    FOLD_DIRECT_READS.with(|c| c.set(c.get() + 1));
                }
                Acc::Moments(m) => {
                    let col = eval_arg_per_node(agg.arg.as_ref()?, store, &b, single).ok()?;
                    for i in 0..n {
                        let g = group_of.get(i).map_or(0, |&g| g as usize);
                        match col.value_at(i) {
                            Value::Null => {}
                            Value::Num(x) => {
                                let e = &mut m[g];
                                e.0 += x;
                                e.1 += x * x;
                                e.2 += 1;
                            }
                            _ => return None,
                        }
                    }
                }
                // `fold_grouped`'s Percentile loop: a NULL and a non-finite number are skipped, any
                // other non-number is its data exception (decline so the general path raises it),
                // and an ELEMENT column is the fault `aggregate` raises before folding.
                // The frontier direct read (items 2647, 2693) for a percentile (item 2694): a PRESENT
                // cell is a number, folded by the general loop's own rules — non-finite skipped, a
                // +0.0 / -0.0 pair declines — and an absent cell is skipped as its NULL was.
                Acc::Pct(counts, zeros)
                    if keyless
                        && multi_hop
                        && single
                        && direct_num_column(agg.arg.as_ref(), store).is_some() =>
                {
                    let (data, present) = direct_num_column(agg.arg.as_ref(), store)?;
                    let Col::Nodes(ids) = b.slot(0) else {
                        return None;
                    };
                    // A frontier repeats its nodes, and every push hashes the value: tally the block's
                    // ids in a dense array first and push each DISTINCT node's value once with its
                    // multiplicity — when the graph is not much larger than the block, or the array's
                    // clearing would cost more than it saves.
                    let mut fold_one = |x: f64, c: u64| -> Option<()> {
                        if !x.is_finite() {
                            return Some(());
                        }
                        if x == 0.0 {
                            zeros[0] |= if x.is_sign_negative() { 2 } else { 1 };
                            if zeros[0] == 3 {
                                return None;
                            }
                        }
                        counts[0].push_n(x, c);
                        Some(())
                    };
                    if store.node_count() <= ids.len().saturating_mul(4) {
                        let mut tally = vec![0u32; store.node_count()];
                        let mut touched: Vec<u32> = Vec::new();
                        for &id in ids {
                            let t = &mut tally[id as usize];
                            if *t == 0 {
                                touched.push(id);
                            }
                            *t += 1;
                        }
                        for &id in &touched {
                            let i = id as usize;
                            if present[i] {
                                fold_one(data[i], u64::from(tally[i]))?;
                            }
                        }
                    } else {
                        for &id in ids {
                            let i = id as usize;
                            if present[i] {
                                fold_one(data[i], 1)?;
                            }
                        }
                    }
                    #[cfg(test)]
                    FOLD_DIRECT_READS.with(|c| c.set(c.get() + 1));
                }
                Acc::Pct(counts, zeros) => {
                    let col = eval_arg_per_node(agg.arg.as_ref()?, store, &b, single).ok()?;
                    if matches!(&col, Col::Nodes(v) | Col::Edges(v) if !v.is_empty()) {
                        return None;
                    }
                    for i in 0..n {
                        let g = group_of.get(i).map_or(0, |&g| g as usize);
                        match col.value_at(i) {
                            Value::Null => {}
                            Value::Num(x) if x.is_finite() => {
                                if x == 0.0 {
                                    zeros[g] |= if x.is_sign_negative() { 2 } else { 1 };
                                    if zeros[g] == 3 {
                                        return None;
                                    }
                                }
                                counts[g].push(x);
                            }
                            Value::Num(_) => {}
                            _ => return None,
                        }
                    }
                }
                // `fold_grouped`'s Min/Max loop, row by row in block order. A graph ELEMENT
                // column is the fault `aggregate` raises before folding, and a Gremlin
                // (`numeric_only`) group mixing a number with a non-number is its cross-type
                // fault: decline both, so the general path raises them.
                // The frontier direct read (items 2647, 2693, 2694) for `min` / `max` (item 2706): a
                // PRESENT cell is a number, folded by the typed branch's own rule below (a strict
                // improvement replaces; numeric-only bookkeeping); an absent cell is skipped as the
                // evaluated column's NULL was. `avg, min, max, count` over three hops: 51 ms at fanout 6.
                Acc::Best(best, is_num_group)
                    if keyless
                        && multi_hop
                        && single
                        && direct_num_column(agg.arg.as_ref(), store).is_some() =>
                {
                    let (data, present) = direct_num_column(agg.arg.as_ref(), store)?;
                    let Col::Nodes(ids) = b.slot(0) else {
                        return None;
                    };
                    let want_min = agg.func == AggFn::Min;
                    for &id in ids {
                        let i = id as usize;
                        if !present[i] {
                            continue;
                        }
                        let x = data[i];
                        if agg.numeric_only {
                            match is_num_group[0] {
                                None => is_num_group[0] = Some(0),
                                Some(0) => {}
                                Some(_) => return None,
                            }
                        }
                        match &mut best[0] {
                            None => best[0] = Some(Value::Num(x)),
                            Some(Value::Num(cur)) => {
                                let ord = value::cmp_num_total(x, *cur);
                                if (want_min && ord.is_lt()) || (!want_min && ord.is_gt()) {
                                    *cur = x;
                                }
                            }
                            Some(cur) => {
                                let ord = value::cmp_total(&Value::Num(x), cur);
                                if (want_min && ord.is_lt()) || (!want_min && ord.is_gt()) {
                                    best[0] = Some(Value::Num(x));
                                }
                            }
                        }
                    }
                    #[cfg(test)]
                    FOLD_DIRECT_MINMAX.with(|c| c.set(c.get() + 1));
                }
                Acc::Best(best, is_num_group) => {
                    let col = eval_arg_per_node(agg.arg.as_ref()?, store, &b, single).ok()?;
                    if matches!(&col, Col::Nodes(v) | Col::Edges(v) if !v.is_empty()) {
                        return None;
                    }
                    let want_min = agg.func == AggFn::Min;
                    // A NUMBER column, unboxed — the same order (`cmp_total` of two numbers IS
                    // `cmp_num_total`), the same first-seen tie rule (only a strict improvement
                    // replaces), without a `Value` per row. Measured: the boxed loop alone made a
                    // grouped min 1.20x the materialized one.
                    if let Col::Num(xs) = &col {
                        for (i, &x) in xs.iter().enumerate() {
                            let g = group_of.get(i).map_or(0, |&g| g as usize);
                            if agg.numeric_only {
                                match is_num_group[g] {
                                    None => is_num_group[g] = Some(0),
                                    Some(0) => {}
                                    Some(_) => return None,
                                }
                            }
                            match &mut best[g] {
                                None => best[g] = Some(Value::Num(x)),
                                Some(Value::Num(cur)) => {
                                    let ord = value::cmp_num_total(x, *cur);
                                    if (want_min && ord.is_lt()) || (!want_min && ord.is_gt()) {
                                        *cur = x;
                                    }
                                }
                                Some(cur) => {
                                    let ord = value::cmp_total(&Value::Num(x), cur);
                                    if (want_min && ord.is_lt()) || (!want_min && ord.is_gt()) {
                                        best[g] = Some(Value::Num(x));
                                    }
                                }
                            }
                        }
                        continue;
                    }
                    for i in 0..n {
                        let g = group_of.get(i).map_or(0, |&g| g as usize);
                        let v = col.value_at(i);
                        if v.is_null() {
                            continue;
                        }
                        if matches!(v, Value::Node(_) | Value::Edge(_)) {
                            return None;
                        }
                        if agg.numeric_only {
                            let class = super::scalar::comparable_class(&v);
                            match is_num_group[g] {
                                None => is_num_group[g] = Some(class),
                                Some(prev) if prev != class => return None,
                                _ => {}
                            }
                        }
                        match &best[g] {
                            None => best[g] = Some(v),
                            Some(cur) => {
                                let ord = value::cmp_total(&v, cur);
                                if (want_min && ord.is_lt()) || (!want_min && ord.is_gt()) {
                                    best[g] = Some(v);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut slots: Vec<Col> = if keys.is_empty() {
        Vec::new()
    } else if key_parts.is_empty() {
        // Grouped over nothing: no groups, so no rows — one empty column per key.
        keys.iter().map(|_| Col::Gen(Vec::new())).collect()
    } else {
        concat_batches(&key_parts, store).slots
    };
    for (agg, acc) in aggs.iter().zip(accs) {
        slots.push(Col::Gen(match acc {
            Acc::Rows(t) | Acc::NonNull(t) => t.into_iter().map(Value::Num).collect(),
            Acc::Sum(s) => s.iter().map(|a| a.finish(agg)).collect(),
            Acc::List(lists) => lists.into_iter().map(Value::List).collect(),
            Acc::Best(best, _) => best.into_iter().map(|o| o.unwrap_or(Value::Null)).collect(),
            Acc::Pct(counts, _) => {
                let cont = agg.func == AggFn::PercentileCont;
                let frac = agg.frac.unwrap_or(0.0);
                counts
                    .into_iter()
                    .map(|grp| match grp {
                        PctGroup::Counts(m, _) => percentile_of_counts(m, frac, cont),
                        PctGroup::Values(v) => percentile_of(v, frac, cont),
                    })
                    .collect()
            }
            Acc::Moments(m) => {
                let sample = agg.func == AggFn::StddevSamp;
                m.into_iter()
                    .map(|(sum, sum_sq, cnt)| stddev_of(cnt, sum, sum_sq, sample))
                    .collect()
            }
        }));
    }
    #[cfg(test)]
    {
        FOLD_SERVED.with(|c| c.set(c.get() + 1));
        if tagged_last.is_some() {
            FOLD_TAGGED_SERVED.with(|c| c.set(c.get() + 1));
        }
        if body.is_none() {
            FOLD_FRONTIER_SERVED.with(|c| c.set(c.get() + 1));
        }
    }
    Some(Batch::of(slots))
}

pub(super) fn fold_grouped(
    agg: &Agg,
    arg_col: Option<&Col>,
    group_of: &[u32],
    n_groups: usize,
    store: &Store,
) -> Result<Vec<Value>, String> {
    // `count(*)` — no argument — is each group's row count: a pure tally.
    if agg.func == AggFn::Count && agg.arg.is_none() {
        let mut tally = vec![0f64; n_groups];
        for &g in group_of {
            tally[g as usize] += 1.0;
        }
        return Ok(tally.into_iter().map(Value::Num).collect());
    }
    let Some(col) = arg_col else {
        return Ok(vec![Value::Null; n_groups]); // sum/min/max/avg with no argument
    };

    // A DISTINCT aggregate (other than the `Count` arm below, which counts distinct
    // itself) drops duplicate values per group BEFORE folding: a row whose value has
    // already appeared in its group is routed to a throwaway SINK group so every fold
    // arm below simply ignores it — no per-arm change. The sink group's result is
    // truncated off at the end. Fixes `collect_list(DISTINCT …)`, `min(DISTINCT …)`,
    // etc. previously folding over duplicates.
    let orig_groups = n_groups;
    let sink_remap: Option<Vec<u32>> = if agg.distinct && agg.func != AggFn::Count {
        let mut seen: Vec<FnvSet<Vec<u8>>> = (0..n_groups).map(|_| FnvSet::default()).collect();
        let sink = n_groups as u32;
        let mut remapped = Vec::with_capacity(group_of.len());
        for (i, &g) in group_of.iter().enumerate() {
            let mut buf = Vec::new();
            value::group_key_into(&col.value_at(i), &mut buf);
            remapped.push(if seen[g as usize].insert(buf) {
                g
            } else {
                sink
            });
        }
        Some(remapped)
    } else {
        None
    };
    let group_of: &[u32] = sink_remap.as_deref().unwrap_or(group_of);
    let n_groups = if sink_remap.is_some() {
        orig_groups + 1
    } else {
        orig_groups
    };

    let mut out: Vec<Value> = match agg.func {
        AggFn::Count if agg.distinct => {
            // Per-group distinct count. A dedicated set per group, keyed by the
            // grouping bytes; a group entry is allocated only for a new value.
            let mut sets: Vec<FnvSet<Vec<u8>>> = (0..n_groups).map(|_| FnvSet::default()).collect();
            let mut buf = Vec::new();
            for (i, &g) in group_of.iter().enumerate() {
                // Cheap null test first, so an all-null group never boxes a cell.
                if col.is_null_at(i) {
                    continue;
                }
                let v = col.value_at(i);
                buf.clear();
                value::group_key_into(&v, &mut buf);
                let set = &mut sets[g as usize];
                if !set.contains(buf.as_slice()) {
                    set.insert(buf.clone());
                }
            }
            sets.iter().map(|s| Value::Num(s.len() as f64)).collect()
        }
        AggFn::Count => {
            // count(arg): non-null values per group. `is_null_at` asks the representation
            // instead of boxing each cell -- the boxed form cost an `Arc` clone per row for a
            // `Str` column, which is why `count(p.name)` was 10x `count(p.age)` for the same
            // question. Identical by case analysis; see `Col::is_null_at`.
            let mut tally = vec![0f64; n_groups];
            for (i, &g) in group_of.iter().enumerate() {
                if !col.is_null_at(i) {
                    tally[g as usize] += 1.0;
                }
            }
            tally.into_iter().map(Value::Num).collect()
        }
        AggFn::Sum | AggFn::Avg => {
            // One `SumAcc` per group. The fold itself lives on `SumAcc` so the streamed
            // fold-per-block arm (`try_streamed_fold`) runs the SAME code and cannot drift.
            let mut accs: Vec<SumAcc> = vec![SumAcc::default(); n_groups];
            for (i, &g) in group_of.iter().enumerate() {
                accs[g as usize].feed(col.value_at(i), agg)?;
            }
            accs.iter().map(|a| a.finish(agg)).collect()
        }
        AggFn::Collect | AggFn::CollectList => {
            // Gather each group's values into a list, in row order (a preceding sort
            // carries through). `Collect` (Gremlin fold) KEEPS nulls; `CollectList`
            // (GQL collect_list) SKIPS them, matching the TS engine. An empty (or all-null,
            // for CollectList) group folds to the empty list.
            let skip_nulls = agg.func == AggFn::CollectList;
            let mut lists: Vec<Vec<Value>> = vec![Vec::new(); n_groups];
            for (i, &g) in group_of.iter().enumerate() {
                // A folded VERTEX/EDGE renders as its element map (same as a top-level
                // one), not the raw dense id — so a `fold()`/`aggregate` of elements is
                // self-describing and canonicalizes like `g.V()` does.
                let v = render_cell(col, i, store);
                if skip_nulls && v.is_null() {
                    continue;
                }
                lists[g as usize].push(v);
            }
            lists.into_iter().map(Value::List).collect()
        }
        AggFn::Min | AggFn::Max => {
            // min()/max() order WITHIN one type — TinkerPop compares pure numbers or pure
            // strings fine (`max('a','b')` is 'b', verified against gremlin-console) — but
            // a CROSS-TYPE comparison (a number and a string in the SAME group) is a
            // ClassCastException there. Gremlin (`numeric_only`) faults on such a mixed
            // group; GQL (`numeric_only` false) keeps the total order. NULLs are skipped;
            // NaN stays a number (cmp_total: NaN greatest).
            let want_min = agg.func == AggFn::Min;
            let mut best: Vec<Option<Value>> = vec![None; n_groups];
            // A Gremlin group's values must be MUTUALLY COMPARABLE (owner ruling 2026-12-13, Q2): every earlier value
            // matched the group's best, so a value whose class differs from the best's is the cross-type fault —
            // numbers, strings, booleans, one temporal kind each, as TinkerPop's ClassCastException draws it.
            for (i, &g) in group_of.iter().enumerate() {
                let v = col.value_at(i);
                if v.is_null() {
                    continue;
                }
                if agg.numeric_only {
                    if let Some(cur) = &best[g as usize] {
                        if super::scalar::comparable_class(cur)
                            != super::scalar::comparable_class(&v)
                        {
                            return Err(super::scalar::cross_type_error(cur, &v));
                        }
                    }
                }
                match &best[g as usize] {
                    None => best[g as usize] = Some(v),
                    Some(cur) => {
                        let ord = value::cmp_total(&v, cur);
                        if (want_min && ord.is_lt()) || (!want_min && ord.is_gt()) {
                            best[g as usize] = Some(v);
                        }
                    }
                }
            }
            best.into_iter().map(|o| o.unwrap_or(Value::Null)).collect()
        }
        AggFn::StddevPop | AggFn::StddevSamp => {
            // One-pass moments per group: a present non-null value contributes as a
            // number (a non-numeric one as NaN, which propagates — matching the TS engine's
            // stddev over a non-numeric column). NULLs are skipped.
            let sample = agg.func == AggFn::StddevSamp;
            let mut sum = vec![0f64; n_groups];
            let mut sum_sq = vec![0f64; n_groups];
            let mut cnt = vec![0u64; n_groups];
            for (i, &g) in group_of.iter().enumerate() {
                let x = match col.value_at(i) {
                    Value::Null => continue,
                    Value::Num(x) => x,
                    // A non-null non-numeric value is a data exception — stddev never
                    // coerces, matching sum()/avg() and the numeric scalar functions.
                    _ => return Err("stddev() requires numeric values".into()),
                };
                let g = g as usize;
                sum[g] += x;
                sum_sq[g] += x * x;
                cnt[g] += 1;
            }
            (0..n_groups)
                .map(|g| stddev_of(cnt[g], sum[g], sum_sq[g], sample))
                .collect()
        }
        AggFn::PercentileCont | AggFn::PercentileDisc => {
            // Ordered-set: gather each group's finite numeric values, sort, and take
            // the `frac`-th percentile (interpolated for cont, discrete for disc) —
            // replicated from the TS engine's `percentile`. Empty group → NULL.
            let cont = agg.func == AggFn::PercentileCont;
            let frac = agg.frac.unwrap_or(0.0);
            let mut per_group: Vec<Vec<f64>> = vec![Vec::new(); n_groups];
            for (i, &g) in group_of.iter().enumerate() {
                match col.value_at(i) {
                    Value::Null => {}
                    // A non-null non-numeric value is a data exception — percentile never
                    // coerces, matching sum()/avg() and the numeric scalar functions.
                    Value::Num(x) if x.is_finite() => per_group[g as usize].push(x),
                    Value::Num(_) => {}
                    _ => return Err("percentile() requires numeric values".into()),
                }
            }
            per_group
                .into_iter()
                .map(|nums| percentile_of(nums, frac, cont))
                .collect()
        }
    };
    out.truncate(orig_groups); // drop the DISTINCT sink group (no-op otherwise)
    Ok(out)
}

/// The `frac`-th percentile of `nums` — interpolated (`cont`) or discrete (`disc`) —
/// replicated exactly from the TS engine's `percentile`. Empty input → NULL.
/// One group's percentile input in the streamed fold (item 2670): a COUNT per value while the group
/// DUPLICATES heavily (bounded by the distinct count, not the rows), switched to the plain value list
/// once it is past `PCT_PROBE` values and more than HALF of them are distinct — hashing mostly
/// distinct values measured 1.6x slower than pushing and sorting, and a fixed distinct-count cap
/// switched too late (a group of ~1,650 near-unique values hashed ~1,000 of them first). A quarter
/// was too eager: 97 values over the first 256 is 38% distinct, and that column switched and lost
/// its win. The switch expands the counts, then appends in arrival order: equal
/// non-zero values have identical bits, so their order is immaterial, and a `-0.0` / `0.0` mix (the
/// one case it is not) is declined by the caller in either state.
pub(super) enum PctGroup {
    // The counts, and how many values were pushed.
    Counts(FnvMap<u64, u64>, u64),
    Values(Vec<f64>),
}

const PCT_PROBE: u64 = 256;

impl PctGroup {
    /// `push(x)` `c` times (item 2694). The representation switch is only a cost decision — the
    /// counts and the values give the same percentile — so checking it once after the `c` copies
    /// rather than after each one cannot change an answer.
    fn push_n(&mut self, x: f64, c: u64) {
        match self {
            PctGroup::Counts(m, pushed) => {
                *m.entry(x.to_bits()).or_insert(0) += c;
                *pushed += c;
                if *pushed >= PCT_PROBE && (m.len() as u64) * 2 > *pushed {
                    let mut v = Vec::new();
                    for (&bits, &k) in m.iter() {
                        v.extend(std::iter::repeat_n(f64::from_bits(bits), k as usize));
                    }
                    *self = PctGroup::Values(v);
                }
            }
            PctGroup::Values(v) => v.extend(std::iter::repeat_n(x, c as usize)),
        }
    }

    fn push(&mut self, x: f64) {
        match self {
            PctGroup::Counts(m, pushed) => {
                *m.entry(x.to_bits()).or_insert(0) += 1;
                *pushed += 1;
                if *pushed >= PCT_PROBE && (m.len() as u64) * 2 > *pushed {
                    let mut v = Vec::new();
                    for (&bits, &c) in m.iter() {
                        v.extend(std::iter::repeat_n(f64::from_bits(bits), c as usize));
                    }
                    *self = PctGroup::Values(v);
                }
            }
            PctGroup::Values(v) => v.push(x),
        }
    }
}

/// [`percentile_of`] over a per-value COUNT instead of the values themselves (item 2670): the same
/// clamp, the same rank arithmetic, each rank read off the cumulative counts of the values sorted
/// the same way. Exact when no two DISTINCT bit patterns compare equal — the caller guarantees it by
/// declining a group holding both `-0.0` and `0.0`.
fn percentile_of_counts(counts: FnvMap<u64, u64>, frac: f64, cont: bool) -> Value {
    let mut vals: Vec<(f64, u64)> = counts
        .into_iter()
        .map(|(bits, c)| (f64::from_bits(bits), c))
        .collect();
    let n: u64 = vals.iter().map(|&(_, c)| c).sum();
    if n == 0 {
        return Value::Null;
    }
    let frac = frac.clamp(0.0, 1.0);
    vals.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let at = |rank: usize| -> f64 {
        let mut seen = 0u64;
        for &(v, c) in &vals {
            seen += c;
            if (rank as u64) < seen {
                return v;
            }
        }
        vals[vals.len() - 1].0
    };
    let n = n as usize;
    let result = if cont {
        let rn = frac * (n - 1) as f64;
        let lo = rn.floor() as usize;
        let hi = rn.ceil() as usize;
        if lo == hi {
            at(lo)
        } else {
            at(lo) + (rn - lo as f64) * (at(hi) - at(lo))
        }
    } else {
        let idx = ((frac * n as f64).ceil() as usize)
            .saturating_sub(1)
            .min(n - 1);
        at(idx)
    };
    Value::Num(result)
}

fn percentile_of(mut nums: Vec<f64>, frac: f64, cont: bool) -> Value {
    if nums.is_empty() {
        return Value::Null;
    }
    // CLAMP, which the TS engine does when it lowers the literal (`Math.min(1, Math.max(0, f))`)
    // and this did not. The `disc` branch below survived on its own `.min(n - 1)`; the `cont`
    // branch indexed `nums[rn.ceil()]` directly, so `percentile_cont(n.age, 2)` over two rows
    // PANICKED — `index out of bounds: the len is 2 but the index is 2` at the interpolation,
    // surfacing as `query evaluation panicked` rather than as an error (item 530).
    //
    // Clamped at the point of USE rather than at lowering, so no caller can bypass it, and the
    // two engines agree for every fraction: `> 1` is the maximum, `< 0` the minimum. Found by
    // pricing the aggregate enum, not by a test — nothing generated an out-of-range fraction.
    let frac = frac.clamp(0.0, 1.0);
    nums.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = nums.len();
    let result = if cont {
        let rn = frac * (n - 1) as f64;
        let lo = rn.floor() as usize;
        let hi = rn.ceil() as usize;
        if lo == hi {
            nums[lo]
        } else {
            nums[lo] + (rn - lo as f64) * (nums[hi] - nums[lo])
        }
    } else {
        let idx = ((frac * n as f64).ceil() as usize)
            .saturating_sub(1)
            .min(n - 1);
        nums[idx]
    };
    Value::Num(result)
}

/// Population / sample standard deviation from one-pass moments — replicated exactly
/// from the TS engine's `stddev_of`. `pop` is NULL over 0 rows, `samp` over fewer than 2; the
/// summed squared deviation is clamped at 0 (preserving NaN) so f64 cancellation
/// can't slip a tiny negative into `sqrt`.
pub(super) fn stddev_of(n: u64, sum: f64, sum_sq: f64, sample: bool) -> Value {
    let denom = if sample {
        if n < 2 {
            return Value::Null;
        }
        (n - 1) as f64
    } else {
        if n == 0 {
            return Value::Null;
        }
        n as f64
    };
    let nf = n as f64;
    let variance = (sum_sq - sum * sum / nf) / denom;
    let clamped = if variance.is_nan() {
        f64::NAN
    } else {
        variance.max(0.0)
    };
    Value::Num(clamped.sqrt())
}

#[cfg(test)]
mod group_ix_tests {
    use super::*;

    /// `feed_nums(xs)` IS `feed(Value::Num(x))` for each `x` in order — bits, count and errors
    /// alike (item 2645). Its duration check is UNREACHABLE through the fold today (a `Col::Num`
    /// only comes from a pure-number column, and a `CASE` mixing durations evaluates to `Gen` —
    /// probed with the check removed: still the mixing error, from the boxed path), so this
    /// contract test is what pins it, for the day the evaluator hands the fold a `Col::Num` after
    /// a duration.
    #[test]
    fn feed_nums_is_feed_per_number() {
        use crate::temporal::{Duration, Temporal};
        let agg = Agg {
            func: AggFn::Sum,
            arg: None,
            distinct: false,
            name: "s".into(),
            frac: None,
            null_on_empty: false,
            numeric_only: false,
            empty_no_row: false,
        };
        let xs: Vec<f64> = (0..50)
            .map(|i| 0.1 * i as f64 + 1e-3 * (i * i) as f64)
            .collect();
        let (mut boxed, mut unboxed) = (SumAcc::default(), SumAcc::default());
        for &x in &xs {
            boxed.feed(Value::Num(x), &agg).unwrap();
        }
        unboxed.feed_nums(&xs[..20]).unwrap();
        unboxed.feed_nums(&xs[20..]).unwrap();
        assert_eq!(
            format!("{:?}", unboxed.finish(&agg)),
            format!("{:?}", boxed.finish(&agg))
        );
        assert_eq!(unboxed.cnt, boxed.cnt);
        // A number after a duration is the mixing error, boxed or not.
        let d = Value::Temporal(Temporal::Duration(Duration {
            months: 0,
            days: 1,
            secs: 0,
            nanos: 0,
        }));
        let mut acc = SumAcc::default();
        acc.feed(d.clone(), &agg).unwrap();
        let boxed_err = acc.clone().feed(Value::Num(1.0), &agg).unwrap_err();
        assert_eq!(acc.feed_nums(&[1.0]).unwrap_err(), boxed_err);
        // CONTROL: an EMPTY slice after a duration is no row, so no error.
        let mut acc = SumAcc::default();
        acc.feed(d.clone(), &agg).unwrap();
        assert!(acc.feed_nums(&[]).is_ok());

        // `feed_column` (item 2647) IS `feed` of each present cell, in id order, skipping absent
        // ones — and its hoisted duration check raises on a PRESENT cell only. Unreachable through
        // the fold (a direct read is a `Column::Num`, which never yields a duration), so pinned here.
        let data: Vec<f64> = xs.clone();
        let present: Vec<bool> = (0..xs.len()).map(|i| i % 4 != 0).collect();
        let ids: Vec<u32> = (0..xs.len() as u32).rev().collect(); // a non-trivial order
        let mut boxed = SumAcc::default();
        for &id in &ids {
            let v = if present[id as usize] {
                Value::Num(data[id as usize])
            } else {
                Value::Null
            };
            boxed.feed(v, &agg).unwrap();
        }
        let mut direct = SumAcc::default();
        direct.feed_column(&ids[..13], &data, &present).unwrap();
        direct.feed_column(&ids[13..], &data, &present).unwrap();
        assert_eq!(
            format!("{:?}", direct.finish(&agg)),
            format!("{:?}", boxed.finish(&agg))
        );
        assert_eq!(direct.cnt, boxed.cnt);
        let mut acc = SumAcc::default();
        acc.feed(d.clone(), &agg).unwrap();
        assert_eq!(
            acc.feed_column(&[1], &data, &present).unwrap_err(),
            boxed_err
        );
        // CONTROL: only ABSENT cells after a duration are no rows, so no error.
        let mut acc = SumAcc::default();
        acc.feed(d, &agg).unwrap();
        assert!(acc.feed_column(&[0, 4, 8], &data, &present).is_ok());
    }

    fn assign(ix: &mut GroupIx, col: Col, n_groups: &mut usize) -> Option<(Vec<u32>, Vec<usize>)> {
        let (mut group_of, mut opened) = (Vec::new(), Vec::new());
        let n = col.len();
        ix.assign(&[col], n, n_groups, &mut group_of, &mut opened)?;
        Some((group_of, opened))
    }

    /// The streamed fold's map PERSISTS: a key seen in block 1 maps to the SAME group in block 2,
    /// and only a genuinely new key opens one (recorded as the row that opened it).
    #[test]
    fn a_key_seen_in_an_earlier_block_keeps_its_group() {
        let (mut ix, mut ng) = (GroupIx::Unset, 0);
        let (g1, o1) = assign(&mut ix, Col::Num(vec![5.0, 7.0, 5.0]), &mut ng).unwrap();
        assert_eq!((g1, o1), (vec![0, 1, 0], vec![0, 1]));
        let (g2, o2) = assign(&mut ix, Col::Num(vec![7.0, 9.0]), &mut ng).unwrap();
        assert_eq!((g2, o2), (vec![1, 2], vec![1]));
        assert_eq!(ng, 3);
    }

    /// A later block whose key column has a DIFFERENT representation than the one that fixed the
    /// map's kind must DECLINE (`None`), not skip its rows: two encodings in one map would split
    /// a group, and skipping would drop rows from every aggregate silently.
    #[test]
    fn a_representation_mismatch_declines() {
        let (mut ix, mut ng) = (GroupIx::Unset, 0);
        assign(&mut ix, Col::Num(vec![1.0]), &mut ng).unwrap();
        let mixed = Col::Gen(vec![Value::Num(1.0), Value::Str("x".into())]);
        assert!(assign(&mut ix, mixed, &mut ng).is_none());
        // CONTROL: the byte kind accepts any representation, since its key is total.
        let (mut ix, mut ng) = (GroupIx::Unset, 0);
        assign(
            &mut ix,
            Col::Gen(vec![Value::Num(1.0), Value::Str("x".into())]),
            &mut ng,
        )
        .unwrap();
        let (g, _) = assign(&mut ix, Col::Num(vec![1.0]), &mut ng).unwrap();
        assert_eq!(
            g,
            vec![0],
            "Num(1) after Gen[Num(1)] is the same group under the byte key"
        );
    }

    /// A number key canonicalizes like `assign_groups`: -0.0 and 0.0 are ONE group, and every
    /// NaN is one group — across blocks.
    #[test]
    fn signed_zero_and_nan_keys_share_a_group_across_blocks() {
        let (mut ix, mut ng) = (GroupIx::Unset, 0);
        let nan2 = f64::from_bits(f64::NAN.to_bits() ^ 1);
        assign(&mut ix, Col::Num(vec![0.0, f64::NAN]), &mut ng).unwrap();
        let (g, opened) = assign(&mut ix, Col::Num(vec![-0.0, nan2]), &mut ng).unwrap();
        assert_eq!((g, opened, ng), (vec![0, 1], vec![], 2));
    }
}
