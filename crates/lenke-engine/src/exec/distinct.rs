//! `DISTINCT` — the dedup fast paths and the general `distinct_batch`.
//!
//! Each `try_distinct_*` entry owns one shape (a scanned property, a frontier property, several
//! columns, identical columns, a var-length expression) and returns `None` otherwise;
//! `distinct_batch` is the fallback. `ColKeyer`/`KeyPart` build the per-row key once so the hash
//! sees a typed key rather than a rendered string.
//!
//! `try_distinct_identical_cols` exists because `DISTINCT x, x` is a single-column dedup wearing
//! two columns — the duplicate projection items are not a degenerate case to reject but a shape
//! with its own route.

use super::varlen::{run_varlen, DistinctEndpointEmit, StepBudget};
use super::*;
use crate::batch::{Batch, Col};
use crate::gstr::GStr;
use crate::ir::Expr;
use crate::store::{Column, Store};
use crate::value::{self, Value};

/// A typed reader over ONE storage column for the multi-column distinct fast path:
/// it appends a row's grouping-key bytes (byte-identical to
/// [`value::group_key_into`] over the boxed value, so the induced equivalence is the
/// same) and produces the row's output `Value` — both reading the column directly,
/// borrowing a `&str` for the key rather than boxing or cloning per row. A `Dict`
/// column keys on its decoded string, exactly as a `Str` would.
/// A temporal's STRUCTURAL key — the fields its `format` renders — or `None` for a kind whose
/// render-injectivity is not established.
///
/// **Why injectivity is the whole question (items 840/847/1015).** The general DISTINCT path keys
/// a temporal by `group_key`, which uses `t.format()`: RENDER equality. Keying on fields instead
/// is STRUCTURAL equality. Substituting one for the other is only answer-preserving where
/// `format` is injective — otherwise two values that render alike would land in different groups.
/// Item 847 established that for `Date` and left the rest on the general path, which cost
/// `RETURN DISTINCT <datetime>` **38,511 us against the Date arm's 814** at 200,000 rows
/// (`temporal_distinct_1015`); zoned read 52,914.
///
/// The other four are injective too, and `temporal.rs` is where that is read off rather than
/// assumed:
///
/// * `fmt_frac` zero-pads `nanos` to nine digits then trims trailing zeros — `""` for 0 and
///   distinct for every other value, so no two `nanos` share a rendering.
/// * `fmt_year` pads to four digits and WIDENS beyond that; `civil_from_days` is a bijection on
///   `days`, and a time-of-day splits into `h/m/s` by division. So a `DateTime`'s `(secs, nanos)`
///   is recoverable from its rendering.
/// * `fmt_offset` renders whole minutes as `Z` or `±HH:MM` with `{:02}`, which also widens rather
///   than truncates. A zoned kind renders its LOCAL value plus that offset, and the stored
///   instant is the local value minus the offset — so `(secs, nanos, offset)` is recoverable.
///
/// `Duration` is NOT admitted: its four fields (`months`, `days`, `secs`, `nanos`) are not
/// independent under rendering in the way the above are, and nothing here needed it enough to
/// prove. It stays on the general path at a measured 11.3 ms, which is a stop with a number on
/// it rather than an assumption.
pub(super) fn temporal_struct_key(t: crate::temporal::Temporal) -> Option<(i64, u32, i16)> {
    use crate::temporal::Temporal as T;

    match t {
        T::Date(d) => Some((i64::from(d.days), 0, 0)),
        T::Time(v) => Some((i64::from(v.secs), v.nanos, 0)),
        T::DateTime(v) => Some((v.secs, v.nanos, 0)),
        T::ZonedTime(v) => Some((i64::from(v.secs), v.nanos, v.offset)),
        T::ZonedDateTime(v) => Some((v.secs, v.nanos, v.offset)),
        T::Duration(_) => None,
    }
}

/// The same key with a KIND RANK in front, for a caller whose rows can mix kinds.
///
/// A packed COLUMN holds one kind, so `temporal_struct_key`'s callers in this file and in
/// `fastpath` need no discriminant — and must not pay for one. `aggregation`'s grouping does need
/// it, because a temporal key materializes as a `Col::Gen` that can mix kinds across rows, and
/// `Time(5, 7)` and `DateTime(5, 7)` carry equal fields while being different values that
/// `group_key` keeps apart.
///
/// **Two functions rather than one wide key, and that was MEASURED (item 1022).** Widening
/// `temporal_struct_key` itself to carry the rank — one definition instead of two — cost the
/// column paths item 1015/1016 shipped **12-20%**: `count(DISTINCT <time>)` 1,383 -> 1,663 us,
/// `<datetime>` 1,378 -> 1,576, the Gremlin dedup 1,560 -> 1,755. The FIELDS stay single-sourced
/// (this calls that), which is the part that must be right; the rank is a discriminant whose only
/// job is separation.
pub(super) fn temporal_group_key(t: crate::temporal::Temporal) -> Option<(u8, i64, u32, i16)> {
    use crate::temporal::Temporal as T;

    // RANKS START AT 1, deliberately. A caller that keys its Null group as a zero-rank sentinel
    // rather than `None` is then still correct, because no real temporal can produce rank 0 —
    // which is why a mutant swapping `None` for `Some((0, 0, 0, 0))` in `aggregation` is
    // EQUIVALENT rather than a test gap (item 1022). `None` is still the form to use: it cannot
    // be invalidated by a later kind taking rank 0.
    let rank: u8 = match t {
        T::Date(_) => 1,
        T::Time(_) => 2,
        T::DateTime(_) => 3,
        T::ZonedTime(_) => 4,
        T::ZonedDateTime(_) => 5,
        T::Duration(_) => return None,
    };
    let (a, b, c) = temporal_struct_key(t)?;

    Some((rank, a, b, c))
}

/// Whether a packed temporal COLUMN of this kind can be keyed structurally.
///
/// DERIVED from `temporal_struct_key` rather than listing the kinds again. Written as its own
/// `matches!` on `Duration` it was a SECOND place holding one decision, and a mutant admitting
/// `Duration` to `temporal_struct_key` then survived the whole suite — the kind gate still
/// rejected the column, so the arm was dead code and the mutant was equivalent. Asking the key
/// itself (via the kind's canonical zero, whose fields no arm inspects) makes the two agree by
/// construction, and makes that mutant reachable and caught.
pub(super) fn temporal_kind_keyable(k: crate::temporal::TemporalKind) -> bool {
    temporal_struct_key(k.zero()).is_some()
}

/// One column's contribution to a composite DISTINCT key — the typed alternative to the
/// byte-key, so a high-card Str cell hashes as a BORROWED `&str` (no per-node byte copy). The
/// key tuple is positional, so parts of different types never need a discriminating tag.
#[derive(Clone, PartialEq, Eq, Hash)]
enum KeyPart<'a> {
    Absent,
    Bool(u8),
    Num(u64),
    Code(u32),
    Str(&'a str),
    /// A temporal's structural key (items 847/1015) — see `temporal_struct_key`.
    Temporal((i64, u32, i16)),
}

enum ColKeyer<'a> {
    Dict {
        dict: &'a [GStr],
        codes: &'a [u32],
        present: &'a [bool],
    },
    Num {
        data: &'a [f64],
        present: &'a [bool],
    },
    Str {
        data: &'a [GStr],
        present: &'a [bool],
    },
    Bool {
        data: &'a [bool],
        present: &'a [bool],
    },
    /// A packed temporal column of any structurally-keyable kind (item 847 for `Date`, item
    /// 1015 for the rest; `Duration` excluded). See `temporal_struct_key`.
    Temporal {
        data: &'a [crate::temporal::Temporal],
        present: &'a [bool],
    },
}

impl<'a> ColKeyer<'a> {
    /// A keyer for a Num/Str/Bool/Dict column; `None` for Temporal/Gen/missing (which
    /// may carry present-null or need typed compare — left to the general path).
    fn of(col: Option<&'a Column>) -> Option<Self> {
        match col? {
            Column::Dict {
                dict,
                codes,
                present,
                ..
            } => Some(Self::Dict {
                dict,
                codes,
                present,
            }),
            Column::Num { data, present, .. } => Some(Self::Num { data, present }),
            Column::Str { data, present, .. } => Some(Self::Str { data, present }),
            Column::Bool { data, present, .. } => Some(Self::Bool { data, present }),
            // A DATE column (item 847). `RETURN DISTINCT p.hired` is a DIFFERENT path from
            // `count(DISTINCT p.hired)`, which items 840/841 closed — measured at 200,000 rows
            // with 1,000 distinct values, this shape cost 21,693us against a `Num` column's 408
            // (53.2x) and a `Str` column's 1,257 (17.3x), while the aggregate form read 570. The
            // cross-check is in the same probe rather than assumed: two paths, one already fast.
            //
            // ONLY `Date`, for the reason item 840 records: the general path's equivalence is
            // `group_key`'s, which keys a temporal by `t.format()` — RENDER equality — while a
            // field is STRUCTURAL. The two coincide where `format` is injective, which for `Date`
            // is demonstrable (`civil_from_days` through `fmt_year`, which pads but never
            // truncates). The kinds carrying a sub-second or zone part keep the general path.
            //
            // The old comment here said Temporal/Gen "may carry present-null or need typed
            // compare". The present-null half is moot and worth saying so: `Column::read` returns
            // `Value::Null` for an absent cell AND for a present-null one, so both belong in the
            // same group, which is exactly what keying both as `Absent`/tag 0 does — the `Num`
            // arm has always ignored its own `nulls` vector for the same reason.
            Column::Temporal {
                kind,
                data,
                present,
                ..
            } if temporal_kind_keyable(*kind) => Some(Self::Temporal { data, present }),
            _ => None,
        }
    }

    /// Append row `i`'s grouping-key bytes. Str/Num/Bool mirror `group_key_into`
    /// tag-for-tag (absent → `0`, bool → `1`, num → `2`, str → `3`). A `Dict` column
    /// instead keys on its `u32` CODE (tag `8`): the dict assigns exactly one code
    /// per distinct string, so two rows share a code iff they share the string —
    /// the same equivalence a string key induces, but 4 bytes and no string hash.
    /// Codes never cross columns (each column keys at its own fixed offset).
    fn key_into(&self, i: usize, out: &mut Vec<u8>) {
        let push_str = |out: &mut Vec<u8>, s: &str| {
            out.push(3);
            out.extend_from_slice(&(s.len() as u64).to_le_bytes());
            out.extend_from_slice(s.as_bytes());
        };
        match self {
            Self::Dict { codes, present, .. } => {
                if present[i] {
                    out.push(8);
                    out.extend_from_slice(&codes[i].to_le_bytes());
                } else {
                    out.push(0);
                }
            }
            Self::Str { data, present } => {
                if present[i] {
                    push_str(out, &data[i]);
                } else {
                    out.push(0);
                }
            }
            Self::Num { data, present } => {
                if present[i] {
                    out.push(2);
                    out.extend_from_slice(&value::num_group_bits(data[i]).to_le_bytes());
                } else {
                    out.push(0);
                }
            }
            Self::Temporal { data, present } => {
                if present[i] {
                    // Tag 9 with the epoch-day count, the same deviation the `Dict` arm above
                    // makes for the same reason: a key is only ever compared with keys this
                    // keyer built for this column at this offset, so it has to be INJECTIVE on
                    // the column's values, not equal to `group_key_into`'s bytes. Distinct days
                    // render as distinct ISO dates, so the induced equivalence is the general
                    // path's.
                    out.push(9);

                    match temporal_struct_key(data[i]) {
                        Some((a, b, c)) => {
                            out.extend_from_slice(&a.to_le_bytes());
                            out.extend_from_slice(&b.to_le_bytes());
                            out.extend_from_slice(&c.to_le_bytes());
                        }
                        // Unreachable: `of` admits only a structurally-keyable kind and a column
                        // holds one kind. Keyed as absent rather than silently dropped, so a
                        // future change that broke that invariant would merge groups loudly in a
                        // test rather than produce a key that ignores the cell.
                        None => out.push(0),
                    }
                } else {
                    out.push(0);
                }
            }
            Self::Bool { data, present } => {
                if present[i] {
                    out.push(1);
                    out.push(u8::from(data[i]));
                } else {
                    out.push(0);
                }
            }
        }
    }

    /// Row `i`'s composite-key PART — the typed value the byte-key encodes, but BORROWING a
    /// Str cell's `&str` instead of copying its bytes (a high-card Str column is where the
    /// byte-key's per-node alloc+copy dominates; the borrow hashes the same content with no
    /// copy). Positional in the key tuple, so no cross-column tag is needed: a column is a
    /// fixed type, and `Dict` keys on its CODE exactly as the byte-key does (same string →
    /// same code). `Num` uses `num_group_bits` so the induced equivalence matches the byte-key
    /// (−0.0/0.0 and the NaNs collapse identically).
    fn key_part(&self, i: usize) -> KeyPart<'a> {
        match self {
            Self::Dict { codes, present, .. } => {
                if present[i] {
                    KeyPart::Code(codes[i])
                } else {
                    KeyPart::Absent
                }
            }
            Self::Str { data, present } => {
                if present[i] {
                    KeyPart::Str(&data[i])
                } else {
                    KeyPart::Absent
                }
            }
            Self::Num { data, present } => {
                if present[i] {
                    KeyPart::Num(value::num_group_bits(data[i]))
                } else {
                    KeyPart::Absent
                }
            }
            Self::Bool { data, present } => {
                if present[i] {
                    KeyPart::Bool(u8::from(data[i]))
                } else {
                    KeyPart::Absent
                }
            }
            Self::Temporal { data, present } => match (present[i], temporal_struct_key(data[i])) {
                (true, Some(k)) => KeyPart::Temporal(k),
                _ => KeyPart::Absent,
            },
        }
    }

    /// Row `i`'s output value (absent → `Null`). Clones an `Arc` only here — called
    /// once per SURVIVING distinct tuple, not per scanned row.
    fn value_at(&self, i: usize) -> Value {
        match self {
            Self::Dict {
                dict,
                codes,
                present,
            } => {
                if present[i] {
                    Value::Str(dict[codes[i] as usize].clone())
                } else {
                    Value::Null
                }
            }
            Self::Str { data, present } => {
                if present[i] {
                    Value::Str(data[i].clone())
                } else {
                    Value::Null
                }
            }
            Self::Num { data, present } => {
                if present[i] {
                    Value::Num(data[i])
                } else {
                    Value::Null
                }
            }
            Self::Bool { data, present } => {
                if present[i] {
                    Value::Bool(data[i])
                } else {
                    Value::Null
                }
            }
            Self::Temporal { data, present } => {
                if present[i] {
                    Value::Temporal(data[i])
                } else {
                    Value::Null
                }
            }
        }
    }
}

/// Fused multi-column `RETURN DISTINCT n.a, n.b, …` over a bare `Scan`: read the
/// storage columns directly and dedup on a composite grouping key, emitting only the
/// distinct tuples (first-seen order) — so the 100k-row projected columns (a `dept`
/// of `Arc<str>` above all) are never materialized and no `Value` is boxed per
/// scanned row. `None` unless the input is a `Project(Scan, [prop, …])` whose every
/// key is a plain (non-dotted) property backed by a Num/Str/Bool/Dict column.
pub(super) fn try_distinct_scan_multi(input: &Plan, store: &Store) -> Option<Batch> {
    let Plan::Project { input: scan, items } = input else {
        return None;
    };
    let Plan::Scan { label } = scan.as_ref() else {
        return None;
    };
    if items.is_empty() {
        return None;
    }
    let mut readers: Vec<ColKeyer> = Vec::with_capacity(items.len());
    for (_, e) in items {
        let Expr::Prop { slot: 0, key } = e else {
            return None;
        };
        if key.contains('.') {
            return None; // a dotted record path — leave to the general path
        }
        readers.push(ColKeyer::of(store.column(key))?);
    }

    let ncol = readers.len();
    let mut outs: Vec<Vec<Value>> = vec![Vec::new(); ncol];
    let mut seen: FnvSet<Vec<u8>> = FnvSet::default();
    let mut buf: Vec<u8> = Vec::new();
    scan_visit(store, label, |i| {
        buf.clear();
        for r in &readers {
            r.key_into(i, &mut buf);
        }
        if !seen.contains(buf.as_slice()) {
            seen.insert(buf.clone());
            for (c, r) in readers.iter().enumerate() {
                outs[c].push(r.value_at(i));
            }
        }
    });
    Some(Batch::of(outs.into_iter().map(Col::Gen).collect()))
}

/// The GENERAL `DISTINCT`, STREAMED (item 2652): a `Project` over a streamable chain, run one block
/// of sources at a time through `pull_body`, each block's rows deduplicated against a PERSISTENT
/// typed group index (`GroupIx`, item 2640) and only the rows that OPEN a group kept. Every shape the
/// specialized routes above decline used to materialize the whole projected batch first:
/// `DISTINCT z.k, z.n % 5` over three hops held 203.31 MiB at fanout 6 and 483.13 at 8 to return 485
/// rows; `DISTINCT z.k + 1` and `DISTINCT z` 170.31 / 404.94.
///
/// Byte-identical by construction: blocks yield the materialized batch's rows in the same order
/// (the streamed fold's contract, item 2639), and `GroupIx`'s key IS `distinct_batch`'s — the
/// composite `value::group_key_into` byte key, or a typed key `assign_groups` documents equal to it
/// — so the same rows open the same groups in the same first-seen order. A block whose key column
/// changed representation makes `GroupIx` decline, and so does any error: the caller then runs the
/// materialized path, which raises exactly what it always did. A single block declines (one block
/// IS the materialized batch).
pub(super) fn try_streamed_distinct(input: &Plan, store: &Store) -> Option<Batch> {
    let (body, ids) = streaming_chain(input, store)?;
    let forced = super::aggregation::forced_fold_block().map(|b| b.max(1));
    const FIRST: usize = 1024;
    const TARGET_ROWS: usize = 65_536;
    const MAX_BLOCK: usize = 65_536;
    let first = forced.unwrap_or(FIRST);
    if ids.len() <= first {
        return None;
    }
    let mut group_ix = super::aggregation::GroupIx::Unset;
    let (mut n_groups, mut group_of, mut opened) = (0usize, Vec::new(), Vec::new());
    let mut parts: Vec<Batch> = Vec::new();
    // The first EMPTY block's output, kept as the answer's shape if no block keeps a row (item 2874).
    let mut empty: Option<Batch> = None;
    let sized = super::SizedBody::new(&body);
    let (mut start, mut block, mut rows) = (0usize, first, 0usize);
    while start < ids.len() {
        let end = start.saturating_add(block).min(ids.len());
        // Sized from what the block MATERIALIZED, before a top filter (item 2658).
        let (b, made) = sized
            .run(store, &Batch::single(Col::Nodes(ids[start..end].to_vec())))
            .ok()?;
        let n = b.rows();
        rows += made;
        start = end;
        block = forced.unwrap_or_else(|| {
            (TARGET_ROWS.saturating_mul(start) / rows.max(1)).clamp(1, MAX_BLOCK)
        });
        if n == 0 {
            if empty.is_none() {
                empty = Some(b);
            }
            continue; // an empty block opens nothing and must not fix the index's kind
        }
        group_of.clear();
        opened.clear();
        group_ix.assign(&b.slots, n, &mut n_groups, &mut group_of, &mut opened)?;
        if !opened.is_empty() {
            parts.push(b.gather(&opened));
        }
    }
    #[cfg(test)]
    super::aggregation::DISTINCT_STREAMED.with(|c| c.set(c.get() + 1));
    if parts.is_empty() {
        // NOTHING KEPT: every block was empty (a non-empty block always opens a group). This used to
        // DECLINE, so the materialized path re-ran the whole fan-out it had just streamed, in one
        // piece: `out()x3.where(out().count().is(0)).values('k').dedup().count()` (no vertex without
        // out-edges, so no row survives) grew 490.25 MiB at fanout 8 (item 2874). An empty block's
        // output comes from the same body through `pull_body`, and the test compares its full shape,
        // column representations included, with the materialized path's empty answer.
        return empty;
    }
    Some(concat_batches(&parts, store))
}

/// Dedup a materialized batch's whole rows: the typed single-column fast path (raw value,
/// no byte-key) else a per-row composite group-key. First-seen order.
pub(super) fn distinct_batch(batch: Batch) -> Batch {
    if let Some(keep) = try_distinct_typed(&batch) {
        return batch.gather(&keep);
    }
    let n = batch.rows();
    let mut seen: FnvSet<Vec<u8>> = FnvSet::default();
    let mut buf = Vec::new();
    let keep: Vec<usize> = (0..n)
        .filter(|&i| {
            buf.clear();
            for c in &batch.slots {
                value::group_key_into(&c.value_at(i), &mut buf);
            }
            if seen.contains(buf.as_slice()) {
                false
            } else {
                seen.insert(buf.clone());
                true
            }
        })
        .collect();
    batch.gather(&keep)
}

/// `DISTINCT <expr(endpoint)…>` over a (optionally endpoint-WHERE'd) var-length hop, where
/// every projected expression reads ONLY the endpoint slot. Dedup the reachable endpoints
/// (no path materialization), evaluate the projection over just them, then dedup the
/// projected rows — byte-identical to materialize → project → dedup (the projection depends
/// only on the endpoint, so deduping endpoints first can't change the distinct result or its
/// first-seen order). `None` when not that shape (caller falls back). Bare-Prop projections
/// are already handled by `try_distinct_frontier_prop`/`_multi`; this catches expressions.
pub(super) fn try_distinct_varlen_expr(input: &Plan, store: &Store) -> Option<Batch> {
    let Plan::Project {
        input: chain,
        items,
    } = input
    else {
        return None;
    };
    let endpoint = chain_pull_width(chain)?.checked_sub(1)?;
    if !items.iter().all(|(_, e)| refs_only_slot(e, endpoint)) {
        return None;
    }
    // A fixed chain of two or more hops too (item 2691, item 2687's rule for this route): its path
    // frontier is the fan-out to the hop count while the endpoint set is O(V). `RETURN DISTINCT z.k + 1`
    // over three hops took 76 ms at fanout 6, `RETURN DISTINCT z.k, z.n % 5` 243. One hop keeps the
    // existing path (no fan-out to save).
    if !chain_has_varlen(chain) && fixed_hops(chain) < 2 {
        return None;
    }
    let eps = distinct_chain_endpoints(chain, store)?;
    let n = eps.len();
    let mut cols: Vec<Col> = (0..endpoint).map(|_| Col::Nodes(vec![0u32; n])).collect();
    cols.push(Col::Nodes(eps));
    let batch = Batch::of(cols);
    let projected = eval_all(items.iter().map(|(_, e)| e), store, &batch).ok()?;
    Some(distinct_batch(Batch::of(projected)))
}

/// How many fixed `Expand` hops a chain has, through filters (item 2687).
fn fixed_hops(p: &Plan) -> usize {
    match p {
        Plan::Expand { input, .. } => 1 + fixed_hops(input),
        Plan::Filter { input, .. } => fixed_hops(input),
        _ => 0,
    }
}

/// Does the chain contain a var-length hop? Only then is the endpoint-dedup worth its
/// per-node bitsets over the materialize path (a pure fixed chain has no path explosion).
fn chain_has_varlen(p: &Plan) -> bool {
    match p {
        Plan::VarLength { .. } => true,
        Plan::Expand { input, .. } | Plan::Filter { input, .. } => chain_has_varlen(input),
        _ => false,
    }
}

/// The DISTINCT reachable-endpoint SET of a chain, deduping at EVERY hop instead of
/// materializing paths — the reachable set is all a DISTINCT (or `min`/`max`) over the
/// endpoint depends on, so this is byte-identical to materialize-then-dedup (an unordered
/// result is set-compared). O(V+E), not O(paths): a var-length hop runs the dedup sink; a
/// fixed hop takes the deduped neighbours of the deduped source; a Filter narrows by an
/// endpoint-only predicate. `None` (caller falls back) for a branch/bound-edge/re-entrant
/// chain, an indexed bare-equality WHERE (better served by the reverse seed), or a
/// predicate that reads a non-endpoint slot.
fn distinct_chain_endpoints(chain: &Plan, store: &Store) -> Option<Vec<u32>> {
    let n = store.node_count();
    match chain {
        Plan::Scan { .. } | Plan::IndexSeek { .. } | Plan::RangeSeek { .. } => {
            let mut f = frontier_ids(chain, store)?;
            let mut seen = vec![false; n];
            f.retain(|&x| x != u32::MAX && !std::mem::replace(&mut seen[x as usize], true));
            Some(f)
        }
        Plan::Expand {
            input,
            from,
            dir,
            edge_label,
            bind_edge: false,
            double_loops: false,
        } => {
            if *from != chain_pull_width(input)?.checked_sub(1)? {
                return None; // must expand from the current endpoint (a straight chain)
            }
            let src = distinct_chain_endpoints(input, store)?;
            let want = want_etypes(store, edge_label).ok()?;
            let mut seen = vec![false; n];
            let mut out = Vec::new();
            for &s in &src {
                for_each_nbr(store, s, *dir, &want, false, |nbr, _| {
                    if !std::mem::replace(&mut seen[nbr as usize], true) {
                        out.push(nbr);
                    }
                });
            }
            Some(out)
        }
        Plan::VarLength {
            input,
            from,
            dir,
            edge_label,
            min,
            max,
            mode,
            until: None,
            body_filter: None,
            double_loops,
            ..
        } => {
            if *from != chain_pull_width(input)?.checked_sub(1)? {
                return None;
            }
            let src = distinct_chain_endpoints(input, store)?;
            let want = match want_etypes(store, edge_label) {
                Ok(w) => w,
                Err(()) => vec![u32::MAX],
            };
            let mut sink = DistinctEndpointEmit {
                seen: vec![false; n],
                out: Vec::new(),
                budget: StepBudget::new(store),
            };
            run_varlen(
                &src,
                store,
                &want,
                *min,
                *max,
                *dir,
                *mode,
                None,
                1,
                None,
                None,
                *double_loops,
                &mut sink,
            );
            if sink.budget.exhausted() {
                // Over `limits.trail_hops` from one source: decline, and the materializing walk
                // the caller falls back to raises (item 3719).
                return None;
            }
            Some(sink.out)
        }
        Plan::Filter { input, pred } => {
            let endpoint = chain_pull_width(input)?.checked_sub(1)?;
            // An indexed bare-equality endpoint is better served by the reverse seed (seed
            // the ~1 node) — decline. Only an endpoint-only predicate can filter the set.
            if let Some((k, _)) = target_eq(pred, endpoint) {
                if store.has_hash_index(&k) {
                    return None;
                }
            }
            if !refs_only_slot(pred, endpoint) {
                return None;
            }
            let eps = distinct_chain_endpoints(input, store)?;
            let rows = eps.len();
            let mut cols: Vec<Col> = (0..endpoint)
                .map(|_| Col::Nodes(vec![0u32; rows]))
                .collect();
            cols.push(Col::Nodes(eps));
            let batch = Batch::of(cols);
            let mask = eval_mask(pred, store, &batch).ok()?;
            let Col::Nodes(eps) = batch.slot(endpoint) else {
                return None;
            };
            Some(
                eps.iter()
                    .enumerate()
                    .filter(|&(i, _)| mask.get(i) == Some(&Some(true)))
                    .map(|(_, &e)| e)
                    .collect(),
            )
        }
        _ => None,
    }
}

/// The row-order endpoint frontier of a chain for a fused DISTINCT path: a pure Scan/Expand
/// chain yields just the endpoint ids directly (`frontier_ids` — no intermediate slots
/// materialized, unlike a full `pull`); a filtered chain is pulled once and its endpoint slot
/// cloned out.
pub(super) fn chain_frontier(chain: &Plan, store: &Store, endpoint: usize) -> Option<Vec<u32>> {
    // A chain containing a var-length: DISTINCT needs only the reachable-endpoint SET, so
    // dedup at every hop instead of materializing every path. (A fixed-hop fan-out is left
    // to frontier_ids + the caller's node-dedup bitset — routing it through the recursion
    // here only adds a redundant second bitset for no measured gain.)
    //
    // Item 2687: so does a fixed chain of TWO OR MORE hops. Its path frontier is the fan-out to the
    // hop count (216x the sources at fanout 6, three hops) while the per-hop deduped set is O(V + E),
    // and every caller here is a DISTINCT that reads the frontier as a SET (`RETURN DISTINCT z.k`:
    // 52 ms at fanout 6 where `count(DISTINCT z.k)` took 1.18). The comment above measured one hop,
    // where there is no fan-out to save; that case keeps the path frontier.
    if chain_has_varlen(chain) || fixed_hops(chain) >= 2 {
        if let Some(eps) = distinct_chain_endpoints(chain, store) {
            return Some(eps);
        }
    }
    match frontier_ids(chain, store) {
        Some(f) => Some(f),
        None => {
            let b = pull(chain, store, false).ok()?;
            match b.slot(endpoint) {
                Col::Nodes(f) => Some(f.clone()),
                _ => None,
            }
        }
    }
}

/// [`chain_frontier`], STREAMED (item 2651): hand `f` the chain's frontier one block of SOURCES at
/// a time instead of materializing it whole. `RETURN DISTINCT z.k` over three hops returns 97 rows
/// and held the full frontier to find them — 48.13 MiB at fanout 6, 112.19 at 8 — though its dedup
/// state is O(nodes + distinct values). A frontier-walkable fixed-hop chain is walked by
/// `frontier_ids_from` per block; blocks concatenate to `frontier_ids`' order (item 2642), so a
/// caller that keeps its dedup state across blocks sees the same first occurrences in the same
/// order. Anything else (a var-length chain, a pulled chain) hands over the one whole frontier.
pub(super) fn chain_frontier_blocks(
    chain: &Plan,
    store: &Store,
    endpoint: usize,
    f: &mut dyn FnMut(&[u32]),
) -> Option<()> {
    // A chain `chain_frontier` answers with the deduped ENDPOINT SET (item 2687: two or more hops)
    // is bounded by O(V) already — nothing to stream.
    let walkable = !chain_has_varlen(chain)
        && fixed_hops(chain) < 2
        && frontier_walkable(chain)
        && chain_width(chain).is_some_and(|w| w == endpoint + 1);
    if !walkable {
        f(&chain_frontier(chain, store, endpoint)?);
        return Some(());
    }
    let seeds = frontier_ids(chain_leaf(chain), store)?;
    // The streamed fold's block sizing (item 2639): a first probe block, then blocks sized from
    // the observed rows-per-source to aim at ~65,536 rows (item 2649 swept that target).
    const FIRST: usize = 1024;
    const TARGET_ROWS: usize = 65_536;
    const MAX_BLOCK: usize = 65_536;
    // The fold's `cfg(test)` block override applies here too, so a test can force a block of ONE
    // source — where an off-by-one in the advance would stop the loop (item 2639's class).
    let forced = super::aggregation::forced_fold_block().map(|b| b.max(1));
    let (mut start, mut block, mut rows) = (0usize, forced.unwrap_or(FIRST), 0usize);
    while start < seeds.len() {
        let end = start.saturating_add(block).min(seeds.len());
        let frontier = frontier_ids_from(chain, store, &seeds[start..end])?;
        rows += frontier.len();
        start = end;
        block = forced.unwrap_or_else(|| {
            (TARGET_ROWS.saturating_mul(start) / rows.max(1)).clamp(1, MAX_BLOCK)
        });
        f(&frontier);
    }
    Some(())
}

/// The frontier sibling of [`try_distinct_scan_prop`]: single-column `RETURN DISTINCT b.k`
/// where `b` is a HOP-CHAIN endpoint. Pull the chain (cheap `Col::Nodes`, no property
/// column), then dedup the endpoint's values off storage with a TYPED set — `FnvSet<&str>`
/// for Str, a per-code bitset for Dict, `FnvSet<u64>` (group bits) for Num — instead of the
/// composite byte-key. This is the single-column case the multi-column
/// [`try_distinct_frontier_multi`] deliberately bails on (a raw Str/Num loses to the typed
/// set there). Absence is one `Null` row (first-seen); DISTINCT order is set-compared.
pub(super) fn try_distinct_frontier_prop(input: &Plan, store: &Store) -> Option<Batch> {
    let Plan::Project {
        input: chain,
        items,
    } = input
    else {
        return None;
    };
    let [(_, Expr::Prop { slot, key })] = items.as_slice() else {
        return None;
    };
    if key.contains('.') {
        return None;
    }
    // A filter the frontier walk CANNOT re-apply (a path predicate such as `cyclicPath`) makes
    // `chain_frontier_blocks` hand over the WHOLE frontier at once — every row of the unfiltered
    // fan-out, with lineage. `out()x3.cyclicPath().values('k').dedup().count()` grew 330.38 / 798.75
    // MiB at fanout 6 / 8 to return one row. Decline, and `try_streamed_distinct` takes it in blocks
    // sized on the rows materialized BELOW the filter (items 2658, 2871). A label or endpoint filter
    // IS walkable (items 2679, 2687) and stays here: a labelled GQL pattern is this route's main case.
    if matches!(chain.as_ref(), Plan::Filter { .. }) && !super::frontier_walkable(chain) {
        return None;
    }
    let endpoint = chain_pull_width(chain)?.checked_sub(1)?;
    if *slot != endpoint {
        return None;
    }
    let col = store.column(key)?;
    if !matches!(
        col,
        Column::Str { .. } | Column::Dict { .. } | Column::Num { .. } | Column::Bool { .. }
    ) {
        return None; // Temporal / Gen → the general path
    }
    let mut out: Vec<Value> = Vec::new();
    let mut saw_null = false;
    let null_once = |out: &mut Vec<Value>, saw: &mut bool| {
        if !*saw {
            *saw = true;
            out.push(Value::Null);
        }
    };
    match col {
        Column::Str { data, present, .. } => {
            // A hop endpoint repeats (degree-many paths reach it), and string hashing is
            // the cost — so dedup the NODES first with a cheap bitset and hash only each
            // distinct node's string once. Order is unchanged: a node's first occurrence
            // still drives insertion, later ones are skipped (before they were re-hashed
            // and dropped by the string set). Different nodes with equal strings still
            // collapse via the string set.
            let mut seen_node = vec![false; store.node_count()];
            let mut seen: FnvSet<&str> = FnvSet::default();
            chain_frontier_blocks(chain, store, endpoint, &mut |frontier: &[u32]| {
                for &node in frontier {
                    if node != u32::MAX && present[node as usize] {
                        let i = node as usize;
                        if std::mem::replace(&mut seen_node[i], true) {
                            continue; // duplicate endpoint node — already accounted for
                        }
                        if seen.insert(data[i].as_ref()) {
                            out.push(Value::Str(data[i].clone()));
                        }
                    } else {
                        null_once(&mut out, &mut saw_null);
                    }
                }
            })?;
        }
        Column::Dict {
            dict,
            codes,
            present,
            ..
        } => {
            let mut seen = vec![false; dict.len()];
            chain_frontier_blocks(chain, store, endpoint, &mut |frontier: &[u32]| {
                for &node in frontier {
                    if node != u32::MAX && present[node as usize] {
                        let c = codes[node as usize] as usize;
                        if !std::mem::replace(&mut seen[c], true) {
                            out.push(Value::Str(dict[c].clone()));
                        }
                    } else {
                        null_once(&mut out, &mut saw_null);
                    }
                }
            })?;
        }
        Column::Num { data, present, .. } => {
            // The Str arm's node bitset, here too (item 2881): a hop endpoint repeats once per
            // in-edge, and the value hash ran for every repeat. Order is unchanged — a node's FIRST
            // occurrence still drives the insert, and a repeat could only have been rejected by
            // `seen`. `distinct over a hop` (`f.age`, a number) paid a hash per edge.
            let mut seen_node = vec![false; store.node_count()];
            let mut seen: FnvSet<u64> = FnvSet::default();
            chain_frontier_blocks(chain, store, endpoint, &mut |frontier: &[u32]| {
                for &node in frontier {
                    if node != u32::MAX && present[node as usize] {
                        let i = node as usize;
                        if std::mem::replace(&mut seen_node[i], true) {
                            continue; // a repeated endpoint node: its value is already in `seen`
                        }
                        if seen.insert(value::num_group_bits(data[i])) {
                            out.push(Value::Num(data[i]));
                        }
                    } else {
                        null_once(&mut out, &mut saw_null);
                    }
                }
            })?;
        }
        Column::Bool { data, present, .. } => {
            let mut seen = [false; 2];
            chain_frontier_blocks(chain, store, endpoint, &mut |frontier: &[u32]| {
                for &node in frontier {
                    if node != u32::MAX && present[node as usize] {
                        let b = usize::from(data[node as usize]);
                        if !std::mem::replace(&mut seen[b], true) {
                            out.push(Value::Bool(data[node as usize]));
                        }
                    } else {
                        null_once(&mut out, &mut saw_null);
                    }
                }
            })?;
        }
        _ => return None,
    }
    Some(Batch::single(Col::Gen(out)))
}

/// The frontier sibling of [`try_distinct_scan_multi`]: `RETURN DISTINCT b.a, b.b, …`
/// where `b` is a HOP-CHAIN endpoint. Pull the chain (cheap `Col::Nodes` columns — the
/// traversal is unavoidable, but NO per-hop property column is built), then key each
/// endpoint node straight off storage via [`ColKeyer`] (a 4-byte dict CODE, not a hashed
/// string) and clone an `Arc` only for a surviving tuple. This drops the two costs the
/// general path pays over the exploded frontier: materializing full `Arc<str>` property
/// columns (`eval_all`) and byte-keying decoded strings. Dedup is first-seen over the
/// batch's row order — the same order the general dedup sees — so it is byte-identical.
/// `None` unless every projected key is a plain property of the chain frontier backed by a
/// Num/Str/Bool/Dict column.
/// `RETURN DISTINCT x, x, …, x` where every projection item is the SAME property: the
/// distinct tuples are `{(v, …, v) : v ∈ distinct(x)}` in `x`'s first-seen order, i.e. the
/// single-column DISTINCT with its output column replicated. Route to the fast single-column
/// path (typed set / dict-code bitset) and clone the one result column, instead of the
/// composite byte-key that keys+clones the identical column N times. `None` unless the input
/// is a Project whose ≥2 items are all the identical `Prop` (the `b.city, b.city` shape the
/// fuzzer emits). Lineage-free (the caller gates on `!track`; DISTINCT collapses paths).
pub(super) fn try_distinct_identical_cols(
    input: &Plan,
    store: &Store,
    track: bool,
) -> Option<Batch> {
    let Plan::Project {
        input: chain,
        items,
    } = input
    else {
        return None;
    };
    if items.len() < 2 {
        return None;
    }
    let Expr::Prop { slot: s0, key: k0 } = &items[0].1 else {
        return None;
    };
    if !items
        .iter()
        .all(|(_, e)| matches!(e, Expr::Prop { slot, key } if slot == s0 && key == k0))
    {
        return None;
    }
    let single = Plan::Distinct {
        input: Box::new(Plan::Project {
            input: chain.clone(),
            items: vec![items[0].clone()],
        }),
    };
    let b = pull(&single, store, track).ok()?;
    let col = b.slots.into_iter().next()?;
    Some(Batch::of(vec![col; items.len()]))
}

#[cfg(test)]
thread_local! {
    /// How many `count(DISTINCT f(source.k0, endpoint.k1))` item 2732 answered from the distinct pairs.
    pub(crate) static PAIR_EXPR_DISTINCT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Item 2732: `count(DISTINCT f(a.k0, z.k1))` over a chain, where `f` reads exactly one property of the SOURCE
/// and one of the ENDPOINT and nothing else of either: `f` is a function of the pair of values, so its distinct
/// values over the rows are its values over the DISTINCT PAIRS — which item 2717's route computes without
/// enumerating a path (9,409 pairs from 720,000 rows at fanout 6). Evaluate `f` once per pair (the property reads
/// replaced by the pair's columns) and count the distinct non-NULL results under `group_key_into`, the key
/// `count(DISTINCT)` dedups by. The pairs are a subset of the rows' pairs, so `f` raises iff a row would make it.
/// `count(DISTINCT a.k + z.k)` over two hops keyed every row: 21 ms at fanout 6.
pub(super) fn try_pair_expr_distinct_count(
    input: &Plan,
    keys: &[(String, Expr)],
    aggs: &[Agg],
    store: &Store,
) -> Option<Batch> {
    let [agg] = aggs else {
        return None;
    };
    if !keys.is_empty() || agg.func != AggFn::Count || !agg.distinct {
        return None;
    }
    let arg = agg.arg.as_ref()?;
    let last = chain_pull_width(input)?.checked_sub(1)?;
    if last == 0 {
        return None;
    }
    // The one source key and the one endpoint key `f` reads.
    fn props(e: &Expr, out: &mut Vec<(usize, String)>) -> bool {
        match e {
            Expr::Prop { slot, key } => {
                out.push((*slot, key.clone()));
                true
            }
            Expr::Lit(_) | Expr::Param(_) => true,
            Expr::Compare { left, right, .. }
            | Expr::Arith { left, right, .. }
            | Expr::And(left, right)
            | Expr::Or(left, right)
            | Expr::Xor(left, right) => props(left, out) && props(right, out),
            Expr::Not(x) => props(x, out),
            Expr::IsNull { expr, .. } => props(expr, out),
            Expr::Call { args, .. } | Expr::List { items: args } => {
                args.iter().all(|a| props(a, out))
            }
            Expr::Case {
                branches,
                otherwise,
            } => {
                branches.iter().all(|(c, v)| props(c, out) && props(v, out))
                    && otherwise.as_deref().is_none_or(|o| props(o, out))
            }
            _ => false,
        }
    }
    let mut seen = Vec::new();
    if !props(arg, &mut seen) {
        return None;
    }
    let k0 = seen.iter().find(|(s, _)| *s == 0)?.1.clone();
    let k1 = seen.iter().find(|(s, _)| *s == last)?.1.clone();
    if seen
        .iter()
        .any(|(s, k)| !((*s == 0 && *k == k0) || (*s == last && *k == k1)))
        || k0.contains('.')
        || k1.contains('.')
    {
        return None;
    }
    fn sub(e: &Expr, last: usize, k0: &str, k1: &str) -> Expr {
        let r = |x: &Expr| Box::new(sub(x, last, k0, k1));
        match e {
            Expr::Prop { slot: 0, key } if key == k0 => Expr::Slot(0),
            Expr::Prop { slot, key } if *slot == last && key == k1 => Expr::Slot(1),
            Expr::Compare { op, left, right } => Expr::Compare {
                op: *op,
                left: r(left),
                right: r(right),
            },
            Expr::Arith { op, left, right } => Expr::Arith {
                op: *op,
                left: r(left),
                right: r(right),
            },
            Expr::And(l, x) => Expr::And(r(l), r(x)),
            Expr::Or(l, x) => Expr::Or(r(l), r(x)),
            Expr::Xor(l, x) => Expr::Xor(r(l), r(x)),
            Expr::Not(x) => Expr::Not(r(x)),
            Expr::IsNull { expr, negated } => Expr::IsNull {
                expr: r(expr),
                negated: *negated,
            },
            Expr::Call { name, args } => Expr::Call {
                name: name.clone(),
                args: args.iter().map(|a| sub(a, last, k0, k1)).collect(),
            },
            Expr::List { items } => Expr::List {
                items: items.iter().map(|a| sub(a, last, k0, k1)).collect(),
            },
            Expr::Case {
                branches,
                otherwise,
            } => Expr::Case {
                branches: branches
                    .iter()
                    .map(|(c, v)| (sub(c, last, k0, k1), sub(v, last, k0, k1)))
                    .collect(),
                otherwise: otherwise.as_deref().map(|o| Box::new(sub(o, last, k0, k1))),
            },
            other => other.clone(),
        }
    }
    let project = Plan::Project {
        input: Box::new(input.clone()),
        items: vec![
            (
                "p0".to_string(),
                Expr::Prop {
                    slot: 0,
                    key: k0.clone(),
                },
            ),
            (
                "p1".to_string(),
                Expr::Prop {
                    slot: last,
                    key: k1.clone(),
                },
            ),
        ],
    };
    let pairs = try_distinct_source_endpoint(&project, store)?;
    let col = eval(&sub(arg, last, &k0, &k1), store, &pairs).ok()?;
    let mut distinct: FnvSet<Vec<u8>> = FnvSet::default();
    let mut buf = Vec::new();
    for i in 0..col.len() {
        let v = col.value_at(i);
        if v.is_null() {
            continue;
        }
        buf.clear();
        value::group_key_into(&v, &mut buf);
        if !distinct.contains(buf.as_slice()) {
            distinct.insert(buf.clone());
        }
    }
    #[cfg(test)]
    PAIR_EXPR_DISTINCT.with(|c| c.set(c.get() + 1));
    Some(crate::exec::fastpath::scalar_num(distinct.len() as f64))
}

#[cfg(test)]
thread_local! {
    /// How many source-endpoint DISTINCTs item 2736's group bitsets answered.
    pub(crate) static SOURCE_ENDPOINT_BITS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Item 2736: the reachable `(group, node)` relation of a chain as per-node BITSETS of source groups (`words` u64 per
/// node), walked once — `seeded_endpoints`' arms (straight `Expand`s, endpoint-only `Filter`s) with a bitset in place
/// of a single seed set. Returns the bits and the reached nodes in first-reached order, or `None` where
/// `seeded_endpoints` would decline (and on a predicate that raises).
fn group_bits_walk(
    chain: &Plan,
    store: &Store,
    words: usize,
    seed_bits: &[u64],
    seed_nodes: &[u32],
) -> Option<(Vec<u64>, Vec<u32>)> {
    match chain {
        Plan::Scan { .. } | Plan::IndexSeek { .. } | Plan::RangeSeek { .. } => {
            Some((seed_bits.to_vec(), seed_nodes.to_vec()))
        }
        Plan::Expand {
            input,
            from,
            dir,
            edge_label,
            bind_edge: false,
            double_loops: false,
        } => {
            if *from != chain_pull_width(input)?.checked_sub(1)? {
                return None;
            }
            let (bits, nodes) = group_bits_walk(input, store, words, seed_bits, seed_nodes)?;
            let want = want_etypes(store, edge_label).ok()?;
            let mut next = vec![0u64; store.node_count() * words];
            let mut reached = vec![false; store.node_count()];
            let mut out = Vec::new();
            for &v in &nodes {
                let from_bits = &bits[v as usize * words..(v as usize + 1) * words];
                for_each_nbr(store, v, *dir, &want, false, |nbr, _| {
                    let i = nbr as usize;
                    if !std::mem::replace(&mut reached[i], true) {
                        out.push(nbr);
                    }
                    for (w, b) in next[i * words..(i + 1) * words].iter_mut().zip(from_bits) {
                        *w |= *b;
                    }
                });
            }
            Some((next, out))
        }
        Plan::Filter { input, pred } => {
            let endpoint = chain_pull_width(input)?.checked_sub(1)?;
            if !refs_only_slot(pred, endpoint) {
                return None;
            }
            let (bits, nodes) = group_bits_walk(input, store, words, seed_bits, seed_nodes)?;
            let rows = nodes.len();
            let mut cols: Vec<Col> = (0..endpoint)
                .map(|_| Col::Nodes(vec![0u32; rows]))
                .collect();
            cols.push(Col::Nodes(nodes));
            let batch = Batch::of(cols);
            let mask = eval_mask(pred, store, &batch).ok()?;
            let Col::Nodes(nodes) = batch.slot(endpoint) else {
                return None;
            };
            let kept = nodes
                .iter()
                .enumerate()
                .filter(|&(i, _)| mask.get(i) == Some(&Some(true)))
                .map(|(_, &v)| v)
                .collect();
            Some((bits, kept))
        }
        _ => None,
    }
}

/// Item 2736: the DISTINCT `(source key, endpoint key)` pairs from `group_bits_walk` — one pass instead of one walk per
/// source-key group. Rows come out group-major (the groups' first-seen order), endpoint keys in their first-seen order
/// over the reached endpoints: a deterministic order, and DISTINCT's row order is unspecified.
fn group_bits_pairs(
    chain: &Plan,
    store: &Store,
    groups: &[Vec<u32>],
    src_r: &ColKeyer,
    end_r: &ColKeyer,
    source_first: bool,
) -> Option<Batch> {
    let n = store.node_count();
    let words = groups.len().div_ceil(64).max(1);
    let mut seed_bits = vec![0u64; n * words];
    let mut seed_nodes = Vec::new();
    for (g, members) in groups.iter().enumerate() {
        for &s in members {
            seed_bits[s as usize * words + g / 64] |= 1u64 << (g % 64);
            seed_nodes.push(s);
        }
    }
    let (bits, ends) = group_bits_walk(chain, store, words, &seed_bits, &seed_nodes)?;
    // Endpoint keys by first-seen id; the pair set as one bit per (group, end key).
    let mut key_id: FnvMap<Vec<u8>, usize> = FnvMap::default();
    let mut end_vals: Vec<Value> = Vec::new();
    let mut end_id_of: Vec<usize> = Vec::with_capacity(ends.len());
    let mut buf = Vec::new();
    for &z in &ends {
        buf.clear();
        end_r.key_into(z as usize, &mut buf);
        let next = key_id.len();
        let id = *key_id.entry(buf.clone()).or_insert_with(|| {
            end_vals.push(end_r.value_at(z as usize));
            next
        });
        end_id_of.push(id);
    }
    let k2 = end_vals.len();
    let mut pair = vec![false; groups.len() * k2];
    for (&z, &e) in ends.iter().zip(&end_id_of) {
        let zb = &bits[z as usize * words..(z as usize + 1) * words];
        for (wi, &w) in zb.iter().enumerate() {
            let mut w = w;
            while w != 0 {
                let g = wi * 64 + w.trailing_zeros() as usize;
                pair[g * k2 + e] = true;
                w &= w - 1;
            }
        }
    }
    let (mut src_out, mut end_out) = (Vec::new(), Vec::new());
    for (g, members) in groups.iter().enumerate() {
        let sv = src_r.value_at(members[0] as usize);
        for (e, ev) in end_vals.iter().enumerate() {
            if pair[g * k2 + e] {
                src_out.push(sv.clone());
                end_out.push(ev.clone());
            }
        }
    }
    let (c0, c1) = if source_first {
        (src_out, end_out)
    } else {
        (end_out, src_out)
    };
    Some(Batch::of(vec![Col::Gen(c0), Col::Gen(c1)]))
}

#[cfg(test)]
thread_local! {
    /// How many DISTINCTs `try_distinct_source_endpoint` served (item 2717).
    pub(crate) static SOURCE_ENDPOINT_DISTINCT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Item 2717: the endpoint SET of `chain` walked from `seeds` (a subset of its leaf's ids), deduped at every
/// hop with a generation stamp — `distinct_chain_endpoints` seeded rather than scanned. Straight `Expand`s and
/// endpoint-only `Filter`s; anything else (a var-length hop — its trail budget — a bound edge) declines.
fn seeded_endpoints(
    chain: &Plan,
    store: &Store,
    seeds: &[u32],
    stamp: &mut [u32],
    gen: &mut u32,
) -> Option<Vec<u32>> {
    match chain {
        Plan::Scan { .. } | Plan::IndexSeek { .. } | Plan::RangeSeek { .. } => Some(seeds.to_vec()),
        Plan::Expand {
            input,
            from,
            dir,
            edge_label,
            bind_edge: false,
            double_loops: false,
        } => {
            if *from != chain_pull_width(input)?.checked_sub(1)? {
                return None;
            }
            let src = seeded_endpoints(input, store, seeds, stamp, gen)?;
            let want = want_etypes(store, edge_label).ok()?;
            *gen = gen.checked_add(1)?;
            let g = *gen;
            let mut out = Vec::new();
            for &s in &src {
                for_each_nbr(store, s, *dir, &want, false, |nbr, _| {
                    let cell = &mut stamp[nbr as usize];
                    if *cell != g {
                        *cell = g;
                        out.push(nbr);
                    }
                });
            }
            Some(out)
        }
        Plan::Filter { input, pred } => {
            let endpoint = chain_pull_width(input)?.checked_sub(1)?;
            if !refs_only_slot(pred, endpoint) {
                return None;
            }
            let eps = seeded_endpoints(input, store, seeds, stamp, gen)?;
            let rows = eps.len();
            let mut cols: Vec<Col> = (0..endpoint)
                .map(|_| Col::Nodes(vec![0u32; rows]))
                .collect();
            cols.push(Col::Nodes(eps));
            let batch = Batch::of(cols);
            // A predicate that RAISES declines, so the general path raises it.
            let mask = eval_mask(pred, store, &batch).ok()?;
            let Col::Nodes(eps) = batch.slot(endpoint) else {
                return None;
            };
            Some(
                eps.iter()
                    .enumerate()
                    .filter(|&(i, _)| mask.get(i) == Some(&Some(true)))
                    .map(|(_, &e)| e)
                    .collect(),
            )
        }
        _ => None,
    }
}

/// Item 2717: `DISTINCT <source>.k1, <endpoint>.k2` over a chain of two or more fixed hops — the pairs of a
/// SOURCE property and an ENDPOINT property — without enumerating a path. Sources are grouped by their `k1`
/// key; each group's endpoint SET is walked once, deduped per hop (`seeded_endpoints`); each distinct `k2` key
/// in it is one row with the group's `k1` value. Exact: a pair `(v1, v2)` is in the answer iff some source with
/// `k1 = v1` reaches some endpoint with `k2 = v2` by a complete path, which is what each group's reachable set
/// says; keys are `ColKeyer`'s, the composite route's (`try_distinct_frontier_multi`), so NULL and absent group
/// as DISTINCT groups them. Row order is the groups' first-seen order — DISTINCT order is unspecified.
/// `MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P) RETURN DISTINCT a.k, z.k` walked 4.3M paths: 99 ms at
/// fanout 6 for 9,409 rows.
pub(super) fn try_distinct_source_endpoint(input: &Plan, store: &Store) -> Option<Batch> {
    let Plan::Project {
        input: chain,
        items,
    } = input
    else {
        return None;
    };
    let [(_, Expr::Prop { slot: s0, key: k0 }), (_, Expr::Prop { slot: s1, key: k1 })] =
        items.as_slice()
    else {
        return None;
    };
    let endpoint = chain_pull_width(chain)?.checked_sub(1)?;
    if endpoint == 0 || fixed_hops(chain) < 2 || k0.contains('.') || k1.contains('.') {
        return None;
    }
    let source_first = match (*s0, *s1) {
        (0, e) if e == endpoint => true,
        (e, 0) if e == endpoint => false,
        _ => return None,
    };
    let (ks, ke) = if source_first { (k0, k1) } else { (k1, k0) };
    let src_r = ColKeyer::of(store.column(ks))?;
    let end_r = ColKeyer::of(store.column(ke))?;
    let seeds = frontier_ids(chain_leaf(chain), store)?;
    let mut group_ix: FnvMap<Vec<u8>, usize> = FnvMap::default();
    let mut groups: Vec<Vec<u32>> = Vec::new();
    let mut buf: Vec<u8> = Vec::new();
    for &s in &seeds {
        if s == u32::MAX {
            return None;
        }
        buf.clear();
        src_r.key_into(s as usize, &mut buf);
        let g = *group_ix.entry(buf.clone()).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[g].push(s);
    }
    // Item 2736: up to 256 groups, propagate a BITSET of the groups reaching each node, once, instead of one walk
    // per group (97 walks over most of the graph at fanout 8: 51 ms).
    if groups.len() <= 256 {
        if let Some(b) = group_bits_pairs(chain, store, &groups, &src_r, &end_r, source_first) {
            #[cfg(test)]
            {
                SOURCE_ENDPOINT_BITS.with(|c| c.set(c.get() + 1));
                SOURCE_ENDPOINT_DISTINCT.with(|c| c.set(c.get() + 1));
            }
            return Some(b);
        }
    }
    let mut stamp = vec![0u32; store.node_count()];
    let mut gen = 0u32;
    let (mut src_out, mut end_out) = (Vec::new(), Vec::new());
    let mut seen_end: FnvSet<Vec<u8>> = FnvSet::default();
    for g in &groups {
        let eps = seeded_endpoints(chain, store, g, &mut stamp, &mut gen)?;
        if eps.is_empty() {
            continue;
        }
        seen_end.clear();
        let sv = src_r.value_at(g[0] as usize);
        for &e in &eps {
            buf.clear();
            end_r.key_into(e as usize, &mut buf);
            if !seen_end.contains(buf.as_slice()) {
                seen_end.insert(buf.clone());
                src_out.push(sv.clone());
                end_out.push(end_r.value_at(e as usize));
            }
        }
    }
    #[cfg(test)]
    SOURCE_ENDPOINT_DISTINCT.with(|c| c.set(c.get() + 1));
    let (c0, c1) = if source_first {
        (src_out, end_out)
    } else {
        (end_out, src_out)
    };
    Some(Batch::of(vec![Col::Gen(c0), Col::Gen(c1)]))
}

pub(super) fn try_distinct_frontier_multi(input: &Plan, store: &Store) -> Option<Batch> {
    let Plan::Project {
        input: chain,
        items,
    } = input
    else {
        return None;
    };
    if items.is_empty() {
        return None;
    }
    let endpoint = chain_pull_width(chain)?.checked_sub(1)?;
    let mut readers: Vec<ColKeyer> = Vec::with_capacity(items.len());
    for (_, e) in items {
        let Expr::Prop { slot, key } = e else {
            return None;
        };
        if *slot != endpoint || key.contains('.') {
            return None; // must be a plain property of the chain frontier
        }
        readers.push(ColKeyer::of(store.column(key))?);
    }
    // A single non-DICT column is better served by the typed dedup after the (cheap) pull:
    // for a raw Str/Num the byte-key here loses to its `FnvSet<&str>` / f64-bits set. The
    // byte-key only pays off when it skips a Dict DECODE (a low-card code, 4 bytes) or when
    // a composite (multi-column) key is unavoidable anyway.
    if readers.len() == 1
        && !matches!(
            readers[0],
            ColKeyer::Dict { .. } | ColKeyer::Temporal { .. }
        )
    {
        return None;
    }
    // A pure Scan/Expand chain yields just the endpoint ids (no intermediate slots
    // materialized); a filtered chain is pulled once and its endpoint extracted.
    let frontier = chain_frontier(chain, store, endpoint)?;
    let frontier: &[u32] = &frontier;
    let ncol = readers.len();
    let mut outs: Vec<Vec<Value>> = vec![Vec::new(); ncol];
    // A hop endpoint repeats; building+hashing the composite key is the cost, so skip duplicate
    // NODES with a cheap bitset and key only each distinct node once. Order-preserving (first
    // occurrence drives insertion); `u32::MAX` (optional-unmatched) reads as all-Absent/all-NULL,
    // so it dedups against an all-absent real node identically.
    let mut seen_node = vec![false; store.node_count()];
    // TWO-column fast path WITH a high-card Str column: a FIXED `(KeyPart, KeyPart)` tuple — no
    // per-node heap alloc, and it BORROWS the Str cell's `&str` (no byte copy). That copy+alloc is
    // what makes a Str composite lose; for all-Num / Dict pairs the compact byte-key is smaller
    // than the enum tuple, so they keep it.
    if ncol == 2 && readers.iter().any(|r| matches!(r, ColKeyer::Str { .. })) {
        let (r0, r1) = (&readers[0], &readers[1]);
        let mut seen: FnvSet<(KeyPart, KeyPart)> = FnvSet::default();
        for &node in frontier {
            if node != u32::MAX && std::mem::replace(&mut seen_node[node as usize], true) {
                continue;
            }
            let key = if node == u32::MAX {
                (KeyPart::Absent, KeyPart::Absent)
            } else {
                let i = node as usize;
                (r0.key_part(i), r1.key_part(i))
            };
            if seen.insert(key) {
                for (c, r) in readers.iter().enumerate() {
                    outs[c].push(if node == u32::MAX {
                        Value::Null
                    } else {
                        r.value_at(node as usize)
                    });
                }
            }
        }
        return Some(Batch::of(outs.into_iter().map(Col::Gen).collect()));
    }
    // General N-column path: a byte-key tuple (`u32::MAX` → one all-NULL key per column).
    let mut seen: FnvSet<Vec<u8>> = FnvSet::default();
    let mut buf: Vec<u8> = Vec::new();
    for &node in frontier {
        if node != u32::MAX && std::mem::replace(&mut seen_node[node as usize], true) {
            continue;
        }
        buf.clear();
        if node == u32::MAX {
            buf.resize(readers.len(), 0);
        } else {
            for r in &readers {
                r.key_into(node as usize, &mut buf);
            }
        }
        if !seen.contains(buf.as_slice()) {
            seen.insert(buf.clone());
            for (c, r) in readers.iter().enumerate() {
                outs[c].push(if node == u32::MAX {
                    Value::Null
                } else {
                    r.value_at(node as usize)
                });
            }
        }
    }
    Some(Batch::of(outs.into_iter().map(Col::Gen).collect()))
}

/// One-pass predicate for the common `<prop> <cmp> <literal>` (either operand
/// order) over a node frontier: read the storage property per row and emit the
/// kept row indices, without building a full value column AND a full boolean mask
/// as intermediates. Every comparison goes through the value contract, so results
/// match the general path exactly: an absent property is NULL → UNKNOWN → dropped,
/// a NULL literal makes every comparison UNKNOWN → all dropped, and cross-type is
/// the contract's `equals`/`cmp_total`. `None` if the predicate is not this shape.
/// Fused `RETURN DISTINCT n.k` — a `Distinct` over a `Project(Scan, [one prop])` —
/// reading the storage column directly and deduping to just the distinct values
/// (first-seen order), so the 100k-row projected column is never materialized.
/// Absence is a distinct value (a present-null / missing prop → one `Null` row, as
/// grouping treats it). `None` unless the shape is exactly that over a `Num`/`Str`/
/// `Bool` column.
// A FILTERED SIBLING OF THIS FUNCTION WAS BUILT AND REJECTED (item 974) — it is 2.9x SLOWER.
//
// This fast path requires `Project { Scan }` with nothing between, so a `Filter` disqualifies it
// and the row falls to `distinct_batch`'s hash-per-row. Item 964 verified the planner reaches
// that shape for an ordinary predicate (`MATCH (n:P) WHERE n.dept > 'a' RETURN DISTINCT n.dept`
// → `Distinct { Project { Filter { Scan } } }`, 593.0 us against the unfiltered twin's 164) and
// specified the fix: accept `Filter { Scan }`, masking with `eval_mask` as
// `distinct_chain_endpoints`' own `Plan::Filter` arm already does.
//
// Built as a SEPARATE function so this one's body was not touched at all (E79 below: moving the
// `Dict` loop into a closure costs 1.7x, and item 957 rejected a change for regressing an
// untouched neighbour). The hazard both of those warn about never arrived; a different one did.
//
//     arm                            PRE        POST
//     WHERE PROPERTY_EXISTS … DISTINCT   571.4     1674.6 us    2.9x SLOWER
//     WHERE n.dept > 'a'      DISTINCT   585.3     1181.4       2.0x SLOWER
//
// WHY — and the per-step figures are an INFERENCE, corrected at item 975. What is MEASURED is
// the end-to-end pair above. The attribution below came from subtracting item 962's
// filter-and-scan arm (~277 us), which does NOT do this route's projection, so it is the same
// unverified-subtrahend defect item 963 withdrew — one item after recording it.
//
// MEASURED AT ITEM 976, by instrumenting the rejected sibling rather than inferring: on the
// `n.dept > 'a'` arm, `ids` ~95 us, `eval_mask` **~690 us** steady-state, dedup **~405 us**
// (1190 total, matching the 1194.7 the arm reports). The inferred ~1400 was about 2x high.
//
// TWO things are wrong with the replacement, not one:
//   * `eval_mask` ALONE (~690) exceeds the ENTIRE general route (~585). It reads the property
//     per row through the generic evaluator; the `Filter` OPERATOR has a vectorized path over
//     the typed column.
//   * the dedup is ~405, not the near-free dense-bitset pass it looks like — a per-row
//     `mask.get(row)` compare plus an id indirection loses the sequential locality that
//     `scan_visit` has.
//
// So the trade was a vectorized filter swapped for a generic one AND a sequential walk swapped
// for an indirected one, to save hashing that was not the cost.
//
// `distinct_chain_endpoints` uses the same `eval_mask`-over-`Col::Nodes` device and is right to:
// there the candidate set is a hop frontier that is already materialized and usually small. Over
// a whole-label scan it is 200,000 rows and the comparison is against a vectorized operator.
// **The device is not portable from a frontier to a scan**, which is what this attempt learned.
pub(super) fn try_distinct_scan_prop(input: &Plan, store: &Store) -> Option<Batch> {
    let Plan::Project { input: scan, items } = input else {
        return None;
    };
    let [(_, Expr::Prop { slot: 0, key })] = items.as_slice() else {
        return None;
    };
    let Plan::Scan { label } = scan.as_ref() else {
        return None;
    };
    let mut out: Vec<Value> = Vec::new();
    let mut saw_null = false;
    match store.column(key)? {
        Column::Str { data, present, .. } => {
            let mut seen: FnvSet<&str> = FnvSet::default();
            scan_visit(store, label, |i| {
                if present[i] {
                    if seen.insert(data[i].as_ref()) {
                        out.push(Value::Str(data[i].clone()));
                    }
                } else if !saw_null {
                    saw_null = true;
                    out.push(Value::Null);
                }
            });
        }
        Column::Dict {
            dict,
            codes,
            present,
            ..
        } => {
            // First-seen order is preserved by pushing when a code is first observed
            // during the scan (NOT dict order, which can differ from scan order under
            // deletes / a label subset).
            let mut seen = vec![false; dict.len()];
            // The whole-graph case runs the loop HERE rather than through `scan_visit`.
            // Not a style choice: with the body in a closure the compiler keeps neither the
            // `seen` bitset nor the bounds checks in hand, and `RETURN DISTINCT n.dept` over
            // 100k nodes measured 148.1us against 85.8us for the identical loop written out
            // (E79). Two tidier fixes were tried on `scan_visit` itself and REJECTED:
            // rewriting its `for_each(&mut f)` as plain loops changed nothing (164.0us), and
            // `#[inline(always)]` on it made `count(DISTINCT n.dept)` WORSE, 80.6us to
            // ~148us. Only the local loop moves it, so only the local loop is here, and only
            // on the `Dict` arm, which is the one measured.
            let n = store.node_count();
            let whole = store.live_node_count() == n
                && label
                    .as_ref()
                    .is_none_or(|l| store.nodes_with_label(l).len() == n);
            if whole {
                for i in 0..n {
                    if present[i] {
                        let c = codes[i] as usize;
                        if !std::mem::replace(&mut seen[c], true) {
                            out.push(Value::Str(dict[c].clone()));
                        }
                    } else if !saw_null {
                        saw_null = true;
                        out.push(Value::Null);
                    }
                }
            } else {
                scan_visit(store, label, |i| {
                    if present[i] {
                        let c = codes[i] as usize;
                        if !std::mem::replace(&mut seen[c], true) {
                            out.push(Value::Str(dict[c].clone()));
                        }
                    } else if !saw_null {
                        saw_null = true;
                        out.push(Value::Null);
                    }
                });
            }
        }
        Column::Num { data, present, .. } => {
            // Low-card integer fast path: recover the distinct values from a bitset
            // (ascending) instead of hashing every cell. DISTINCT output order is
            // unspecified (compared as a set), so ascending is fine; a NULL is still
            // emitted once if any cell is absent.
            if let Some((lo, bits, saw_absent)) = low_card_int_bitset(store, label, data, present) {
                if saw_absent {
                    out.push(Value::Null);
                }
                for (k, &set) in bits.iter().enumerate() {
                    if set {
                        out.push(Value::Num(lo + k as f64));
                    }
                }
            } else {
                let mut seen: FnvSet<u64> = FnvSet::default();
                scan_visit(store, label, |i| {
                    if present[i] {
                        if seen.insert(value::num_group_bits(data[i])) {
                            out.push(Value::Num(data[i]));
                        }
                    } else if !saw_null {
                        saw_null = true;
                        out.push(Value::Null);
                    }
                });
            }
        }
        Column::Bool { data, present, .. } => {
            // Same local whole-graph loop as the `Dict` arm above, and for the same reason:
            // 141.8us to 66.8us, a 2.12x, on a two-valued column over 100k nodes (E80).
            //
            // The `Str` and `Num` arms deliberately do NOT have it. Measured, they gain
            // 1.05-1.07x, which is inside this repo's noise floor, and a version that put
            // the loop in all four arms through a macro made the `Dict` arm 1.14x WORSE
            // (83.6us to 95.3us) — four textual copies of the body inflate the function
            // enough to cost the arm that was already fast. Only the arms that measured a
            // win have it.
            let mut seen = [false; 2];
            let n = store.node_count();
            let whole = store.live_node_count() == n
                && label
                    .as_ref()
                    .is_none_or(|l| store.nodes_with_label(l).len() == n);
            if whole {
                for i in 0..n {
                    if present[i] {
                        let b = data[i];
                        if !std::mem::replace(&mut seen[usize::from(b)], true) {
                            out.push(Value::Bool(b));
                        }
                    } else if !saw_null {
                        saw_null = true;
                        out.push(Value::Null);
                    }
                }
            } else {
                scan_visit(store, label, |i| {
                    if present[i] {
                        let b = data[i];
                        if !std::mem::replace(&mut seen[usize::from(b)], true) {
                            out.push(Value::Bool(b));
                        }
                    } else if !saw_null {
                        saw_null = true;
                        out.push(Value::Null);
                    }
                });
            }
        }
        // A DATE column keys on its epoch-day count (item 855). Without this arm a Date fell
        // through to `try_distinct_scan_multi`, whose `ColKeyer` builds a BYTE key per row — and
        // item 854 then made the Gremlin spelling of the same shape faster than the GQL one,
        // which is how this was found rather than guessed:
        //
        // ```text
        //   RETURN DISTINCT p.hired   gql 2344us   gremlin 748us   the GQL form 3.1x SLOWER
        //   RETURN DISTINCT p.score   gql  414us                   the Num arm, for scale
        // ```
        //
        // `days` is in bijection with the rendering `group_key` keys a temporal by (items
        // 843/847/848), so the classes are the general path's. First-seen order is preserved by
        // pushing on insert, exactly as the `Str` and `Num` arms do.
        //
        // The NULL handling is this path's own and not the Gremlin one's: GQL `DISTINCT p.k`
        // treats an absent property as a NULL VALUE and emits it once, where `values(k).dedup()`
        // drops the row. That is the `saw_null` branch every arm here carries.
        // `Date` KEEPS ITS OWN ARM, narrower than the general one below. Generalizing it to the
        // `(i64, u32, i16)` tuple cost this column **813.5 -> 1633.4 us**, 2.0x, measured by the
        // probe's own control row — a 14-byte hash key where 4 bytes carry the whole value. The
        // controls are there to catch exactly this, and they did.
        Column::Temporal {
            kind: crate::temporal::TemporalKind::Date,
            data,
            present,
            ..
        } => {
            let mut seen: FnvSet<i32> = FnvSet::default();

            scan_visit(store, label, |i| {
                if present[i] {
                    if let crate::temporal::Temporal::Date(d) = data[i] {
                        if seen.insert(d.days) {
                            out.push(Value::Temporal(data[i]));
                        }
                    }
                } else if !saw_null {
                    saw_null = true;
                    out.push(Value::Null);
                }
            });
        }
        Column::Temporal {
            kind,
            data,
            present,
            ..
        } if temporal_kind_keyable(*kind) => {
            let mut seen: FnvSet<(i64, u32, i16)> = FnvSet::default();

            scan_visit(store, label, |i| {
                if present[i] {
                    if let Some(k) = temporal_struct_key(data[i]) {
                        if seen.insert(k) {
                            out.push(Value::Temporal(data[i]));
                        }
                    }
                } else if !saw_null {
                    saw_null = true;
                    out.push(Value::Null);
                }
            });
        }
        _ => return None, // other Temporal kinds / Gen → the general Distinct path
    }
    Some(Batch::of(vec![Col::Gen(out)]))
}

/// Row indices of the first occurrence of each distinct value in a SINGLE-column
/// batch, keyed by the raw value (`&str`, f64 group bits, or a dense id) rather
/// than a serialized byte key — the common `RETURN DISTINCT n.k` shape. `None` for
/// a multi-column batch or a `Gen` column (which may hold nulls/mixed types, where
/// the grouping-byte key is needed). First-seen order preserved.
fn try_distinct_typed(batch: &Batch) -> Option<Vec<usize>> {
    let [col] = batch.slots.as_slice() else {
        return None;
    };
    let mut keep = Vec::new();
    match col {
        Col::Str(v) => {
            let mut seen: FnvSet<&str> = FnvSet::default();
            for (i, s) in v.iter().enumerate() {
                if seen.insert(s.as_ref()) {
                    keep.push(i);
                }
            }
        }
        Col::Num(v) => {
            // f64 group bits collapse NaN payloads and signed zero, matching the
            // grouping contract.
            let mut seen: FnvSet<u64> = FnvSet::default();
            for (i, &x) in v.iter().enumerate() {
                if seen.insert(value::num_group_bits(x)) {
                    keep.push(i);
                }
            }
        }
        Col::Nodes(v) | Col::Edges(v) => {
            // A bit per dense id rather than a hash per row — the same change item 83 made to
            // `dedup`'s typed path, which was 15.58ns a row and became 4.77ns. This arm had
            // the identical `FnvSet<u32>`, so a whole-row `DISTINCT` over one element column
            // was paying a hash the ids make unnecessary. (The `Bool` arm below has always
            // used a dense `[bool; 2]`; this is that idea at element width.)
            let mut seen = SeenIds::default();
            for (i, &id) in v.iter().enumerate() {
                if seen.insert(id) {
                    keep.push(i);
                }
            }
        }
        Col::Bool(v) => {
            let mut seen = [false; 2];
            for (i, &b) in v.iter().enumerate() {
                if !std::mem::replace(&mut seen[usize::from(b)], true) {
                    keep.push(i);
                }
            }
        }
        Col::Gen(_) => return None, // nulls / mixed types → the grouping-byte key
    }
    Some(keep)
}
