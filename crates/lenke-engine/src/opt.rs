//! The rewrite-rule optimizer: meaning-preserving `Plan -> Plan` transforms on
//! the neutral IR. This is the point of having one IR — a rule is written ONCE
//! and fires on plans from either front-end (GQL or Gremlin), because by the time
//! it runs the plan no longer knows which language produced it.
//!
//! Each rule is a pure function that either rewrites a node or leaves it. The
//! [`optimize`] driver rewrites children first (bottom-up), applies the local
//! rules, and repeats to a fixpoint. Every rule is tested two ways: the result
//! ROWS are unchanged (run original vs optimized, compare as bags) and the plan
//! SHAPE changed as intended.

use crate::ir::{Agg, AggFn, CompareOp, ElemKind, Expr, Plan, SortKey};
use crate::store::Store;
use crate::value::Value;

/// Frontier width of a PURE Scan/Expand chain — `Some(width)` when `plan` is only
/// seeds and expands (so every one of its slots is a bound node/edge element), else
/// `None`. Mirrors `exec::chain_width`; kept here so the optimizer can prove "every
/// slot is an element" without reaching into exec. A `bind_edge` Expand appends two
/// slots (edge then node); anything else (Filter/Project/Aggregate/…) is not a pure
/// chain, so a slot there might be a projected scalar — hence `None`.
fn pure_chain_width(plan: &Plan) -> Option<usize> {
    match plan {
        Plan::Scan { .. } | Plan::IndexSeek { .. } | Plan::RangeSeek { .. } => Some(1),
        Plan::Expand {
            input, bind_edge, ..
        } => Some(pure_chain_width(input)? + if *bind_edge { 2 } else { 1 }),
        _ => None,
    }
}

/// What the planner may know about the store's PHYSICAL indexes, so a seed rule can
/// prefer a conjunct backed by a real index over one that would only scan. Kept
/// abstract (not `&Store`) so the optimizer stays a pure `Plan -> Plan` transform and
/// so callers with no store (plan-shape tests) can pass [`NoIndexes`].
/// A seek only pays when the predicate actually SHRINKS the pool. E64 and E65 measured
/// where that turns over: a scan costs 1.88 ns per node scanned and a seek 12.2 ns per
/// row returned, both flat in selectivity, so a seek stops being worth it at
/// 1.88/12.2 = 15.4% of the graph.
///
/// Two rules consult this — whether to REVERSE a pattern onto its far-side predicate,
/// and whether to seed a `RangeSeek` at all — because it is the same question both
/// times: is an index cheaper than a scan here?
///
/// Above this, reversing is a measured REGRESSION rather than a smaller win —
/// `b.age > -1` (matching everything) went 788us to 3805us when orientation fired on
/// it, because the reversal buys nothing and still pays a residual label check above
/// the hop, which defeats the `count(*)` degree-sum shortcut.
const SEEK_MAX_FRACTION: f64 = 0.154;

/// [`SEEK_MAX_FRACTION`] for reversing a pattern whose START node has a filter of its own (item 3772).
/// That filter can shrink the forward walk to nothing, and the planner has no estimate for it, so the
/// far end has to be nearly unique before the reversal is safe. 100,000 `A` and 100,000 `B` nodes,
/// 1 / 3 / 10 edges a node, `(a:A)-[:T]->(b:B)`, projecting, forward -> reversed, in µs:
///
/// ```text
///   far end   a.v <> 7 (99.9%)                      a.v < 1 (0.1%)
///    0.05%    858->9   1835->17   5922->44          81->7     82->11    86->25
///    0.5%     903->89  1951->162  6365->369         81->71    84->112   87->148
///    2.5%     1023->398 2290->602 7580->1340        81->313   84->350   89->533
///   15%       1770->2252 4505->3529 15370->11896    83->1744  88->2018  99->3106
/// ```
///
/// At 0.5% the worst row loses 1.7x; at 2.5% it loses 6x, and at 15%, 31x.
const FILTERED_START_MAX_FRACTION: f64 = 0.005;

/// The same ceiling for a column whose SCAN is cheap (dictionary-encoded: a `u32` code
/// compare). Item 407's curves, 200,000 nodes over 100 distinct values, the same query against
/// stores differing only in whether the range index exists:
///
/// ```text
///   selectivity   dict seek/scan      numeric seek/scan
///          1%          0.35                 0.07
///          2%          0.61                 0.15
///          4%          1.12  <- loses       0.28
///          8%          2.15  <- loses       0.55
///         15%          4.00  <- loses       0.98  <- break-even, as tuned
/// ```
///
/// So the dict break-even is ~3% where the numeric one is ~15%. Seeding the 3-15% band on a
/// dict column cost up to 4.00x, which is what `STARTS WITH`'s neighbouring range spelling was
/// paying when `seedspell_401` flagged it.
const SEEK_MAX_FRACTION_CHEAP_SCAN: f64 = 0.031;

/// Break-even for an INDEXED seek on a `Column::Bool` (item 997).
///
/// Item 949 flagged that `scan_is_cheap` does not recognise `Column::Bool` and left it open; this
/// is the curve it was missing. `seekcross_948 INDEXED=1`, 200,000 nodes, min of 9, scattered
/// true rows:
///
/// ```text
///    3%  0.61x seek     6%  1.18x FILTER    12%  2.23x FILTER
///    4%  0.81x seek     8%  1.54x FILTER    15%  2.76x FILTER
///    5%  0.99x tie     10%  1.87x FILTER
/// ```
///
/// Break-even is **5%** while [`SEEK_MAX_FRACTION`] admits to 15.4%, so the whole 5-15% band was
/// seeded at up to **2.76x** the scan it replaced.
///
/// A THIRD constant rather than reusing [`SEEK_MAX_FRACTION_CHEAP_SCAN`], and the curve says why:
/// at 0.031 the gate would decline the 3.1-5% band where the seek still WINS (0.61x at 3%,
/// 0.81x at 4%), trading a 2.76x loss for a 1.6x one. The dict break-even is ~3% and the bool
/// break-even is ~5%; they are different columns with different scan costs and the same
/// measurement discipline gives them different numbers.
const SEEK_MAX_FRACTION_BOOL: f64 = 0.05;

/// Break-even for an INTERVAL seek — two bounds on one key — against the TWO-conjunct vectorized
/// filter it replaces (item 1026).
///
/// A FOURTH constant, and the curve is why it cannot be [`SEEK_MAX_FRACTION`]: that 15.4% was
/// measured for a ONE-sided seek against a one-conjunct scan, and an interval both competes with a
/// different scan and materializes the interval's ids. 200,000 rows, `age = i % 1000`, interval
/// seek against the filter the same query gets without this rung:
///
/// ```text
///   width   fraction   filter      interval     ratio
///       1      0.1%    222.4 us       3.9 us    57x   better
///       2      0.2%    226.3          7.2       31x
///       5      0.5%    235.5         16.7       14x
///      10      1.0%    247.6         32.6      7.6x
///      20      2.0%    275.6         64.4      4.3x
///      50      5.0%    358.2        160.1      2.2x
///     100     10.0%     94.1        319.0      3.4x   WORSE
/// ```
///
/// Set at 5%, the widest point measured to win, rather than extrapolating to the crossover: the
/// filter column is NOT monotone above 5% (94.1 us at 10% against 358.2 at 5%, so some other path
/// serves the wider shapes), and a threshold placed inside an unexplained region is a threshold
/// nobody can defend. The 5-15% band is left to the filter deliberately.
///
/// This also fixes a regression the first attempt shipped: `spelling_probe`'s "range AND" group
/// (`30 <= age < 40`, a 10% interval) went 0.047 -> 0.142 ms under `SEEK_MAX_FRACTION`, which is
/// the 3.4x row above.
const INTERVAL_SEEK_MAX_FRACTION: f64 = 0.05;

/// The selectivity ceiling above which an indexed seek loses to the scan it replaces.
///
/// Shared by both callers deliberately: the cap was computed inline in TWO places, which is one
/// rule in two locations — the shape `pushable`'s warning names, where a change to either drifts
/// silently from the other.
fn seek_cap(idx: &dyn IndexOracle, key: &str) -> f64 {
    if idx.scan_is_cheap(key) {
        SEEK_MAX_FRACTION_CHEAP_SCAN
    } else if idx.column_is_bool(key) {
        SEEK_MAX_FRACTION_BOOL
    } else {
        SEEK_MAX_FRACTION
    }
}

/// Break-even for the NO-INDEX degraded seek against the `Filter(Scan)` it replaces (item 988).
///
/// A DIFFERENT pair of routes from [`SEEK_MAX_FRACTION`], and deliberately not spelled as a reuse
/// of it. That constant prices a hash-index seek against a scan; this one prices the typed column
/// scan `index_seek_ids` degrades to, whose cost is the id list it materializes and then gathers.
///
/// Measured at 200,000 nodes, min of 9, over a bool column whose true rows are scattered
/// (`seekcross_948`, `FRACS=1,2,3,4,5,6,8,12`):
///
/// ```text
///   true%     1      3      5      6      8     12
///   seek/filter   0.83x  0.89x  0.95x  0.98x  1.04x  1.15x
/// ```
///
/// The seek arm climbs with the match count while the filter arm is flat — 160 to 167 us across
/// a 50x change in selectivity — so they cross at ~6-7%.
///
/// This REPLACES a rule that seeded unconditionally on one point, E75's *"194.7us on a
/// 20%-selectivity key against 291.7us for the `Filter(Scan)`"*. That same row now reads
/// 236.2/168.1 — the filter arm nearly halved while the seek arm did not improve, so the point
/// that justified seeding now argues against it.
const UNINDEXED_SEEK_MAX_FRACTION: f64 = 0.06;

pub trait IndexOracle {
    /// A hash index exists on the exact (possibly dotted) property path `key`.
    fn has_hash_index(&self, key: &str) -> bool;
    /// A range index exists on property `key`.
    fn has_range_index(&self, key: &str) -> bool;

    /// Is a SCAN of `key` unusually cheap (a dictionary-encoded column, compared as `u32`
    /// codes)? Oracles with no store behind them say no and keep the default threshold.
    fn scan_is_cheap(&self, _key: &str) -> bool {
        false
    }

    /// How many live nodes the store holds, when the oracle knows. `None` from an
    /// oracle with no store behind it, which then takes the planner's existing
    /// behaviour rather than a size-dependent one.
    fn live_nodes(&self) -> Option<usize> {
        None
    }

    /// Roughly what FRACTION of the graph `key <op> value` selects, or `None` when
    /// that cannot be answered cheaply (no index, or the answer is "a lot").
    ///
    /// Only orientation asks, and only to avoid a rewrite that is a win on a
    /// selective predicate and a LOSS on an unselective one. Defaults to `None`, so
    /// an oracle that cannot answer simply declines the rewrite.
    fn seed_fraction(&self, _key: &str, _op: crate::ir::CompareOp, _value: &Value) -> Option<f64> {
        None
    }

    /// What fraction of the graph an INTERVAL on `key` selects, or `None` when the oracle cannot
    /// say (item 1026).
    ///
    /// Separate from [`IndexOracle::seed_fraction`] because an interval's selectivity is the
    /// INTERSECTION of its bounds and that is not derivable from the two per-bound answers: on a
    /// wide-ranging key `>= lo` and `< hi` are each ~50% and both decline, while their conjunction
    /// can be eleven rows of 100,000 (items 1024/1025). Defaults to `None`, so a store-less oracle
    /// plans exactly as before.
    fn interval_fraction(
        &self,
        _key: &str,
        _lo: (crate::ir::CompareOp, &Value),
        _hi: (crate::ir::CompareOp, &Value),
    ) -> Option<f64> {
        None
    }

    /// Is `key` a `Column::Bool`? Its INDEXED seek breaks even at a lower selectivity than a
    /// general column's, for the same reason a dictionary column's does — the scan it competes
    /// against is cheaper (item 997). Oracles with no store behind them say no.
    fn column_is_bool(&self, _key: &str) -> bool {
        false
    }

    /// What fraction of the graph `key = value` selects when there is NO hash index, or `None`
    /// when the oracle cannot say — in which case the caller keeps its existing behaviour.
    ///
    /// A separate question from [`IndexOracle::seed_fraction`], which prices the INDEXED seek and
    /// answers `None` here because it has no bucket to measure. Defaults to `None`, so a
    /// store-less oracle plans exactly as before.
    fn unindexed_eq_fraction(&self, _key: &str, _value: &Value) -> Option<f64> {
        None
    }
}

/// The "no physical indexes" oracle: every seed becomes a scan-fallback seek, which
/// is exactly the behavior before the optimizer could see indexes. Used by the
/// store-less [`optimize`] and by plan-shape tests.
pub struct NoIndexes;
impl IndexOracle for NoIndexes {
    fn has_hash_index(&self, _key: &str) -> bool {
        false
    }
    fn has_range_index(&self, _key: &str) -> bool {
        false
    }
}

impl IndexOracle for crate::store::Store {
    fn live_nodes(&self) -> Option<usize> {
        Some(self.live_node_count())
    }

    fn seed_fraction(&self, key: &str, op: crate::ir::CompareOp, value: &Value) -> Option<f64> {
        let live = self.live_node_count();
        if live == 0 {
            return None;
        }
        // Ask only up to the threshold the caller cares about, so an unselective
        // predicate costs a bounded probe instead of a full index walk.
        let cap = (live as f64 * SEEK_MAX_FRACTION).ceil() as usize;
        let n = match op {
            crate::ir::CompareOp::Eq => self.index_bucket_len(key, value)?,
            crate::ir::CompareOp::Lt
            | crate::ir::CompareOp::Le
            | crate::ir::CompareOp::Gt
            | crate::ir::CompareOp::Ge => self.range_count_capped(key, op, value, cap)?,
            crate::ir::CompareOp::Ne => return None,
        };
        Some(n as f64 / live as f64)
    }

    fn has_hash_index(&self, key: &str) -> bool {
        Store::has_hash_index(self, key)
    }
    fn has_range_index(&self, key: &str) -> bool {
        Store::has_range_index(self, key)
    }
    fn scan_is_cheap(&self, key: &str) -> bool {
        Store::scan_is_cheap(self, key)
    }

    fn unindexed_eq_fraction(&self, key: &str, value: &Value) -> Option<f64> {
        self.bool_eq_fraction(key, value)
    }

    fn column_is_bool(&self, key: &str) -> bool {
        matches!(self.column(key), Some(crate::store::Column::Bool { .. }))
    }

    fn interval_fraction(
        &self,
        key: &str,
        lo: (crate::ir::CompareOp, &Value),
        hi: (crate::ir::CompareOp, &Value),
    ) -> Option<f64> {
        let live = self.live_node_count();
        if live == 0 {
            return None;
        }
        // Capped at the same threshold the caller compares against, so an unselective interval
        // costs a bounded walk rather than a full one.
        let cap = (live as f64 * SEEK_MAX_FRACTION).ceil() as usize;

        Some(self.range_count_in_capped(key, lo, hi, cap)? as f64 / live as f64)
    }
}

/// Apply the rule set to a fixpoint, blind to any physical indexes — a seedable
/// predicate becomes a scan-fallback `IndexSeek`/`RangeSeek`. For index-aware
/// planning (which conjunct of a multi-predicate filter to seed), use
/// [`optimize_indexed`] with the store.
#[must_use]
pub fn optimize(plan: Plan) -> Plan {
    optimize_indexed(plan, &NoIndexes)
}

/// Apply the rule set to a fixpoint, letting `idx` steer index-sensitive rules (the
/// multi-predicate seed picks a conjunct backed by a real index when one exists —
/// otherwise it still seeds one conjunct onto the typed-scan fast path, since a
/// blind seek scans anyway). Bounded so a misbehaving rule cannot spin.
#[must_use]
pub fn optimize_indexed(plan: Plan, idx: &dyn IndexOracle) -> Plan {
    // Orientation runs BETWEEN two fixpoints, and both halves matter.
    //
    // AFTER the first: it needs the plan tidied. A pattern written `(a:L)-[:T]->(b:M)`
    // arrives as two stacked `Filter`s, which the local rules merge into one `And` —
    // and the orientation matcher wants a single filter over the hop. Running first
    // meant the labelled form (the idiomatic one) never matched at all.
    //
    // BEFORE a second: the reversal produces a fresh `Filter <- Scan` seed, and it is
    // the ordinary seeding rule that turns that into a `RangeSeek`. Without the
    // re-run the reversal saves the post-filter but still scans.
    //
    // It is also a whole-tree pass rather than a local rule, because renaming slots
    // requires seeing a pattern together with everything that reads it.
    let plan = fixpoint(plan, idx);
    let plan = match orient_eligible(&plan, idx) {
        Some(far) => fixpoint(orient_apply(plan, far).0, idx),
        None => plan,
    };
    let plan = drop_unread_group_binds(plan);
    let plan = drop_inert_path_records(plan, idx);
    set_path_need(plan)
}

thread_local! {
    // Set only while `drop_inert_path_records` re-runs the fixpoint over a plan that reads no path.
    static PATH_RECORDS_INERT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Item 2659: a `PathRecord` only WRITES the lineage's step-history, yet `needs_lineage` counts it
/// as a reader (it must — a recorded step is useless untracked), so a plan whose only path READER
/// was rewritten away still tracks lineage for records nobody reads. Gremlin `out()x3.path().count()`
/// is that plan once the count-blind rule has peeled the `path()` projection: a `PathRecord` per
/// hop, no reader, and wasm ran out of memory at fanout 6 (3.29 GB) carrying the lineage. A record
/// also hides the chain from every streamed and frontier route, none of which knows the node.
///
/// So: re-run the fixpoint with the drop rule armed, and keep the result ONLY if it no longer needs
/// lineage at all — then no `Expr::Path`, `tree()`, `otherV` or other reader is left, and the records
/// were pure writes (`pull` / `pull_body` skip a record without a lineage). Otherwise the original
/// plan stands. Runs only for a plan that tracks lineage, which every `PathRecord` forces.
fn drop_inert_path_records(plan: Plan, idx: &dyn IndexOracle) -> Plan {
    use crate::exec::render::needs_lineage;
    if !needs_lineage(&plan) {
        return plan;
    }
    PATH_RECORDS_INERT.with(|c| c.set(true));
    let stripped = fixpoint(plan.clone(), idx);
    PATH_RECORDS_INERT.with(|c| c.set(false));
    if needs_lineage(&stripped) {
        plan
    } else {
        stripped
    }
}

/// A quantified subpath group appends one per-rep LIST column per inner variable it binds
/// (`group_binds`). Building those lists is the group executor's whole extra cost over a plain
/// var-length hop — measured on a 50,000-node degree-3 fixture, 599,998 rows: projecting a
/// literal over `((a)-[:R]->(b)){1,2}` took 82.3ms against 13.6ms for the same projection over
/// `(x)-[:R]->{1,2}(y)`, so the lists are **68.7ms** of it. When nothing reads them that is
/// paid for nothing, and with them gone a single-hop group IS a var-length hop, which also
/// unlocks the counting and frontier fast paths the group executor has none of (a bare
/// `count(*)` over a group went 64,655us -> 606us).
///
/// Conservative by construction, because the failure direction is asymmetric: dropping a
/// binding something reads is a WRONG ANSWER, whereas declining costs only time. So this walks
/// down from the root through a SHORT whitelist, accumulating the highest slot any expression
/// above reads via [`max_slot`] (itself exhaustive over `Expr`, and it already reports
/// `usize::MAX` for a path read and `outer_width - 1` for a correlated subquery), and rewrites
/// only when every one of the group's slots is above that high-water mark. Anything it does not
/// recognise stops the walk.
///
/// `Distinct` and `OrderPage` are deliberately NOT in the whitelist even though they are
/// harmless-looking: `Distinct` dedups on every column, so it reads the group lists whether or
/// not an expression names them, and a page below the output would carry them into the result.
fn drop_unread_group_binds(plan: Plan) -> Plan {
    fn expr_max<'a>(es: impl Iterator<Item = &'a Expr>) -> Option<usize> {
        es.fold(None, |acc, e| match (acc, max_slot(e)) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        })
    }
    /// `read_above` is the highest slot index any expression ABOVE `p` reads.
    fn go(p: Plan, read_above: Option<usize>) -> Plan {
        match p {
            Plan::RepeatGroup {
                input,
                from,
                dir,
                edge_label,
                min,
                max,
                mode,
                endpoint_slot,
                group_binds,
                k,
                path_need,
                per_rep_pred,
            } => {
                let unread = !group_binds.is_empty()
                    && group_binds
                        .iter()
                        .all(|&(_, slot)| read_above.is_none_or(|hi| hi < slot));
                if !unread {
                    return Plan::RepeatGroup {
                        input,
                        from,
                        dir,
                        edge_label,
                        min,
                        max,
                        mode,
                        endpoint_slot,
                        group_binds,
                        k,
                        path_need,
                        per_rep_pred,
                    };
                }
                // `k == 1` is required to flatten, and not incidentally: a multi-hop unit
                // emits only at rep BOUNDARIES where a var-length hop emits at every hop, and
                // the equivalent bounds would be `min * k ..= max * k` rather than
                // `min ..= max` — two separate ways the row count would change. Both shapes
                // still get the LISTS dropped, which is the larger cost.
                //
                // A `per_rep_pred` USED to block this too. It does not have to, and the reason
                // is a coincidence of two definitions (item 570). `rep_pred_ok` builds the
                // rep's mini-scope as node `2p` / edge `2p+1`, so at `k == 1` slot 2 is the
                // hop TARGET — and `VarLength::body_filter` is documented as "a predicate on
                // the HOP TARGET, applied at each landing past the source; a target that fails
                // is PRUNED". At `k == 1` the per-rep check fires at `len > 0 &&
                // len.is_multiple_of(1)`, which is every landing past the source. Same
                // predicate, same points, same prune — so a per-rep predicate that reads
                // NOTHING BUT slot 2 is a body filter spelled differently.
                //
                // `refs_only_slot` is what makes that safe: slot 0 is the rep's own source,
                // slot 1 its edge and slot `2k+1` the path source, and a predicate touching
                // any of them is NOT a function of the landing node alone. It is exhaustive
                // over `Expr` with no catch-all, so a new variant cannot slip through as true.
                // TRAIL/WALK ONLY, and this is the condition the rewrite fuzzer added. In
                // SIMPLE mode a hop back to the start is a `Close` step, which emits WITHOUT
                // going through `varlen_enter` — so the walker gates it with an explicit
                // second `rep_pred_ok` call and has NO body-filter twin there, because a body
                // filter was Gremlin-only and Gremlin never sets Simple. Flattening a Simple
                // per-rep predicate onto `body_filter` therefore emits a closing path whose
                // landing the predicate forbids: item 242's wrong answer through a new door,
                // caught by `optimizing_preserves_rows_*` at seed 19386 before it could ship.
                //
                // ACYCLIC never reaches `Close` and would be safe, but the algebraic count
                // declines for it anyway, so admitting it would buy only the cheaper
                // evaluator on an unmeasured shape. Left out deliberately.
                let flat_body = match &per_rep_pred {
                    None => Some(None),
                    Some(p)
                        if matches!(
                            mode,
                            crate::ir::PathMode::Trail | crate::ir::PathMode::Walk
                        ) && crate::exec::fastpath::refs_only_slot(p, 2) =>
                    {
                        Some(Some(Box::new(crate::exec::fastpath::remap_slot(
                            p,
                            2,
                            endpoint_slot,
                        ))))
                    }
                    Some(_) => None,
                };
                if k == 1 && endpoint_slot == width(&input) {
                    if let Some(body_filter) = flat_body {
                        return Plan::VarLength {
                            input,
                            from,
                            dir,
                            edge_label,
                            min,
                            max,
                            mode,
                            until: None,
                            body_filter,
                            double_loops: false,
                            path_need: crate::ir::PathNeed::Full,
                        };
                    }
                }
                Plan::RepeatGroup {
                    input,
                    from,
                    dir,
                    edge_label,
                    min,
                    max,
                    mode,
                    endpoint_slot,
                    group_binds: Vec::new(),
                    k,
                    path_need,
                    per_rep_pred,
                }
            }
            // The multi-element-unit form of the same thing. A NESTED group appends one list
            // column per bound inner variable (`bind_slots`) exactly as a `RepeatGroup`
            // appends `group_binds`, and builds them whether or not anything reads them.
            // Measured on a 20,000-node fixture, 1,261,238 rows, `count(*)` over
            // `((x)-[:R]->(m)<-[:R]-(y)){1,2}`: 665.3ms -> 349.8ms, **1.90x**.
            //
            // Unlike `RepeatGroup` this never flattens to a var-length hop — a multi-element
            // unit emits only at rep boundaries, so the row counts differ — so the lists are
            // all that can go.
            //
            // A `per_rep_pred` does NOT block it. `bind_slots` only sizes the output columns
            // (exec/nested.rs), while the predicate is handed to the walker separately and
            // evaluated on a per-rep mini-scope built from the unit's own bindings — the parser
            // says as much ("Independent of the group list bindings", gql.rs). Item 50 blocked
            // it anyway, because the per-rep filter over a reversed hop returned zero rows for
            // any predicate and the safety was therefore untestable; that was a native-only bug
            // (the TS engine had the right answers) and it is fixed, so the guard is lifted and
            // `a_per_rep_filtered_nested_group_still_drops_unread_lists` pins the behaviour.
            Plan::NestedGroup {
                input,
                from,
                unit,
                min,
                max,
                mode,
                endpoint_slot,
                bind_slots,
                path_need,
                per_rep_pred,
            } => {
                let unread = !bind_slots.is_empty()
                    && bind_slots
                        .iter()
                        .all(|&slot| read_above.is_none_or(|hi| hi < slot));
                Plan::NestedGroup {
                    input,
                    from,
                    unit,
                    min,
                    max,
                    mode,
                    endpoint_slot,
                    bind_slots: if unread { Vec::new() } else { bind_slots },
                    path_need,
                    per_rep_pred,
                }
            }
            Plan::Project { input, items } => {
                let hi = expr_max(items.iter().map(|(_, e)| e));
                let input = Box::new(go(*input, merge_max(read_above, hi)));
                Plan::Project { input, items }
            }
            Plan::Aggregate { input, keys, aggs } => {
                let hi = merge_max(
                    expr_max(keys.iter().map(|(_, e)| e)),
                    expr_max(aggs.iter().filter_map(|a| a.arg.as_ref())),
                );
                let input = Box::new(go(*input, merge_max(read_above, hi)));
                Plan::Aggregate { input, keys, aggs }
            }
            Plan::Filter { input, pred } => {
                let hi = max_slot(&pred);
                let input = Box::new(go(*input, merge_max(read_above, hi)));
                Plan::Filter { input, pred }
            }
            other => other,
        }
    }
    go(plan, None)
}

/// Mark every `ShortestPath` with how much of its path the plan reads. LAST, after every
/// rewrite: pushdown and orientation move expressions around, and the answer depends on what
/// reads the path in the FINAL tree.
///
/// The decision is plan-global rather than per-node. A plan with two path-producing hops has
/// one lineage sidecar flowing through it, so "only sizes are read" is a property of the whole
/// tree; deciding per node would let one hop suppress elements another hop's reader needs.
/// Conservative in the direction that matters: [`needs_path_elements`] returning true for
/// anything it cannot classify as a size leaves the elements materialized, which is merely
/// slower, whereas suppressing a path somebody reads is a wrong answer.
fn set_path_need(plan: Plan) -> Plan {
    use crate::exec::render::{needs_lineage, needs_path_elements};
    if !needs_lineage(&plan) || needs_path_elements(&plan) {
        return plan; // nothing reads the path, or something reads its elements
    }
    // Descend ONLY through operators that leave the path alone or merely GATHER it, and mark
    // the first `ShortestPath` reached that way. Anything else stops the descent, leaving the
    // `ShortestPath` below it `Full`.
    //
    // The allow-list is short on purpose, and it is a whitelist rather than a blacklist
    // because the failure direction is asymmetric: not marking costs performance, whereas
    // marking under an operator that MATERIALIZES the path is a wrong answer. A lineage whose
    // elements were suppressed has an empty `values`, so an operator that rebuilds the path
    // through `path_at` reads an empty prefix and silently drops everything the shortest path
    // contributed. That is exactly what the raw-vs-optimized fuzzer caught at seed 632
    // (`VarLength` sitting above a `ShortestPath`): `cardinality(p)` came back 3/5/7 raw and
    // 0/2 optimized, because only the `VarLength`'s own hops survived.
    //
    // `gather` is safe and therefore allowed: it reorders the counts when they are present
    // (see `Lineage::gather`). `extend` / `extend_nodes` handle suppression too, but the
    // operators that CALL them also build fresh lineage of their own, so they stay out.
    fn mark(p: &mut Plan) {
        match p {
            // The path-PRODUCING operators. Both stop the descent rather than continuing:
            // whatever feeds them materializes its input's path, so a lower producer stays
            // `Full`. (`VarLength` still WALKS its chain either way — the DFS stacks are the
            // traversal state — so what `CountOnly` saves there is copying them out, which
            // measured 58,891us -> 22,662us at 599,998 rows.)
            Plan::ShortestPath { path_need, .. }
            | Plan::VarLength { path_need, .. }
            | Plan::RepeatGroup { path_need, .. }
            | Plan::NestedGroup { path_need, .. } => {
                *path_need = crate::ir::PathNeed::CountOnly;
            }
            Plan::Project { input, .. }
            | Plan::Filter { input, .. }
            | Plan::Aggregate { input, .. }
            | Plan::Distinct { input }
            | Plan::OrderPage { input, .. }
            | Plan::Tail { input, .. }
            | Plan::Enumerate { input, .. }
            | Plan::Sample { input, .. }
            | Plan::DistinctBy { input, .. } => mark(input),
            _ => {}
        }
    }
    let mut plan = plan;
    mark(&mut plan);
    plan
}

/// Run the local rewrite rules to a fixpoint (bounded, so a rule that oscillates
/// cannot hang the planner).
fn fixpoint(plan: Plan, idx: &dyn IndexOracle) -> Plan {
    let mut plan = plan;
    for _ in 0..64 {
        let (next, changed) = rewrite(plan, idx);
        plan = next;
        if !changed {
            break;
        }
    }
    plan
}

/// Output column count of a plan, when it is statically known — enough to locate the
/// slot a hop APPENDS (its endpoint). `None` for shapes whose width isn't obvious.
pub(crate) fn plan_out_width(p: &Plan) -> Option<usize> {
    Some(match p {
        Plan::Scan { .. }
        | Plan::IndexSeek { .. }
        | Plan::RangeSeek { .. }
        | Plan::NodeSeed { .. }
        | Plan::EdgeSeed { .. }
        | Plan::Row => 1,
        Plan::Expand {
            input, bind_edge, ..
        } => plan_out_width(input)? + usize::from(*bind_edge) + 1,
        Plan::VarLength { input, .. } | Plan::ShortestPath { input, .. } => {
            plan_out_width(input)? + 1
        }
        // A quantified group appends the endpoint plus one LIST column per bound inner
        // variable.
        Plan::RepeatGroup {
            input, group_binds, ..
        } => plan_out_width(input)? + 1 + group_binds.len(),
        Plan::NestedGroup {
            input, bind_slots, ..
        } => plan_out_width(input)? + 1 + bind_slots.len(),
        Plan::Filter { input, .. }
        | Plan::OrderPage { input, .. }
        | Plan::Distinct { input }
        | Plan::DistinctBy { input, .. } => plan_out_width(input)?,
        Plan::Project { items, .. } => items.len(),
        _ => return None,
    })
}

/// Is the value at `slot` in `p`'s output a NODE? Conservative: only shapes that provably
/// bind a node there return true (an edge slot / unknown shape → false, so we never turn
/// an EDGE label test into a node `IsLabeled`). A hop's appended endpoint (slot ==
/// input width) is a node when `bind_edge` is false; a bound edge lands one slot earlier.
fn slot_is_node(p: &Plan, slot: usize) -> bool {
    match p {
        Plan::Scan { .. }
        | Plan::IndexSeek { .. }
        | Plan::RangeSeek { .. }
        | Plan::NodeSeed { .. } => slot == 0,
        Plan::Expand {
            input, bind_edge, ..
        }
        // An OPTIONAL expand appends the same two columns in the same order, and a MISS lands
        // the null sentinel in the node column — still a node column. Added at item 567 so the
        // landing predicate can be canonicalized; without this arm `slot_is_node` fell through
        // to `_ => false` and a landing LABEL kept its slow spelling.
        | Plan::OptionalExpand {
            input, bind_edge, ..
        } => match plan_out_width(input) {
            // The endpoint node is the LAST appended slot; a bound edge sits one before it.
            Some(w) if slot == w + usize::from(*bind_edge) => true,
            _ => slot_is_node(input, slot),
        },
        Plan::VarLength { input, .. } | Plan::ShortestPath { input, .. } => {
            match plan_out_width(input) {
                Some(w) if slot == w => true, // the appended endpoint is a node
                _ => slot_is_node(input, slot),
            }
        }
        // A quantified group's endpoint is a node, and it carries the slot explicitly. The
        // trailing bind slots are LIST columns, so they fall through to the input, which does
        // not claim a slot beyond its own width.
        Plan::RepeatGroup {
            input,
            endpoint_slot,
            ..
        }
        | Plan::NestedGroup {
            input,
            endpoint_slot,
            ..
        } => slot == *endpoint_slot || slot_is_node(input, slot),
        Plan::Filter { input, .. }
        | Plan::OrderPage { input, .. }
        | Plan::Distinct { input }
        | Plan::DistinctBy { input, .. } => slot_is_node(input, slot),
        _ => false,
    }
}

/// Canonicalize a predicate so every fast-path sees ONE spelling of a label test:
/// `<label> IN labels(slot)` — the form GQL's `(b:Label)` pattern emits — becomes
/// `IsLabeled { slot, [label] }`, the same node Gremlin's `hasLabel` produces. Gated on
/// `slot` being a NODE (via `input`, the plan feeding the filter) because an EDGE's
/// `IS LABELED` lowers to the same `In(Lit, labels(slot))` form but means the edge's
/// type, which `IsLabeled` (node labels) would answer wrongly. Recurses through the
/// boolean combinators.
/// The three-valued negation of a comparison operator: `NOT (a <op> b) == a <neg> b`
/// for every present value pair (and both stay UNKNOWN on NULL, both throw on a
/// cross-type ordering). Eq↔Ne, Lt↔Ge, Le↔Gt.
fn negate_op(op: CompareOp) -> CompareOp {
    match op {
        CompareOp::Eq => CompareOp::Ne,
        CompareOp::Ne => CompareOp::Eq,
        CompareOp::Lt => CompareOp::Ge,
        CompareOp::Le => CompareOp::Gt,
        CompareOp::Gt => CompareOp::Le,
        CompareOp::Ge => CompareOp::Lt,
    }
}

fn normalize_pred(e: Expr, input: &Plan) -> Expr {
    match e {
        // Literal arithmetic in a comparison folds to its value (item 2778), so `a.n = 3 + 4` reaches the seed arms
        // as `a.n = 7` — before, it scanned while `a.n = 7` seeked.
        Expr::Compare { op, left, right } => Expr::Compare {
            op,
            left: Box::new(fold_lit_arith(*left)),
            right: Box::new(fold_lit_arith(*right)),
        },
        Expr::In { needle, haystack } => {
            if let (Expr::Lit(crate::value::Value::Str(l)), Expr::Call { name, args }) =
                (needle.as_ref(), haystack.as_ref())
            {
                if name == "labels" && args.len() == 1 {
                    if let Expr::Slot(s) = args[0] {
                        if slot_is_node(input, s) {
                            return Expr::IsLabeled {
                                slot: s,
                                labels: vec![l.to_string()],
                            };
                        }
                    }
                }
            }
            // `x IN [<literals>]` → `x = a OR x = b OR …`: the OR-chain vectorizes through
            // the fast compare path and lets the index-seed logic multi-seek, instead of
            // re-cloning the list value and scanning it per row. Identical 3VL — a NULL in
            // the list makes a non-matching row UNKNOWN exactly as `x = NULL` (→ NULL) does
            // inside the OR. Gated to a small literal list of a cheap needle (so the needle
            // isn't re-evaluated expensively) with at least one element.
            // The literal values, from a `Lit(List)` OR an `Expr::List` of literals (the
            // parser emits the latter for an inline `[20, 39, 107]`; without this the `IN`
            // stayed boxed in `eval_mask` — a nested `score IN […]` over a hop cost ~75x the
            // vectorized OR — and never index-seeded).
            let lits: Option<Vec<crate::value::Value>> = match haystack.as_ref() {
                Expr::Lit(crate::value::Value::List(items)) => Some(items.clone()),
                Expr::List { items } => items
                    .iter()
                    .map(|it| match it {
                        Expr::Lit(v) => Some(v.clone()),
                        _ => None,
                    })
                    .collect(),
                _ => None,
            };
            if let Some(items) = lits {
                let simple_needle = matches!(
                    needle.as_ref(),
                    Expr::Prop { .. } | Expr::Slot(_) | Expr::Lit(_)
                );
                if simple_needle && !items.is_empty() && items.len() <= 32 {
                    let eq = |v: &crate::value::Value| Expr::Compare {
                        op: CompareOp::Eq,
                        left: needle.clone(),
                        right: Box::new(Expr::Lit(v.clone())),
                    };
                    let mut it = items.iter().rev();
                    let mut acc = eq(it.next().expect("non-empty"));
                    for item in it {
                        acc = Expr::Or(Box::new(eq(item)), Box::new(acc));
                    }
                    return acc;
                }
            }
            Expr::In {
                needle: Box::new(normalize_pred(*needle, input)),
                haystack: Box::new(normalize_pred(*haystack, input)),
            }
        }
        Expr::Not(a) => {
            let a = normalize_pred(*a, input);
            match a {
                // NOT NOT x -> x (double negation; collapses the fuzzer's `NOT NOT NOT …`).
                Expr::Not(inner) => *inner,
                // NOT (l = r) -> l <> r, and the reverse. EQUALITY ONLY. Canonicalizes the
                // negated spelling onto the SAME fast/seed path as the positive one — so
                // `NOT d.name <> 'n929'` becomes the seekable `d.name = 'n929'` (the
                // equivalent-spellings rule: both must cost the same), which is the case this
                // rewrite exists for.
                //
                // NOT sound for the ORDERING operators, which is what it used to do too. A NULL
                // operand leaves both spellings UNKNOWN and cross-type ordering throws either
                // way — those were checked — but **NaN** was not, and under IEEE unordered
                // comparison a NaN operand makes `<`, `<=`, `>` and `>=` ALL false. So
                // `NOT (NaN >= 2)` is TRUE while `NaN < 2` is FALSE, and the rewrite turned a
                // matching row into no rows. Equality is unaffected because `NaN = x` is false
                // and `NaN <> x` is true — genuine complements.
                //
                // The projected form always had it right (`RETURN NOT (sin(1e400) >= 2)` gave
                // TRUE); only the filter went through here, so the two disagreed. Found by the
                // differential fuzzer once its predicate arms generated `NOT` over a comparison
                // at a realistic rate.
                Expr::Compare { op, left, right }
                    if matches!(op, CompareOp::Eq | CompareOp::Ne) =>
                {
                    Expr::Compare {
                        op: negate_op(op),
                        left,
                        right,
                    }
                }
                // NOT (x IS NULL) -> x IS NOT NULL, and the reverse (item 1262).
                //
                // SOUND BECAUSE `IS NULL` IS TOTAL, which is the whole of why this is safe
                // where the ORDERING rewrite above is not. `ir.rs` states it: a null test is 2VL
                // — "`NULL IS NULL` is TRUE, not NULL" — so the predicate never yields UNKNOWN
                // and `NOT` of it is its exact complement. The NaN hazard that sank
                // `NOT (x >= 2)` cannot arise: there is no comparison here to be unordered.
                //
                // WHY IT MATTERS: item 1261 admitted `IS NOT NULL` to the presence fast paths and
                // made it ~4x faster, and this spelling did not follow — measured at 200,000
                // nodes / 800,000 edges, identical answers:
                //
                //   scan  NOT (age IS NULL)  844.8 us  against  IS NOT NULL  222.2   3.80x
                //   hop   NOT (age IS NULL) 1238.3            IS NOT NULL  290.9   4.26x
                //
                // Fixing it HERE rather than in the matcher is the repo's own rule: speed is a
                // property of the optimized PLAN, not the surface syntax, so two spellings that
                // canonicalize to one plan cannot differ. Every consumer gets it, not just the
                // two presence sweeps.
                Expr::IsNull { expr, negated } => Expr::IsNull {
                    expr,
                    negated: !negated,
                },
                other => Expr::Not(Box::new(other)),
            }
        }
        Expr::And(a, b) => {
            let a = normalize_pred(*a, input);
            let b = normalize_pred(*b, input);
            // Flatten, then drop any OR-disjunct that a sibling numeric conjunct makes
            // unsatisfiable (`score < 26 AND (city = 'n546' OR score >= 71)` → the score>=71
            // branch is contradictory, leaving the seedable `... AND city = 'n546'`).
            let mut conj = Vec::new();
            flatten_and(a, &mut conj);
            flatten_and(b, &mut conj);
            let bounds: Vec<(usize, String, CompareOp, f64)> =
                conj.iter().filter_map(num_bound).collect();
            let simplified: Vec<Expr> = conj
                .into_iter()
                .map(|c| prune_or_branches(c, &bounds))
                .collect();
            and_all(simplified).expect("non-empty: at least the two original conjuncts")
        }
        Expr::Or(a, b) => Expr::Or(
            Box::new(normalize_pred(*a, input)),
            Box::new(normalize_pred(*b, input)),
        ),
        Expr::Xor(a, b) => Expr::Xor(
            Box::new(normalize_pred(*a, input)),
            Box::new(normalize_pred(*b, input)),
        ),
        other => other,
    }
}

/// Rewrite one node: optimize its children, then apply the local rules to it.
/// Returns the new plan and whether anything changed.
fn rewrite(plan: Plan, idx: &dyn IndexOracle) -> (Plan, bool) {
    let (plan, child_changed) = map_children(plan, idx);
    let (plan, local_changed) = apply_local(plan, idx);
    (plan, child_changed || local_changed)
}

/// The stages that are queries of their own: the first of the statement, and of a `CALL` body that sees nothing of the
/// row. A later one starts from rows, like a subquery body, and is left as written.
fn rewrite_stages(
    mut stages: Vec<crate::ir::Stage>,
    idx: &dyn IndexOracle,
) -> (Vec<crate::ir::Stage>, bool) {
    use crate::ir::Stage;
    let mut changed = false;
    let alone = |stages: &mut Vec<Stage>| {
        let (new, c) = rewrite_stages(std::mem::take(stages), idx);
        *stages = new;
        c
    };
    for (i, stage) in stages.iter_mut().enumerate() {
        match stage {
            Stage::Read(plan) if i == 0 => {
                let (new, c) = rewrite(std::mem::replace(plan, Plan::Row), idx);
                *plan = new;
                changed |= c;
            }
            Stage::Combine { left, right, .. } if i == 0 => {
                changed |= alone(left);
                changed |= alone(right);
            }
            Stage::Call {
                body, fresh: true, ..
            } => changed |= alone(body),
            _ => {}
        }
    }
    (stages, changed)
}

/// Rebuild a node with its children individually rewritten.
fn map_children(plan: Plan, idx: &dyn IndexOracle) -> (Plan, bool) {
    match plan {
        // Leaves: no children to rewrite. (`Row` only lives inside an EXISTS body,
        // which the optimizer never descends into, but it is still a leaf.)
        // `InsertReturn`'s `tail` is a Row-seeded projection with nothing for the
        // read-side rewrites (index seeds, pushdown) to act on, so it is a leaf too.
        p @ (Plan::Scan { .. }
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
        // Only in a subquery body, which the optimizer leaves as written.
        | Plan::EachRow { .. }
        | Plan::TxControl { .. }) => (p, false),
        Plan::GroupToMap { input } => {
            let (i, c) = rewrite(*input, idx);
            (Plan::GroupToMap { input: Box::new(i) }, c)
        }
        Plan::PathRecord { input, value, tag } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::PathRecord {
                    input: Box::new(i),
                    value,
                    tag,
                },
                c,
            )
        }
        Plan::InsertFrom {
            input,
            nodes,
            edges,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::InsertFrom {
                    input: Box::new(i),
                    nodes,
                    edges,
                },
                c,
            )
        }
        Plan::Tree {
            input,
            by,
            leaf_value,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Tree {
                    input: Box::new(i),
                    by,
                    leaf_value,
                },
                c,
            )
        }
        Plan::MapSlot {
            input,
            slot,
            value,
            append,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::MapSlot {
                    input: Box::new(i),
                    slot,
                    value,
                    append,
                },
                c,
            )
        }
        Plan::EdgeVertex {
            input,
            edge_slot,
            which,
            other,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::EdgeVertex {
                    input: Box::new(i),
                    edge_slot,
                    which,
                    other,
                },
                c,
            )
        }
        Plan::Enumerate { input, slot } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Enumerate {
                    input: Box::new(i),
                    slot,
                },
                c,
            )
        }
        Plan::Sample { input, n } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Sample {
                    input: Box::new(i),
                    n,
                },
                c,
            )
        }
        Plan::Subgraph { input, edge_slot } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Subgraph {
                    input: Box::new(i),
                    edge_slot,
                },
                c,
            )
        }
        Plan::ShortestPathEnum {
            input,
            node_slot,
            target,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::ShortestPathEnum {
                    input: Box::new(i),
                    node_slot,
                    target,
                },
                c,
            )
        }
        Plan::AlgoAnnotate {
            input,
            algo,
            edge_label,
            node_slot,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::AlgoAnnotate {
                    input: Box::new(i),
                    algo,
                    edge_label,
                    node_slot,
                },
                c,
            )
        }
        Plan::Unwind {
            input,
            list,
            var_slot,
            ordinal,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Unwind {
                    input: Box::new(i),
                    list,
                    var_slot,
                    ordinal,
                },
                c,
            )
        }
        Plan::Expand {
            input,
            from,
            dir,
            edge_label,
            bind_edge,
            double_loops,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Expand {
                    input: Box::new(i),
                    from,
                    dir,
                    edge_label,
                    bind_edge,
                    double_loops,
                },
                c,
            )
        }
        Plan::OptionalExpand {
            input,
            from,
            dir,
            edge_label,
            keep_source,
            bind_edge,
            landing_pred,
        } => {
            let (i, c) = rewrite(*input, idx);
            // CANONICALIZE THE LANDING PREDICATE (item 567). `normalize_pred` ran on
            // `Plan::Filter`'s predicate and nowhere else, so `OPTIONAL MATCH (p)-[:R]->(q:L)`
            // kept the raw `'L' IN labels(slot)` spelling the GQL parser emits — which
            // materializes a label LIST per candidate — where the same test written as a
            // trailing filter became `IsLabeled` and reached the tautology short-circuit and
            // the membership bitset. Measured at 200,000 vertices / 350,000 edges:
            //
            //   OPTIONAL MATCH (p)-[:KNOWS]->(q)                   0.64 ms
            //   OPTIONAL MATCH (p)-[:KNOWS]->(q WHERE q.age > 50)  3.67
            //   OPTIONAL MATCH (p)-[:KNOWS]->(q:Person)           46.25     72x the first
            //   MATCH (p:Person)-[:KNOWS]->(q:Person)              0.26     non-optional
            //
            // The landing slot is the one this node APPENDS, so the predicate is normalized
            // against the rebuilt node rather than against its input — which is also why
            // `slot_is_node` needed the arm above.
            let rebuilt = Plan::OptionalExpand {
                input: Box::new(i),
                from,
                dir,
                edge_label,
                keep_source,
                bind_edge,
                landing_pred,
            };
            let Plan::OptionalExpand {
                input: i,
                from,
                dir,
                edge_label,
                keep_source,
                bind_edge,
                landing_pred,
            } = rebuilt
            else {
                unreachable!("just constructed")
            };
            let probe = Plan::OptionalExpand {
                input: i.clone(),
                from,
                dir,
                edge_label: edge_label.clone(),
                keep_source,
                bind_edge,
                landing_pred: None,
            };

            (
                Plan::OptionalExpand {
                    input: i,
                    from,
                    dir,
                    edge_label,
                    keep_source,
                    bind_edge,
                    landing_pred: landing_pred.map(|p| Box::new(normalize_pred(*p, &probe))),
                },
                c,
            )
        }
        Plan::IntervalExpand {
            input,
            from,
            dir,
            edge_label,
            lo_key,
            hi_key,
            qlo,
            qhi,
            bind_edge,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::IntervalExpand {
                    input: Box::new(i),
                    from,
                    dir,
                    edge_label,
                    lo_key,
                    hi_key,
                    qlo,
                    qhi,
                    bind_edge,
                },
                c,
            )
        }
        Plan::VarLength {
            input,
            from,
            dir,
            edge_label,
            min,
            max,
            mode,
            until,
            body_filter,
            double_loops,
            path_need,
        } => {
            let (i, c) = rewrite(*input, idx);
            // `repeat(x).times(1)` — a VarLength of EXACTLY one hop with no until /
            // body_filter — IS a single Expand, which unlocks every frontier fast path
            // (counts, prop-agg, fused hops) the var-length executor lacks. Safe for
            // WALK/TRAIL (one hop reuses no node/edge, so a self-loop A->A is kept, as
            // Expand does); SIMPLE/ACYCLIC would drop that self-loop (revisits A), so they
            // keep the VarLength.
            if min == 1
                && max == 1
                && until.is_none()
                && body_filter.is_none()
                && matches!(mode, crate::ir::PathMode::Walk | crate::ir::PathMode::Trail)
            {
                return (
                    Plan::Expand {
                        input: Box::new(i),
                        from,
                        dir,
                        edge_label,
                        bind_edge: false,
                        double_loops,
                    },
                    c,
                );
            }
            (
                Plan::VarLength {
                    input: Box::new(i),
                    from,
                    dir,
                    edge_label,
                    min,
                    max,
                    mode,
                    until,
                    body_filter,
                    double_loops,
                    path_need,
                },
                c,
            )
        }
        Plan::RepeatGroup {
            input,
            from,
            dir,
            edge_label,
            min,
            max,
            mode,
            endpoint_slot,
            group_binds,
            k,
            path_need,
            per_rep_pred,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::RepeatGroup {
                    input: Box::new(i),
                    from,
                    dir,
                    edge_label,
                    min,
                    max,
                    mode,
                    endpoint_slot,
                    group_binds,
                    k,
                    path_need,
                    per_rep_pred,
                },
                c,
            )
        }
        Plan::NestedGroup {
            input,
            from,
            unit,
            min,
            max,
            mode,
            endpoint_slot,
            bind_slots,
            path_need,
            per_rep_pred,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::NestedGroup {
                    input: Box::new(i),
                    from,
                    unit,
                    min,
                    max,
                    mode,
                    endpoint_slot,
                    bind_slots,
                    path_need,
                    per_rep_pred,
                },
                c,
            )
        }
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
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::ShortestPath {
                    input: Box::new(i),
                    from,
                    dir,
                    edge_label,
                    min,
                    max,
                    selector,
                    edge_pred,
                    path_need,
                },
                c,
            )
        }
        Plan::Filter { input, pred } => {
            let (i, c) = rewrite(*input, idx);
            let pred = normalize_pred(pred, &i);
            (
                Plan::Filter {
                    input: Box::new(i),
                    pred,
                },
                c,
            )
        }
        Plan::Aggregate {
            input,
            keys,
            mut aggs,
        } => {
            let (i, c) = rewrite(*input, idx);
            // `count(x)` over a bound ELEMENT is `count(*)`: a pattern variable bound
            // to a node/edge is never null, so counting it counts every row. When the
            // input is a pure Scan/Expand chain EVERY slot is such an element, so
            // rewrite a non-DISTINCT `count(Slot(k))` to the argument-free form — that
            // canonicalizes `count(n)`/`count(b)` onto the O(1) `count(*)` fast path,
            // closing a spelling perf cliff (`count(n)` was a full scan, `count(*)`
            // O(1)). DISTINCT is left alone (`count(DISTINCT n)` is distinct elements,
            // not the row count). A `count(n.prop)` argument is a `Prop`, not a `Slot`,
            // so it is untouched — it genuinely counts non-null property values.
            if pure_chain_width(&i).is_some() {
                for agg in &mut aggs {
                    if agg.func == crate::ir::AggFn::Count
                        && !agg.distinct
                        && matches!(agg.arg.as_ref(), Some(Expr::Slot(_)))
                    {
                        agg.arg = None;
                    }
                }
            }
            // A 1:1 ENDPOINT MOVE cannot change a row COUNT, so a bare `count(*)` over one
            // may count the move's INPUT instead. `g.V().outE(L).outV().count()` measured
            // 1667.6us against `outE(L).count()`'s 118.4us — 14x for a number that must be
            // equal, since every edge has exactly one source (item 379). `inV`/`otherV`
            // already elide at LOWERING (their plans are byte-identical to the bare
            // `Expand`), so `outV` is the only spelling that reaches here as a plan node —
            // which is why the general argument went unnoticed while its special case was
            // already covered.
            //
            // It runs AFTER the `count(Slot)` canonicalization above on purpose: that one
            // turns `count(v)` into `count(*)`, which is what admits this one.
            //
            // THREE gates, each load-bearing:
            //   - `bothV` is 1:TWO. TinkerPop ground truth, run in a console rather than
            //     recalled: over 4 edges `outE.bothV` is 8 and `bothE.bothV` is 16, while
            //     `outE.outV`/`outE.inV`/`outE.otherV`/`bothE.otherV` are all 1:1.
            //   - `EdgeVertex` DROPS a row whose edge slot holds a non-edge — exec says
            //     "vertex/scalar from another arm) has no endpoint, so skip it" — so it is
            //     only 1:1 when the input PROVABLY binds an edge there. An
            //     `Expand { bind_edge: true }` whose own frontier IS that slot is the
            //     conservative shape, and no union arm can reach it. The step's SEMANTICS
            //     being 1:1 does not license eliding it over an arbitrary input.
            //   - Nothing may READ the dropped slot: no grouping keys, and every aggregate
            //     a bare non-DISTINCT `count(*)`.
            let i = match i {
                // A BOUND EDGE NOBODY READS — item 1146.
                //
                // `outE(T).inV()` is the other spelling of `out(T)`; TinkerPop confirms they are
                // one question (`out('knows')` and `outE('knows').inV()` both give ids [2, 4],
                // while `outV` gives [1, 1] and is a DIFFERENT question). The parser collapses
                // the `inV` onto the Expand's already-landed target slot, so no `EdgeVertex`
                // survives for the arm below to elide — but it leaves `bind_edge: true`, and the
                // two plans then differ by exactly that boolean. Item 1145 priced it:
                //
                // ```text
                //   g.V().out('KNOWS').count()            0.2 us
                //   g.V().outE('KNOWS').inV().count()   624.0      3120x
                // ```
                //
                // `bind_edge` only appends a COLUMN and changes no row count (self-loop doubling
                // is `double_loops`, untouched). With it cleared the two spellings optimize to
                // the IDENTICAL plan and cannot differ in cost — the property this engine's
                // one-plan design is meant to give for free, and did not here.
                //
                // The guards are the SAME proof the `EdgeVertex` arm below needs, and they are
                // what makes this need no slot remapping: a KEYLESS aggregate whose every agg is
                // a bare non-DISTINCT `count(*)` reads no slot at all. A general "clear
                // `bind_edge` wherever the edge is unread" rewrite would need `map_slots` and
                // would also reach the filtered spellings item 1145 priced at ~30x; that is a
                // separate, larger change, deliberately not bundled here.
                Plan::EdgeVertex {
                    input: ev_in,
                    edge_slot,
                    which,
                    other,
                } if keys.is_empty()
                    && aggs.iter().all(|a| {
                        a.func == crate::ir::AggFn::Count && a.arg.is_none() && !a.distinct
                    })
                    && (other || which != crate::ir::Dir::Both)
                    && matches!(
                        ev_in.as_ref(),
                        Plan::Expand {
                            bind_edge: true,
                            ..
                        }
                    )
                    // An `Expand { bind_edge: true }` lays out [..input, EDGE, target], so
                    // its bound edge sits at `width(input)` and its own width is
                    // `edge_slot + 2`. Asking for `+ 1` is how the first attempt silently
                    // declined every query and measured no change.
                    && plan_out_width(&ev_in) == Some(edge_slot + 2) =>
                {
                    // COMPOSED with the bound-edge clear below rather than returning `*ev_in`
                    // raw: this arm proves the same "nothing reads a slot" property, so the edge
                    // it just stopped reading is unread too (item 1147).
                    clear_unread_bound_edge(*ev_in)
                }
                // A BOUND EDGE NOBODY READS, through endpoint-only Filter/Project nodes — items
                // 1146 and 1147. PLACED AFTER the `EdgeVertex` arm deliberately: as a catch-all
                // `other if <the same guards>` it matched FIRST when written above, which
                // silently shadowed that arm and broke
                // `a_one_to_one_endpoint_move_is_elided_under_a_bare_count`. Items 371 and 375
                // record that exact hazard — "a path that merely sits earlier silently claims
                // another's shape" — and here an existing test caught it rather than a bench row.
                other
                    if keys.is_empty()
                        && aggs.iter().all(|a| {
                            a.func == crate::ir::AggFn::Count && a.arg.is_none() && !a.distinct
                        }) =>
                {
                    clear_unread_bound_edge(other)
                }
                kept => kept,
            };
            (
                Plan::Aggregate {
                    input: Box::new(i),
                    keys,
                    aggs,
                },
                c,
            )
        }
        Plan::OrderPage {
            input,
            keys,
            skip,
            limit,
            fault_on_element,
        } => {
            let (i, c) = rewrite(*input, idx);
            // Fuse a pure PAGE over a pure SORT into one OrderPage. Gremlin lowers
            // `order().by(k)` then `range(lo, hi)` to two stacked OrderPages — an inner
            // full sort (no page) and an outer page (no keys) — so the sort ran over
            // ALL rows and the top-K / late-materialization fast path (which needs the
            // sort and the limit on the SAME node) never fired: `order().by().range()`
            // was ~7x its GQL `ORDER BY … LIMIT` twin. "Sort by k, then take
            // [skip, skip+limit)" is exactly "sort by k with that page", so merging is
            // meaning-preserving — but ONLY when the outer adds no keys and the inner
            // has no page of its own (an inner limit would pre-truncate the rows).
            if keys.is_empty() {
                if let Plan::OrderPage {
                    input: inner,
                    keys: inner_keys,
                    skip: None,
                    limit: None,
                    fault_on_element: inner_fault,
                } = i
                {
                    if !inner_keys.is_empty() {
                        return (
                            // The merged node carries the KEYED (inner) sort, so keep its
                            // element-fault policy — the outer page had no keys.
                            Plan::OrderPage {
                                input: inner,
                                keys: inner_keys,
                                skip,
                                limit,
                                fault_on_element: inner_fault,
                            },
                            true, // merged two nodes into one — a real change
                        );
                    }
                    // Not mergeable after all — rebuild the inner OrderPage we moved out.
                    return (
                        Plan::OrderPage {
                            input: Box::new(Plan::OrderPage {
                                input: inner,
                                keys: inner_keys,
                                skip: None,
                                limit: None,
                                fault_on_element: inner_fault,
                            }),
                            keys,
                            skip,
                            limit,
                            fault_on_element,
                        },
                        c,
                    );
                }
            }
            (
                Plan::OrderPage {
                    input: Box::new(i),
                    keys,
                    skip,
                    limit,
                    fault_on_element,
                },
                c,
            )
        }
        Plan::Project { input, items } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Project {
                    input: Box::new(i),
                    items,
                },
                c,
            )
        }
        Plan::Distinct { input } => {
            let (i, c) = rewrite(*input, idx);
            (Plan::Distinct { input: Box::new(i) }, c)
        }
        Plan::Fail { input, message } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Fail {
                    input: Box::new(i),
                    message,
                },
                c,
            )
        }
        Plan::DistinctBy { input, key_slots } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::DistinctBy {
                    input: Box::new(i),
                    key_slots,
                },
                c,
            )
        }
        Plan::OptionalScan {
            input,
            label,
            filters,
            node_slot,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::OptionalScan {
                    input: Box::new(i),
                    label,
                    filters,
                    node_slot,
                },
                c,
            )
        }
        Plan::NullPadIfEmpty { input, width } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::NullPadIfEmpty {
                    input: Box::new(i),
                    width,
                },
                c,
            )
        }
        Plan::Tail { input, n } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Tail {
                    input: Box::new(i),
                    n,
                },
                c,
            )
        }
        Plan::SortLocal {
            input,
            descending,
            by_key,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::SortLocal {
                    input: Box::new(i),
                    descending,
                    by_key,
                },
                c,
            )
        }
        Plan::Update { input, ops } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Update {
                    input: Box::new(i),
                    ops,
                },
                c,
            )
        }
        Plan::Staged(stages) => {
            let (stages, c) = rewrite_stages(stages, idx);
            (Plan::Staged(stages), c)
        }
        // Rewrite the MATCH `input` (index seeds / pushdown apply to it); the tail is
        // a Row-seeded projection, a leaf like InsertReturn's.
        Plan::UpdateReturn { input, ops, tail } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::UpdateReturn {
                    input: Box::new(i),
                    ops,
                    tail,
                },
                c,
            )
        }
        Plan::Join { left, right, on } => {
            let (l, cl) = rewrite(*left, idx);
            let (r, cr) = rewrite(*right, idx);
            (
                Plan::Join {
                    left: Box::new(l),
                    right: Box::new(r),
                    on,
                },
                cl || cr,
            )
        }
        Plan::Union {
            left,
            right,
            all,
            op,
        } => {
            let (l, cl) = rewrite(*left, idx);
            let (r, cr) = rewrite(*right, idx);
            (
                Plan::Union {
                    left: Box::new(l),
                    right: Box::new(r),
                    all,
                    op,
                },
                cl || cr,
            )
        }
        // Optimize the outer `input`, but leave the correlated `body` alone: it is
        // rooted at `Plan::Row` and evaluated by `pull_body`, which expects the raw
        // Expand/Filter chain — a seed rule would rewrite it into an uneval-able
        // shape.
        Plan::CallInline {
            input,
            body,
            yields,
            outer_width,
            optional,
            parts,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::CallInline {
                    input: Box::new(i),
                    body,
                    yields,
                    outer_width,
                    optional,
                    parts,
                },
                c,
            )
        }
        // Rewrite the input; the correlated branch bodies are left as-is (like an
        // EXISTS/CALL body, the optimizer does not descend into them).
        Plan::Branch { input, bodies } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::Branch {
                    input: Box::new(i),
                    bodies,
                },
                c,
            )
        }
        // Like Branch: rewrite the input; the correlated cond/arms are left as-is.
        Plan::PerElementBranch {
            input,
            kind,
            cond,
            arms,
            source_slot,
        } => {
            let (i, c) = rewrite(*input, idx);
            (
                Plan::PerElementBranch {
                    input: Box::new(i),
                    kind,
                    cond,
                    arms,
                    source_slot,
                },
                c,
            )
        }
        Plan::Reconverge { input, slot } => {
            let (i, c) = rewrite(*input, idx);
            (i.reconverge(slot), c)
        }
    }
}

/// If `pred` is an equality between slot-0's property and a literal — in EITHER
/// spelling (`prop = v` or `v = prop`) — return `(key, value)` for an index seek.
/// Only `=` (not ranges), only slot 0 (the scanned node). Handling both spellings
/// is the load-bearing part: a missed spelling silently keeps scanning.
/// One seedable conjunct: an equality (→ `IndexSeek`) or a range (→ `RangeSeek`).
enum Seed {
    Index(String, Value),
    /// `key op value`, with an optional SECOND bound closing it into an interval (item 1026).
    Range(String, CompareOp, Value, Option<(CompareOp, Value)>),
    /// `element_id(n) = '<id>'` (or `IN` a literal list, item 2879) as a CONJUNCT — the most
    /// selective seed there is (one row per listed id), so it outranks every other rung. Lowers to a
    /// `Plan::NodeSeed`.
    Id(Vec<String>),
    /// One key, several DISTINCT values — an `IN` list or a same-key `=`-OR-chain appearing as a
    /// CONJUNCT. Lowers to the same `UNION ALL` of `IndexSeek`s that `multi_seek` builds for a
    /// whole predicate; see `union_of_seeks`.
    Multi(String, Vec<Value>),
}

/// Given a conjunction `a AND b AND …`, pick ONE conjunct to seed and return it
/// with the residual predicate (the remaining conjuncts, re-`AND`ed). The pick is
/// INDEX-AWARE: an equality/range conjunct backed by a real physical index wins,
/// because that seek reads the index instead of scanning; only when nothing is
/// indexed does it fall back to seeding an equality (then a range) onto the
/// typed-scan fast path — a blind seek would scan the whole label anyway, so which
/// unindexed conjunct is chosen changes no cost, just avoids the far slower
/// `Filter(And(…))(Scan)`. `None` if the predicate is not an `AND`, or no conjunct
/// is seekable.
/// A qualifying interval: the two conjunct positions, the key, then the LOWER and UPPER bounds in
/// that order regardless of how they were written.
type IntervalCandidate = (usize, usize, String, (CompareOp, Value), (CompareOp, Value));

/// Two conjuncts bounding ONE range-indexed key from opposite sides, whose INTERVAL is selective
/// enough to seek (item 1026). Returns the two conjunct positions, the key, and the ordered bounds.
///
/// Both bounds must name the same key and point opposite ways; a pair pointing the same way (`> a
/// AND > b`) is not an interval and is left to the per-bound rung, which will pick the tighter of
/// them by selectivity. Only the FIRST qualifying pair is taken: a predicate with two intervals on
/// two keys is rare enough that ranking them is not worth the plan churn, and the per-bound rung
/// behind this one has always taken a single pick too.
fn interval_candidate(conjuncts: &[&Expr], idx: &dyn IndexOracle) -> Option<IntervalCandidate> {
    let lower = |op: CompareOp| matches!(op, CompareOp::Gt | CompareOp::Ge);
    let upper = |op: CompareOp| matches!(op, CompareOp::Lt | CompareOp::Le);

    for (i, a) in conjuncts.iter().enumerate() {
        let Some((ka, oa, va)) = range_seek_target(a) else {
            continue;
        };
        if !idx.has_range_index(&ka) {
            continue;
        }

        for (j, b) in conjuncts.iter().enumerate().skip(i + 1) {
            let Some((kb, ob, vb)) = range_seek_target(b) else {
                continue;
            };
            if kb != ka {
                continue;
            }

            // Order them so the LOWER bound leads, whichever way round they were written —
            // `k < hi AND k >= lo` is the same interval as `k >= lo AND k < hi`, and giving the
            // two spellings different plans is the defect this whole family is about.
            let (lo_i, hi_i, lo, hi) = if lower(oa) && upper(ob) {
                (i, j, (oa, va.clone()), (ob, vb))
            } else if upper(oa) && lower(ob) {
                (j, i, (ob, vb), (oa, va.clone()))
            } else {
                continue;
            };

            let frac = idx.interval_fraction(&ka, (lo.0, &lo.1), (hi.0, &hi.1))?;

            // The INTERVAL ceiling, not `seek_cap`'s: see `INTERVAL_SEEK_MAX_FRACTION`. A cheap-scan
            // or bool column keeps the tighter of the two, since those scans are cheaper still.
            if frac <= INTERVAL_SEEK_MAX_FRACTION.min(seek_cap(idx, &ka)) {
                return Some((lo_i, hi_i, ka, lo, hi));
            }
        }
    }

    None
}

/// A prefix's seekable interval: the key, then the LOWER and UPPER bounds.
type PrefixInterval = (String, (CompareOp, Value), (CompareOp, Value));

/// A prefix predicate's interval, when a range index can serve it selectively (item 1027).
///
/// Shares `INTERVAL_SEEK_MAX_FRACTION` with the two-conjunct rung because it IS that rung's shape:
/// the same `[lo, hi)` walk, reached from one predicate instead of two. A prefix wide enough to
/// fail the gate stays a filter, which is the 5-15% band item 1026 measured and left alone.
fn prefix_interval(pred: &Expr, idx: &dyn IndexOracle) -> Option<PrefixInterval> {
    let (key, p) = prefix_seek_target(pred)?;
    if !idx.has_range_index(&key) {
        return None;
    }
    let hi = prefix_upper(p.as_ref())?;
    let lo = (CompareOp::Ge, Value::Str(p.clone()));
    let hi = (CompareOp::Lt, Value::Str(hi.into()));
    let frac = idx.interval_fraction(&key, (lo.0, &lo.1), (hi.0, &hi.1))?;

    (frac <= INTERVAL_SEEK_MAX_FRACTION.min(seek_cap(idx, &key))).then_some((key, lo, hi))
}

fn seed_from_conjuncts(pred: &Expr, idx: &dyn IndexOracle) -> Option<(Seed, Option<Expr>)> {
    fn flatten<'a>(e: &'a Expr, out: &mut Vec<&'a Expr>) {
        match e {
            Expr::And(a, b) => {
                flatten(a, out);
                flatten(b, out);
            }
            other => out.push(other),
        }
    }
    let mut conjuncts = Vec::new();
    flatten(pred, &mut conjuncts);
    if conjuncts.len() < 2 {
        return None; // not a conjunction — the single-comparison arms handle it
    }
    // AN INTERVAL FIRST (item 1026): two conjuncts bounding ONE key from opposite sides.
    //
    // This rung exists because every other one prices a conjunct ALONE, and an interval's
    // selectivity is the INTERSECTION of its bounds. On a wide-ranging key `>= lo` and `< hi` are
    // each about half the index, so each is declined — correctly, since seeking either alone walks
    // half the index and loses to the columnar scan — while their conjunction can be eleven rows
    // of 100,000. Items 1024/1025 measured that: the two-sided form read 0.458 ms as a scan, and
    // the SAME shape seeds as soon as one bound happens to be selective by itself, which is what
    // identified per-bound pricing (and not the `And`) as the cause.
    //
    // It sits ABOVE the equality rung rather than beside the range one on purpose: when an
    // interval qualifies it is the most selective thing available by construction — it is
    // strictly narrower than either of its own bounds, and both of those already lost to whatever
    // the equality rung would have picked. An interval that does NOT qualify falls through and
    // every existing plan is unchanged, which is the property that keeps this additive.
    if let Some((lo_i, hi_i, key, lo, hi)) = interval_candidate(&conjuncts, idx) {
        let residual = conjuncts
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != lo_i && *i != hi_i)
            .map(|(_, c)| (*c).clone())
            .reduce(|a, b| Expr::And(Box::new(a), Box::new(b)));

        return Some((Seed::Range(key, lo.0, lo.1, Some(hi)), residual));
    }
    // Selection priority (best first): an INDEXED equality worth seeking, then an
    // INDEXED range, then any UNINDEXED equality — whose seek degrades to a typed
    // column scan, which is the cheapest of the three remaining shapes.
    //
    // There is deliberately no "any range" rung. An unindexed range seed makes
    // `RangeSeek` fall back to scanning and BOXING every cell, which loses to leaving
    // the conjunction as a `Filter(Scan)`: measured 255.4us for `dept = 'eng' AND
    // age > 1` against 651.0us once an unindexed `age` range was seeded from it, and
    // 3456.9us against 3873.0us for a pure two-sided range (E75, E76). The
    // single-comparison arm in `apply` has gated its Range seed on `has_range_index`
    // for exactly this reason; this path used to disagree.
    let eq_worth_it = |c: &Expr| seek_target(c).is_some_and(|(k, v)| eq_seek_worth_it(idx, &k, &v));
    // Within a rung, take the MOST SELECTIVE conjunct, not the first one written. Taking
    // the first made conjunct ORDER change the plan: `age >= 30 AND age < 40` seeded the
    // 70% bound and `age < 40 AND age >= 30` the 40% one, two spellings of one range at
    // a measured 1.55x apart (`spelling_probe`, "range AND"). The Gremlin seed layer has
    // ranked by selectivity since `the_more_selective_of_two_filters_seeds`; this path
    // was the one still going by position.
    //
    // An oracle that declines to measure sorts last (`f64::MAX`) rather than dropping
    // out, so a parameterized or unmeasurable bound is still seedable — and `min_by`
    // keeps the first of equal ranks, so a store-less plan keeps its old pick.
    // A RANGE index serves a point probe (item 402) and prices one (item 404), so an equality
    // on a range-indexed key is an indexed candidate here too. Item 404 left this rung on
    // `has_hash_index` deliberately — "widening it would change which conjunct a
    // multi-predicate filter seeds, which is plan churn this item does not need" — and that
    // churn turns out to BE the fix: `spelling_probe` flagged `dept = 'eng' AND age = 30`
    // against `age = 30 AND dept = 'eng'` at **4.73x** (0.097 against 0.020 ms), because only
    // the unindexed fallback rung could seed either, and that rung takes the conjunct WRITTEN
    // first. With `age` range-indexed, both spellings now rank it by selectivity and pick it
    // (item 489).
    let eq_cand = |i: usize, c: &Expr| -> Option<(usize, f64)> {
        let (k, v) = seek_target(c)?;
        ((idx.has_hash_index(&k) || idx.has_range_index(&k))
            && seek_beats_scan(idx, &k, CompareOp::Eq, &v))
        .then(|| {
            (
                i,
                idx.seed_fraction(&k, CompareOp::Eq, &v).unwrap_or(f64::MAX),
            )
        })
    };
    let range_cand = |i: usize, c: &Expr| -> Option<(usize, f64)> {
        let (k, op, v) = range_seek_target(c)?;
        (idx.has_range_index(&k) && seek_beats_scan(idx, &k, op, &v))
            .then(|| (i, idx.seed_fraction(&k, op, &v).unwrap_or(f64::MAX)))
    };
    let most_selective = |ranked: &mut dyn Iterator<Item = (usize, f64)>| {
        ranked.min_by(|a, b| a.1.total_cmp(&b.1)).map(|(i, _)| i)
    };
    // An id equality first, and unconditionally: `element_id(n) = '<id>'` keeps AT MOST
    // one row, so no index statistic can beat it and there is nothing to rank. It sits
    // above the indexed-equality rung for that reason, not by convention.
    let pick = conjuncts
        .iter()
        .position(|c| id_seek_target(c).is_some())
        .or_else(|| {
            most_selective(
                &mut conjuncts
                    .iter()
                    .enumerate()
                    .filter_map(|(i, c)| eq_cand(i, c)),
            )
        })
        .or_else(|| {
            most_selective(
                &mut conjuncts
                    .iter()
                    .enumerate()
                    .filter_map(|(i, c)| range_cand(i, c)),
            )
        })
        // A MULTI-VALUE conjunct sits BELOW an indexed eq/range and ABOVE the unindexed-eq fallback.
        // Below, because a single indexed seek on a selective key beats a union of them and because
        // keeping that rung first leaves every existing plan untouched. Above, because the fallback's
        // "seek" is a typed COLUMN SCAN, and a real indexed union beats a scan — which is the whole
        // gap: `WHERE k IN [33 items] AND other > 5` with only `k` indexed measured 5.64ms against
        // 0.08ms for the same `IN` alone, a 69x cost for the extra conjunct, because no rung could
        // seed from the `IN`.
        .or_else(|| {
            conjuncts.iter().position(|c| {
                multi_eq_target(c).is_some_and(|(k, vs)| multi_seek_worth_it(&k, &vs, idx))
            })
        })
        .or_else(|| conjuncts.iter().position(|c| eq_worth_it(c)))?;
    let seed = if let Some(ext) = id_seek_target(conjuncts[pick]) {
        Seed::Id(ext)
    } else if let Some((k, v)) = seek_target(conjuncts[pick]) {
        Seed::Index(k, v)
    } else if let Some((k, vs)) =
        multi_eq_target(conjuncts[pick]).filter(|(k, vs)| multi_seek_worth_it(k, vs, idx))
    {
        Seed::Multi(k, vs)
    } else {
        let (k, op, v) = range_seek_target(conjuncts[pick])?;
        Seed::Range(k, op, v, None)
    };
    // Residual: the other conjuncts, re-`AND`ed (or `None` if the seed was the only
    // one besides itself — i.e. exactly two conjuncts leaves a lone residual).
    let residual = conjuncts
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != pick)
        .map(|(_, c)| (*c).clone())
        .reduce(|a, b| Expr::And(Box::new(a), Box::new(b)));
    Some((seed, residual))
}

/// The external EDGE id a predicate pins the element at `slot` to — `element_id(r) = '<id>'`
/// in either operand order — or `None`. The edge twin of [`id_seek_target`], which looks only
/// at slot 0; this takes the slot, because a bound edge lives one slot above its hop's input.
///
/// A STRING only, for `id_seek_target`'s reason: an external id IS a string, so a numeric
/// comparand matches nothing and seeding from it would invent a row.
fn edge_id_pin(pred: &Expr, slot: usize) -> Option<String> {
    let Expr::Compare {
        op: CompareOp::Eq,
        left,
        right,
    } = pred
    else {
        return None;
    };
    let (call, v) = match (left.as_ref(), right.as_ref()) {
        (e, Expr::Lit(v)) => (e, v),
        (Expr::Lit(v), e) => (e, v),
        _ => return None,
    };
    let Expr::Call { name, args } = call else {
        return None;
    };
    if name != "element_id" || args.len() != 1 || !matches!(args[0], Expr::Slot(s) if s == slot) {
        return None;
    }
    match v {
        Value::Str(s) => Some(s.to_string()),
        _ => None,
    }
}

/// Does any CONJUNCT of `pred` pin the edge at `slot`?
///
/// Conjuncts only, and that is a soundness bound rather than a simplification. A DISJUNCTION
/// keeps rows the pinned edge could never produce — `element_id(r) = 'a' OR r.w = 1` — so
/// narrowing the seed from one arm of an `Or` would LOSE rows, the one direction a seed must
/// never go.
fn edge_id_pin_in_conjunction(pred: &Expr, slot: usize) -> Option<String> {
    match pred {
        Expr::And(a, b) => {
            edge_id_pin_in_conjunction(a, slot).or_else(|| edge_id_pin_in_conjunction(b, slot))
        }
        other => edge_id_pin(other, slot),
    }
}

/// The `Scan` driving a hop, seen through a predicate the pushdown arm may already have put
/// between them: `(the scan's label, that intervening filter)`.
///
/// The intervening `Filter` matters for termination as much as for coverage. On a conjunction
/// like `element_id(r) = 'e2' AND a.k > 0` the pushdown arm fires FIRST and lands the slot-0
/// half below the hop, so by the time item 620 sees the shape the hop's input is
/// `Filter(Scan)` rather than `Scan`. Accepting that form is what lets the fixpoint reach the
/// seed on the next pass instead of giving up.
fn scan_under(p: &Plan) -> Option<(Option<String>, Option<Expr>)> {
    match p {
        Plan::Scan { label } => Some((label.clone(), None)),
        Plan::Filter { input, pred } => match input.as_ref() {
            Plan::Scan { label } => Some((label.clone(), Some(pred.clone()))),
            _ => None,
        },
        _ => None,
    }
}

/// Seed the ONE node a pinned-edge-id hop can start from (item 620).
///
/// `Filter(… element_id(r) = '<id>' …)(Expand{from: 0, bind_edge}(Scan{label}))` drives from
/// EVERY node to find one edge. The edge's id names its endpoints, so exactly ONE node can
/// produce it — [`Plan::EdgeEndpointSeed`] is that node, and the hop then expands a single
/// node's degree instead of the whole graph.
///
/// **Every filter is left exactly where it was, and that is the whole safety argument.** This
/// narrows a SEED; the filters still decide which rows survive. So the hop's output is a
/// SUPERSET of the query's rows before them and identical after, and the SLOT LAYOUT is
/// untouched — `Expand` still appends the edge and the landing node at the same indices, so
/// every downstream slot reference means what it meant before. (The TS seed layer has this
/// property by construction; item 618 records why that makes it the safer of the two designs.)
///
/// Called BEFORE `apply_local`'s match rather than as an arm of it, deliberately. The shape
/// spans three plan levels while the arms dispatch on one, and the arm position this needed
/// sits directly above an unguarded catch-all `bind_edge: true` arm — so as an arm its
/// correctness depended on ORDER. This way it does not.
///
/// ONE intervening filter is accepted, and it is not a nicety: a landing node's LABEL lowers
/// to exactly one `Filter(IsLabeled{slot})` between the hop and this predicate, and the
/// filter-merge rule declines to fuse the two because an `element_id` call can raise. Without
/// it `MATCH (a:P)-[r:R]->(b:P) WHERE element_id(r) = $x` would keep scanning while the
/// unlabelled spelling seeded — a ~200x cliff between two spellings of one query, which is the
/// class `spelling_probe` exists to catch.
///
/// TERMINATION: after the rewrite the hop's input is an `EdgeEndpointSeed`, which `scan_under`
/// does not accept, so this returns `None` on the next fixpoint pass.
///
/// Declines, each because the seed would otherwise be a SUBSET and LOSE rows — the one
/// direction a seed must never go:
///
/// - **`Dir::Both`**: a `Both` expand over a full scan yields the edge from BOTH endpoints,
///   i.e. TWICE. Measured on the probe fixture: 2 rows, where one seeded endpoint gives 1.
/// - **`double_loops`**: the same duplication for a self-loop.
/// - **an `Or`**: see [`edge_id_pin_in_conjunction`].
/// - **a `from` other than 0, a non-`Scan` driver, or `bind_edge: false`** (with no edge slot
///   there is no `element_id(r)` to pin).
fn seed_from_pinned_edge_id(plan: &Plan) -> Option<Plan> {
    let Plan::Filter { input, pred } = plan else {
        return None;
    };
    // Zero or ONE intervening filter between this predicate and the hop.
    let (mid, hop) = match input.as_ref() {
        Plan::Filter {
            input: deeper,
            pred: mid,
        } => (Some(mid.clone()), deeper.as_ref()),
        other => (None, other),
    };
    let Plan::Expand {
        input: ein,
        from: 0,
        dir,
        edge_label,
        bind_edge: true,
        double_loops: false,
    } = hop
    else {
        return None;
    };
    let source_end = match dir {
        crate::ir::Dir::Out => true,
        crate::ir::Dir::In => false,
        crate::ir::Dir::Both => return None,
    };
    let (label, below) = scan_under(ein)?;
    // With `bind_edge`, `Expand` appends the edge at its input's width. Asking `width` rather
    // than assuming 1 keeps this right if the driver ever widens.
    let ext = edge_id_pin_in_conjunction(pred, width(ein))?;

    let seed = Plan::EdgeEndpointSeed {
        ext,
        source_end,
        label,
    };
    // A predicate the pushdown arm had already landed on the scan keeps its place over the
    // seed, so it still runs on the one node this produces.
    let seeded = match below {
        Some(p) => Plan::Filter {
            input: Box::new(seed),
            pred: p,
        },
        None => seed,
    };
    let hop = Plan::Expand {
        input: Box::new(seeded),
        from: 0,
        dir: *dir,
        edge_label: edge_label.clone(),
        bind_edge: true,
        double_loops: false,
    };
    let inner = match mid {
        Some(p) => Plan::Filter {
            input: Box::new(hop),
            pred: p,
        },
        None => hop,
    };
    Some(Plan::Filter {
        input: Box::new(inner),
        pred: pred.clone(),
    })
}

/// The external id a predicate pins slot 0 to — `element_id(n) = '<id>'` in either
/// operand order — or `None` if it is not that shape. The GQL spelling of a point lookup
/// by id, and the only thing in the crate besides the Gremlin parser that can produce a
/// [`Plan::NodeSeed`].
///
/// Four preconditions, each of which keeps the rewrite a no-op ON THE ROWS rather than a
/// guess. Declining always leaves `Filter(Scan)`, which is correct by construction, so
/// every one of these is safe to decline on:
///
/// - **`Eq` only.** A `NodeSeed` takes a SET of ids, not an interval, so a range over an
///   id has no seed to lower to.
/// - **the argument must be `Slot(0)`** — the slot this `Scan` produces. `element_id(m)`
///   for any other slot is a different element and must keep scanning. **This guard is
///   DEFENSIVE and currently unobservable: mutation (item 617) removed it and every test
///   passed.** The reason is structural, not a coverage gap — both call sites sit in the
///   `Plan::Scan` arm, where the input width is 1, so `Slot(0)` is the only slot that
///   exists and no predicate reading another can arrive. Kept, because it is what makes
///   this function safe to call from a WIDER position later (over a `Join`, say); do not
///   read its surviving mutant as proof it is dead.
/// - **the literal must be a STRING.** An external id IS a string, so under the value
///   contract's cross-type `=` (see [[cross-type-comparison-no-error]]) `element_id(n) = 5`
///   matches NOTHING. Declining answers that correctly; seeding `"5"` would INVENT a match
///   that the scan would never have found.
/// - **NULL declines** for the same reason: the predicate is UNKNOWN, which keeps no rows.
///
/// # The edge twin
///
/// **BOTH HALVES ARE BUILT, and item 619 is CLOSED (item 650).** This header, and matching
/// comments in `exec.rs` and `exec::evaluator`, carried "PRICED AND NOT BUILT" / "NOT FIXED"
/// long after the code existed. The warnings outlived what they described.
///
/// - **Half (1), the seed:** [`edge_id_pin`] seeds
///   `MATCH ()-[r:R]->() WHERE element_id(r) = '<id>'`.
/// - **Half (2), the per-row materialization:** `exec::try_filter_keep_element_id` compares
///   over a BORROWED `&str`, so no `GStr` is cloned and no `Value::Str` is boxed per row.
///
/// Re-measured, `element_id_cost_by_frontier`, 100,000 nodes / 100,000 edges, min of 9. The
/// plan shape is asserted rather than inferred from the duration — a seeded plan and a cheap
/// walk are indistinguishable by time:
///
/// | case | total | plan |
/// | --- | --- | --- |
/// | the walk alone, no predicate (the FLOOR) | 340.6 µs | walk |
/// | `element_id(r) = '<miss>'` | **0.6 µs** | SEEDED |
///
/// **568x the floor**, where 619's table recorded 2,274 µs.
///
/// ## Half (2) was REAL, and the keep-pass is what removed it
///
/// Priced without un-building anything: `try_filter_keep_element_id` declines every operator
/// but `Eq`/`Ne`, so an ORDERING comparison on the same expression routes to the general path
/// and prices exactly the per-row clone-and-box 619 named. Far side of a hop — the one shape
/// that cannot be seeded, so both sides pay the identical walk:
///
/// | far-side filter after a hop | ns/row | path |
/// | --- | --- | --- |
/// | `element_id(b) = '<miss>'` | **5.71** | keep-pass |
/// | `b.w = <miss>` (typed column) | 5.72 | keep-pass |
/// | `element_id(b) > '<lit>'` | **25.20** | general |
/// | `b.s > '<lit>'` (string column) | 7.08 | general |
///
/// So the keep-pass is **4.4x** on this shape and brings `element_id` to parity with a typed
/// column read (5.71 against 5.72). On the general path the materialization is still visible
/// at **3.6x** a comparable string-column read — about 6x once the ~3.1 ns/row walk floor is
/// subtracted from both, which is the effect 619 measured end to end.
///
/// ## What is still open, and it is small
///
/// The keep-pass covers `Eq`/`Ne` only, for a stated reason: an ordering comparison on an id
/// is a string ordering under the value contract's total order, which that pass does not
/// reproduce. So `element_id(x) <ordering> '<lit>'` still pays 25.20 ns/row against 7.08 for
/// the string-column equivalent. Real, newly measured, and much smaller than 619's headline —
/// an ordering comparison on an opaque external id is also a rare thing to write.
///
/// **`GStr` is why the remaining cost is bounded.** It is a 16-byte German string with a
/// 12-byte INLINE capacity: a short id is copied by value and `clone` allocates nothing, and
/// past the cap `clone` is one relaxed atomic increment plus a matching decrement on drop
/// (Arc's pattern), not a copy. Both were measured — a 36-char UUID-length fixture built
/// through `from_ndjson`, since the test `Builder` mints its own ids and cannot express one —
/// and the heap-backed case tracks the inline one (5.63 against a 5.76 control, 3.09 floor).
/// So a symbolic-`Expr` rewrite resolving the id once per batch would buy, at most, the
/// ordering case above. Price it against that number, not against 619's 2,274 µs.
/// The literal an `element_id(n) = <literal>` disjunct compares against (either operand order), or
/// `None` when the disjunct is anything else.
fn id_eq_comparand(pred: &Expr) -> Option<&Value> {
    let Expr::Compare {
        op: CompareOp::Eq,
        left,
        right,
    } = pred
    else {
        return None;
    };
    let (call, v) = match (left.as_ref(), right.as_ref()) {
        (e, Expr::Lit(v)) => (e, v),
        (Expr::Lit(v), e) => (e, v),
        _ => return None,
    };
    let Expr::Call { name, args } = call else {
        return None;
    };
    (name == "element_id" && args.len() == 1 && matches!(args[0], Expr::Slot(0))).then_some(v)
}

fn id_seek_target(pred: &Expr) -> Option<Vec<String>> {
    // `element_id(n) IN [ … ]` (item 2879): a literal list of ids seeds the same `NodeSeed`, one id per
    // DISTINCT string element. A native scan filtered the whole label instead — 9.4 ms for 10,000 ids
    // over 200,000 nodes and 8.2 for 1,000, flat in the list because it was a full scan, where TS seeds
    // (1.9). Exactness, element by element: a DUPLICATE is dropped, because `IN` is membership and
    // `NodeSeed` would emit the node twice (it serves Gremlin's `g.V('a','a')`, which keeps both); a
    // non-string matches no external id, and a NULL only turns a miss into UNKNOWN, which `WHERE` drops
    // — so dropping either keeps exactly the rows the filter keeps.
    if let Expr::In { needle, haystack } = pred {
        let Expr::Call { name, args } = needle.as_ref() else {
            return None;
        };
        if name != "element_id" || args.len() != 1 || !matches!(args[0], Expr::Slot(0)) {
            return None;
        }
        let Expr::Lit(Value::List(items)) = haystack.as_ref() else {
            return None;
        };
        let mut seen = std::collections::HashSet::new();
        let ids: Vec<String> = items
            .iter()
            .filter_map(|v| match v {
                Value::Str(s) => Some(s.to_string()),
                _ => None,
            })
            .filter(|s| seen.insert(s.clone()))
            .collect();
        return Some(ids);
    }
    // The `OR`-chain spelling (item 2880): `element_id(n) = 'a' OR element_id(n) = 'b' …`, which is also
    // what GQL lowers a SHORT `IN` list to — `IN ['v1','v2']` and a 17-element list both reached the
    // planner as `Or` chains and scanned the label, so item 2879's `In` arm only ever saw long lists.
    // Every disjunct must be an `element_id(n) = <literal>`, in either operand order; anything else
    // declines the whole chain, because seeding from SOME arms of an `Or` would lose the others' rows. A
    // non-string comparand contributes nothing, for the `In` arm's reasons, and duplicates are dropped.
    if let Expr::Or(_, _) = pred {
        let mut disjuncts = Vec::new();
        flatten_or(pred.clone(), &mut disjuncts);
        let mut seen = std::collections::HashSet::new();
        let mut ids = Vec::new();
        for d in &disjuncts {
            if let Value::Str(s) = id_eq_comparand(d)? {
                if seen.insert(s.to_string()) {
                    ids.push(s.to_string());
                }
            }
        }
        return Some(ids);
    }
    let Expr::Compare {
        op: CompareOp::Eq,
        left,
        right,
    } = pred
    else {
        return None;
    };
    let (call, v) = match (left.as_ref(), right.as_ref()) {
        (e, Expr::Lit(v)) => (e, v),
        (Expr::Lit(v), e) => (e, v),
        _ => return None,
    };
    let Expr::Call { name, args } = call else {
        return None;
    };
    if name != "element_id" || args.len() != 1 || !matches!(args[0], Expr::Slot(0)) {
        return None;
    }
    match v {
        Value::Str(s) => Some(vec![s.to_string()]),
        _ => None,
    }
}

fn seek_target(pred: &Expr) -> Option<(String, Value)> {
    let Expr::Compare {
        op: CompareOp::Eq,
        left,
        right,
    } = pred
    else {
        return None;
    };
    // One side must be a literal, the other a (possibly dotted) property PATH on
    // slot 0. Both spellings; a dotted `n.rec.sub` seeds a dotted IndexSeek.
    let (path_expr, v) = match (left.as_ref(), right.as_ref()) {
        (e, Expr::Lit(v)) => (e, v),
        (Expr::Lit(v), e) => (e, v),
        _ => return None,
    };
    prop_path(path_expr).map(|k| (k, v.clone()))
}

/// The dotted property path an expression reads on slot 0, or `None` if it is not
/// a slot-0 property/field chain. `n.age` → `"age"`, `n.meta.city` → `"meta.city"`.
fn prop_path(e: &Expr) -> Option<String> {
    match e {
        Expr::Prop { slot: 0, key } => Some(key.clone()),
        Expr::Field { base, key } => Some(format!("{}.{key}", prop_path(base)?)),
        // A CONSTANT STRING SUBSCRIPT IS THE SAME SEGMENT AS A DOT (item 956). `base['y']` and
        // `base.y` read the same cell on every base kind a segment can meet — measured, not read
        // off this file: record `Str("hit")`/`Str("hit")`, and scalar, absent, number and list
        // all `Null`/`Null` (`bracketseek_955 EQUIV=1`). Before this, `p.meta['city']` could not
        // produce a path, so it never seeded and fell to `Filter { Scan }` where the dotted
        // spelling got `IndexSeek { key: "meta.city" }` — **3.47x** over 200,000 nodes for the
        // identical 50,000 rows, which is the equivalent-spelling cliff this engine is named for.
        //
        // `elem` MUST be `Plain`. A `Node`/`Edge` elem means the base is a group-variable list and
        // `x[i].prop` resolves an ELEMENT property — a different operation, and folding it into a
        // property path would seed an index for a key the row does not have.
        //
        // A NUMERIC subscript is deliberately absent: a list position is not a property-path
        // segment, there is no dotted spelling of it (`p.lst.0` does not parse), and no index is
        // ever keyed that way.
        Expr::Index {
            base,
            index,
            elem: ElemKind::Plain,
        } => match index.as_ref() {
            Expr::Lit(Value::Str(k)) => Some(format!("{}.{k}", prop_path(base)?)),
            _ => None,
        },
        _ => None,
    }
}

/// A range comparison with its operands swapped — used to normalize
/// `lit <op> prop` to `prop <op'> lit`.
fn flip_range(op: CompareOp) -> CompareOp {
    match op {
        CompareOp::Lt => CompareOp::Gt,
        CompareOp::Gt => CompareOp::Lt,
        CompareOp::Le => CompareOp::Ge,
        CompareOp::Ge => CompareOp::Le,
        // Not range ops; range_seek_target never reaches here.
        CompareOp::Eq | CompareOp::Ne => op,
    }
}

/// If `pred` is a RANGE comparison (`<`,`<=`,`>`,`>=`) between slot-0's property
/// and a literal — in either spelling — return `(key, op, value)` oriented with
/// the property on the left (`prop <op> value`). Flipping the op for the
/// `lit <op> prop` spelling is load-bearing: else `5 < n` never seeks.
/// A PREFIX predicate's key and literal — `starts_with(n.k, 'p')` (item 1027).
///
/// `STARTS WITH` lowers to a scalar `Call`, so neither `seek_target` nor `range_seek_target` can
/// see it and the predicate could not reach a range index. Item 1026 made that visible rather than
/// theoretical: once a bounded interval seeded, the explicit `>= p AND < succ(p)` spelling went
/// 153x faster and left its own prefix twin **95x behind** — two spellings of one question, which
/// is the defect class this planner is most careful about.
fn prefix_seek_target(pred: &Expr) -> Option<(String, crate::gstr::GStr)> {
    let Expr::Call { name, args } = pred else {
        return None;
    };
    if name != "starts_with" || args.len() != 2 {
        return None;
    }
    let [subject, Expr::Lit(Value::Str(p))] = args.as_slice() else {
        return None;
    };

    Some((prop_path(subject)?, p.clone()))
}

/// The first string that is NOT prefixed by `p`, so `[p, prefix_upper(p))` covers exactly the
/// strings starting with `p` — or `None` when no such bound exists.
///
/// Increments the last CHARACTER, not the last byte: a byte increment can land mid-sequence and
/// produce invalid UTF-8. `None` for an empty prefix (every string starts with it, so there is no
/// upper bound and nothing to seek) and for one ending at `char::MAX` (nothing above it).
///
/// Exactness is NOT relied on. The caller keeps the `starts_with` filter above the seek, so the
/// bounds only have to be a SUPERSET and a wrong `succ` would cost rows, not correctness. The
/// surrounding family has shipped two wrong-answer bugs from clever bound arithmetic, so the
/// residual stays.
fn prefix_upper(p: &str) -> Option<String> {
    let last = p.chars().next_back()?;
    let bumped = char::from_u32(u32::from(last) + 1)?;
    let mut out = String::with_capacity(p.len() + 1);

    out.push_str(&p[..p.len() - last.len_utf8()]);
    out.push(bumped);

    Some(out)
}

fn range_seek_target(pred: &Expr) -> Option<(String, CompareOp, Value)> {
    let Expr::Compare { op, left, right } = pred else {
        return None;
    };
    if !matches!(
        op,
        CompareOp::Lt | CompareOp::Le | CompareOp::Gt | CompareOp::Ge
    ) {
        return None;
    }
    match (left.as_ref(), right.as_ref()) {
        (Expr::Prop { slot: 0, key }, Expr::Lit(v)) => Some((key.clone(), *op, v.clone())),
        (Expr::Lit(v), Expr::Prop { slot: 0, key }) => {
            Some((key.clone(), flip_range(*op), v.clone()))
        }
        _ => None,
    }
}

/// The local rules, tried in order at a single node.
/// Is this aggregate's value independent of the ORDER of the rows it folds?
///
/// `Count`, `Min` and `Max` are order-free, and the two percentiles sort internally. `Sum` and
/// `Avg` are order-free in arithmetic but NOT in floating point, and byte-identity with the TS
/// engine pins the summation order, so they are refused — as are `Collect`/`CollectList`, whose
/// dependence the `Collect` doc comment states outright ("in the group's row order, so a
/// preceding sort carries through"), and the stddevs, which are one-pass moment folds.
fn agg_is_order_free(a: &Agg) -> bool {
    matches!(
        a.func,
        AggFn::Count | AggFn::Min | AggFn::Max | AggFn::PercentileCont | AggFn::PercentileDisc
    )
}

/// Item 2681: in a FILTER's top-level conjunction, `PropertyExists(s, k)` is implied by a conjunct
/// comparing `Prop(s, k)` with a non-null literal: an ABSENT `k` reads NULL, a STORED null is NULL, and
/// a comparison with NULL is UNKNOWN for every operator (measured, `<>` included) — so the row is
/// dropped with or without the existence test, and otherwise the comparison decides alone. The test
/// cannot raise, so dropping it hides no fault. FILTER context only: as a VALUE, `And(false, ..)` and
/// `And(UNKNOWN, ..)` differ. Gremlin `values(k).is(gt(50))` lowers to exactly this pair once item 2678
/// moves the filter (`has(k, gt(50))` lowers to the comparison alone), and the extra pass held the
/// `is()` sum at 47 ms against `has()`'s 27.6. Returns the predicate without it, or `None`.
fn drop_implied_exists(pred: &Expr) -> Option<Expr> {
    // The guard runs on EVERY filter at every optimizer pass: decline without allocating unless the
    // predicate is a conjunction at all.
    if !matches!(pred, Expr::And(..)) {
        return None;
    }
    fn conjuncts<'a>(e: &'a Expr, out: &mut Vec<&'a Expr>) {
        match e {
            Expr::And(a, b) => {
                conjuncts(a, out);
                conjuncts(b, out);
            }
            other => out.push(other),
        }
    }
    let mut cs = Vec::new();
    conjuncts(pred, &mut cs);
    if cs.len() < 2 {
        return None;
    }
    let rejects_null_on = |c: &Expr, slot: usize, key: &str| match c {
        Expr::Compare { left, right, .. } => {
            let on =
                |x: &Expr| matches!(x, Expr::Prop { slot: s, key: k } if *s == slot && k == key);
            let lit = |x: &Expr| matches!(x, Expr::Lit(v) if !v.is_null());
            (on(left) && lit(right)) || (lit(left) && on(right))
        }
        _ => false,
    };
    let implied = |c: &Expr| match c {
        Expr::PropertyExists { slot, key } => cs
            .iter()
            .any(|o| !std::ptr::eq(*o, c) && rejects_null_on(o, *slot, key)),
        _ => false,
    };
    if !cs.iter().any(|c| implied(c)) {
        return None;
    }
    let kept: Vec<&Expr> = cs.iter().copied().filter(|c| !implied(c)).collect();
    let mut it = kept.into_iter().cloned();
    let first = it.next()?;
    Some(it.fold(first, |acc, c| Expr::And(Box::new(acc), Box::new(c))))
}

/// Item 2686: `Filter(PropertyExists(s, k)) <- OrderPage <- Filter(.. AND PropertyExists(s, k) ..)`
/// drops the upper filter. A page only DROPS and reorders rows — it never rewrites a slot — so every
/// row reaching the upper filter passed the lower conjunct already, and the test cannot raise. Gremlin
/// `order().by('n')..values('n')` lowers to exactly this pair (`by` guards below, `values` above), and
/// the upper one hid the projection from `project_of_page_key`.
fn exists_already_below_page(input: &Plan, pred: &Expr) -> bool {
    let Expr::PropertyExists { slot, key } = pred else {
        return false;
    };
    let Plan::OrderPage { input: below, .. } = input else {
        return false;
    };
    let Plan::Filter { pred: lower, .. } = below.as_ref() else {
        return false;
    };
    fn has(e: &Expr, slot: usize, key: &str) -> bool {
        match e {
            Expr::And(a, b) => has(a, slot, key) || has(b, slot, key),
            Expr::PropertyExists { slot: s, key: k } => *s == slot && k == key,
            _ => false,
        }
    }
    has(lower, *slot, key)
}

/// Is `e` the property read `Prop(slot, key)` that `p` is? (`Expr` has no `PartialEq`.)
fn expr_is_prop(p: &Expr, e: &Expr) -> bool {
    matches!((p, e), (Expr::Prop { slot: a, key: x }, Expr::Prop { slot: b, key: y }) if a == b && x == y)
}

/// Item 2700: `Project [Prop(s, k)] <- OrderPage(keys over 2+ DISTINCT properties of slot s, one of them
/// k)` — Gremlin `order().by('k', desc).by('n').limit(10).values('n')` — becomes `Project [Slot j] <-
/// OrderPage(keys over Slots) <- Project [each distinct key property]`, which the multi-key hop top-K
/// (item 2699) answers. Exact: the inner projection keeps every row one for one and a property read
/// cannot raise; the keys read the same values; and rows tying on EVERY key carry the same value of each
/// key — the projected one among them — so which of them a limit keeps is invisible. One distinct key is
/// item 2686's. Returns the inner projection's items and the projected key's position, or `None`.
fn project_of_multi_page_keys(input: &Plan, items: &[(String, Expr)]) -> Option<(AggKeys, usize)> {
    let [(_, item @ Expr::Prop { slot, .. })] = items else {
        return None;
    };
    let Plan::OrderPage { keys, .. } = input else {
        return None;
    };
    let mut props: Vec<&Expr> = Vec::new();
    for k in keys {
        let Expr::Prop { slot: s, .. } = &k.expr else {
            return None;
        };
        if s != slot {
            return None;
        }
        if !props.iter().any(|p| expr_is_prop(p, &k.expr)) {
            props.push(&k.expr);
        }
    }
    if props.len() < 2 {
        return None;
    }
    let item_at = props.iter().position(|p| expr_is_prop(p, item))?;
    let key_props = props
        .into_iter()
        .enumerate()
        .map(|(i, p)| (format!("__k{i}"), p.clone()))
        .collect();
    Some((key_props, item_at))
}

/// Item 2686: `Project [Prop(s, k)] <- OrderPage(every key Prop(s, k))` — Gremlin
/// `order().by('n').limit(10).values('n')` — is `OrderPage(every key Slot 0) <- Project [Prop(s, k)]`,
/// which is how GQL `RETURN z.n AS n ORDER BY n LIMIT 10` already plans. Exact: the projection keeps
/// every row one for one; a property read cannot raise, so evaluating it on every row rather than on
/// the page's survivors hides no fault; each key reads the same value before and after; and rows the
/// sort ties are rows whose projected value is EQUAL, so which of them survives a limit is invisible
/// in the output. The page's other fields carry over. The GQL shape's routes took 0.78 ms at fanout 6
/// where the Gremlin shape's streamed top-K (item 2656) took 98.
fn project_of_page_key(input: &Plan, items: &[(String, Expr)]) -> bool {
    let [(_, Expr::Prop { slot, key })] = items else {
        return false;
    };
    let Plan::OrderPage { keys, .. } = input else {
        return false;
    };
    !keys.is_empty()
        && keys
            .iter()
            .all(|k| matches!(&k.expr, Expr::Prop { slot: s, key: kk } if s == slot && kk == key))
}

/// Item 2713: may a `sample(n)` over this input become a `limit(n)` under a bare `count(*)`? Any `n`-row subset
/// counts `min(n, |X|)`, so WHICH rows are kept cannot be observed. But a limit STOPS reading `X` where the
/// sample reads all of it, so `X` must be unable to raise on a row the limit never reaches — scans, seeks,
/// plain hops and label / property-existence filters only. No var-length (its per-source hop budget raises;
/// item 2712), no projection, no general predicate. `out()x3.sample(10).count()` held every row: 332 MiB.
fn sample_chain_cannot_raise(p: &Plan) -> bool {
    match p {
        Plan::Scan { .. } | Plan::IndexSeek { .. } | Plan::RangeSeek { .. } => true,
        Plan::Expand { input, .. } => sample_chain_cannot_raise(input),
        Plan::Filter { input, pred } => {
            matches!(pred, Expr::IsLabeled { .. } | Expr::PropertyExists { .. })
                && sample_chain_cannot_raise(input)
        }
        _ => false,
    }
}

/// Item 2710: `Aggregate(keys, aggs reading only Slot 1) <- Unwind(list: Slot 0, var_slot: 1, no ordinal) <-
/// Aggregate(no keys, one non-DISTINCT Gremlin `Collect(e)`) <- X` — Gremlin `values(k).fold().unfold()` under an
/// aggregate — is the aggregate over `Project [e] <- X` with its reads moved to `Slot 0`. Exact: Gremlin's `fold`
/// (`AggFn::Collect`, unlike GQL's null-skipping `collect_list`) gathers EVERY row's `e`, nulls included, in
/// stream order, and `unfold` emits each element as one row; an empty `X` folds to `[]`, which unfolds to no
/// rows, as `Project <- X` gives; `e` is evaluated once per row of `X` either way. The outer aggregate must not
/// read the list itself (`Slot 0`). `values('n').fold().unfold().sum()` built the 4.3M-element list: 3.7 GB at
/// fanout 6, then `E_RESOURCE_EXHAUSTED`. Returns the projected input, or `None`.
fn fold_unfold_input(input: &Plan, keys: &[(String, Expr)], aggs: &[Agg]) -> Option<Plan> {
    let Plan::Unwind {
        input: folded,
        list,
        var_slot: 1,
        ordinal: None,
    } = input
    else {
        return None;
    };
    if !matches!(list.as_ref(), Expr::Slot(0)) {
        return None;
    }
    let Plan::Aggregate {
        input: x,
        keys: inner_keys,
        aggs: inner_aggs,
    } = folded.as_ref()
    else {
        return None;
    };
    let [fold] = inner_aggs.as_slice() else {
        return None;
    };
    if !inner_keys.is_empty() || fold.func != AggFn::Collect || fold.distinct {
        return None;
    }
    let e = fold.arg.as_ref()?;
    let elem_only = |x: &Expr| crate::exec::fastpath::refs_only_slot(x, 1);
    if !keys.iter().all(|(_, k)| elem_only(k))
        || !aggs.iter().all(|a| a.arg.as_ref().is_none_or(elem_only))
    {
        return None;
    }
    Some(Plan::Project {
        input: x.clone(),
        items: vec![("unfold".to_string(), e.clone())],
    })
}

/// Item 2729: is `a` a non-DISTINCT `count(Slot s)` of an element the input BINDS on every row? In a chain of
/// scans, seeks, filters and plain `Expand`s every slot is a node or an edge the walk produced — never NULL (no
/// OPTIONAL operator, no projection) — so counting it counts rows. NOT through a var-length hop (its count route
/// and its materializing walk disagree on the trail budget — item 2712). `MATCH (a)-[e:E]->(x)-[f:E]->(z) RETURN
/// count(e)` keyed through the materialized rows: 9.8 ms against `count(*)`'s 0.50 at fanout 6.
fn counts_a_bound_element(a: &Agg, input: &Plan) -> bool {
    fn plain_chain(p: &Plan) -> bool {
        match p {
            Plan::Scan { .. } | Plan::IndexSeek { .. } | Plan::RangeSeek { .. } => true,
            Plan::Filter { input, .. } | Plan::Expand { input, .. } => plain_chain(input),
            _ => false,
        }
    }
    matches!((a.func, &a.arg, a.distinct), (AggFn::Count, Some(Expr::Slot(s)), false) if *s < width(input))
        && plain_chain(input)
}

/// Item 2728: does `e` read only slots `allowed` accepts? Conservative: an expression kind it does not know
/// counts as reading a forbidden slot.
fn reads_only(e: &Expr, allowed: &dyn Fn(usize) -> bool) -> bool {
    let r = |x: &Expr| reads_only(x, allowed);
    match e {
        Expr::Slot(n)
        | Expr::Prop { slot: n, .. }
        | Expr::PropertyExists { slot: n, .. }
        | Expr::IsLabeled { slot: n, .. } => allowed(*n),
        Expr::Lit(_) | Expr::Param(_) => true,
        Expr::Compare { left, right, .. }
        | Expr::Arith { left, right, .. }
        | Expr::And(left, right)
        | Expr::Or(left, right)
        | Expr::Xor(left, right) => r(left) && r(right),
        Expr::Not(x) => r(x),
        Expr::IsNull { expr, .. } => r(expr),
        Expr::In { needle, haystack } => r(needle) && r(haystack),
        Expr::Call { args, .. } | Expr::List { items: args } => args.iter().all(r),
        Expr::Case {
            branches,
            otherwise,
        } => branches.iter().all(|(c, v)| r(c) && r(v)) && otherwise.as_deref().is_none_or(r),
        _ => false,
    }
}

/// Item 2728: item 2710 with a GROUP KEY. `Aggregate(outer) <- Unwind(list: Slot k, var_slot: k + 1, no ordinal) <-
/// Aggregate(k keys K, one non-DISTINCT `Collect(e)` / `CollectList(e)`) <- X` — GQL `WITH a, collect(z.k) AS l FOR v
/// IN l RETURN ..` — is the outer aggregate over `Project [K.., e] <- X` (for `CollectList`, which skips NULLs, over
/// `Filter(e IS NOT NULL)` first), its reads of the element moved from slot `k + 1` to `k`. The unwound rows are
/// exactly the `(key, element)` pairs of `X`'s rows — but in ROW order rather than GROUP-major order, so only an
/// outer aggregate that cannot see order is admitted: `count`, `min`, `max` (DISTINCT or not). A float `sum` / `avg`
/// would re-associate, and a `collect` would reorder its list. The outer aggregate must not read the list (slot
/// `k`). Keys and `e` are evaluated once per row of `X` either way, so the same evaluations raise. Returns the
/// projected input and `k`.
fn keyed_collect_unwind(
    input: &Plan,
    keys: &[(String, Expr)],
    aggs: &[Agg],
) -> Option<(Plan, usize)> {
    let Plan::Unwind {
        input: folded,
        list,
        var_slot,
        ordinal: None,
    } = input
    else {
        return None;
    };
    let Plan::Aggregate {
        input: x,
        keys: inner_keys,
        aggs: inner_aggs,
    } = folded.as_ref()
    else {
        return None;
    };
    let k = inner_keys.len();
    if k == 0 || *var_slot != k + 1 || !matches!(list.as_ref(), Expr::Slot(s) if *s == k) {
        return None;
    }
    let [fold] = inner_aggs.as_slice() else {
        return None;
    };
    if !matches!(fold.func, AggFn::Collect | AggFn::CollectList) || fold.distinct {
        return None;
    }
    let e = fold.arg.as_ref()?;
    if !aggs
        .iter()
        .all(|a| matches!(a.func, AggFn::Count | AggFn::Min | AggFn::Max))
    {
        return None;
    }
    let not_list = |s: usize| s != k && s <= k + 1;
    if !keys.iter().all(|(_, x)| reads_only(x, &not_list))
        || !aggs
            .iter()
            .all(|a| a.arg.as_ref().is_none_or(|x| reads_only(x, &not_list)))
    {
        return None;
    }
    let x = if fold.func == AggFn::CollectList {
        Plan::Filter {
            input: x.clone(),
            pred: Expr::IsNull {
                expr: Box::new(e.clone()),
                negated: true,
            },
        }
    } else {
        x.as_ref().clone()
    };
    let mut items: Vec<(String, Expr)> = inner_keys.clone();
    items.push(("unwound".to_string(), e.clone()));
    Some((
        Plan::Project {
            input: Box::new(x),
            items,
        },
        k,
    ))
}

/// Item 2688: is this a Gremlin `dedup()` over a ONE-column input — `DistinctBy { key_slots: [0] }`
/// whose input is one slot wide? Then it keeps exactly the rows a whole-row `Distinct` keeps: both key
/// by `group_key_into` over that one column and keep the first occurrence. Only under an AGGREGATE,
/// which reads no lineage, so a traverser's path through the dedup is never observed. Gremlin
/// `values('k').dedup().count()` lowers to this and missed every DISTINCT route (49 ms at fanout 6
/// against `count(DISTINCT z.k)`'s 1.1). NOT `count(DISTINCT ..)`: a stored null is a value to
/// `dedup` and skipped by `count(DISTINCT)`.
fn one_column_dedup(input: &Plan) -> bool {
    matches!(input, Plan::DistinctBy { input: inner, key_slots }
        if key_slots.as_slice() == [0] && width(inner) == 1)
}

/// Item 2690: `Project [.. size(Slot j) ..] <- Aggregate(.. collect_list([DISTINCT] x) at j ..)`, where
/// slot `j` is read ONLY as `size(Slot j)` / `cardinality(Slot j)`, becomes the same aggregate with
/// `count([DISTINCT] x)` at `j` and those items reading `Slot j`. Exact: GQL `collect_list`
/// (`AggFn::CollectList`) SKIPS nulls, as `count(x)` does; under DISTINCT both dedup the non-null
/// values by `group_key_into`; an empty or all-null group is `[]` (size 0) and a count of 0; both are
/// numbers. Gremlin's `fold` (`AggFn::Collect`) KEEPS nulls and is item 2661's, not this. `RETURN
/// size(collect(DISTINCT z.k))` built every group's list to read its length: 104 ms at fanout 6
/// against `count(DISTINCT z.k)`'s 1.1. Any other read of the slot — or one the walker cannot
/// classify — keeps the list. Returns the new aggregates and items, or `None`.
fn size_of_collect_list(input: &Plan, items: &[(String, Expr)]) -> Option<(Vec<Agg>, AggKeys)> {
    let Plan::Aggregate { keys, aggs, .. } = input else {
        return None;
    };
    fn is_size_of(e: &Expr, j: usize) -> bool {
        matches!(e, Expr::Call { name, args }
            if matches!(name.as_str(), "size" | "cardinality")
                && matches!(args.as_slice(), [Expr::Slot(s)] if *s == j))
    }
    // Conservative: an expression it cannot classify counts as reading `j`.
    fn may_read(e: &Expr, j: usize) -> bool {
        match e {
            Expr::Slot(n)
            | Expr::Prop { slot: n, .. }
            | Expr::PropertyExists { slot: n, .. }
            | Expr::IsLabeled { slot: n, .. } => *n == j,
            Expr::Lit(_) | Expr::Param(_) => false,
            Expr::Compare { left, right, .. }
            | Expr::Arith { left, right, .. }
            | Expr::And(left, right)
            | Expr::Or(left, right)
            | Expr::Xor(left, right) => may_read(left, j) || may_read(right, j),
            Expr::Not(x) => may_read(x, j),
            Expr::IsNull { expr, .. } => may_read(expr, j),
            Expr::In { needle, haystack } => may_read(needle, j) || may_read(haystack, j),
            Expr::Call { args, .. } | Expr::List { items: args } => {
                args.iter().any(|a| may_read(a, j))
            }
            _ => true,
        }
    }
    let mut aggs = aggs.clone();
    let mut items = items.to_vec();
    let mut changed = false;
    for (i, agg) in aggs.iter_mut().enumerate() {
        let j = keys.len() + i;
        if agg.func != AggFn::CollectList || agg.arg.is_none() {
            continue;
        }
        let sized = items.iter().filter(|(_, e)| is_size_of(e, j)).count();
        if sized == 0
            || items
                .iter()
                .any(|(_, e)| !is_size_of(e, j) && may_read(e, j))
        {
            continue;
        }
        agg.func = AggFn::Count;
        for (_, e) in items.iter_mut() {
            if is_size_of(e, j) {
                *e = Expr::Slot(j);
            }
        }
        changed = true;
    }
    changed.then_some((aggs, items))
}

/// Item 2714: every expression an aggregate READS — its keys, then each argument that is present — in the
/// order item 2714's rule maps them back, so an outer aggregate can be handed to [`size_of_collect_list`] as
/// if its reads were a projection's items. An argument-less aggregate (`count(*)`) reads nothing.
fn outer_agg_reads(keys: &[(String, Expr)], aggs: &[Agg]) -> AggKeys {
    keys.iter()
        .cloned()
        .chain(
            aggs.iter()
                .filter_map(|a| a.arg.clone().map(|e| (a.name.clone(), e))),
        )
        .collect()
}

/// An aggregate's grouping keys: `(output name, expression)`.
type AggKeys = Vec<(String, Expr)>;

/// Item 2680: `Aggregate(keys, aggs) <- Project [one item e]`, every key and argument reading only the
/// projected value (`Slot(0)`) and `e` a slot, property or constant, is the aggregate with `e` inlined
/// over the projection's INPUT. Exact for the reasons item 2678 gives: the projection keeps rows one
/// for one, each key / argument evaluates the same value per row, and `e` cannot raise, so dropping
/// the projection hides no fault. Then the aggregate sees the chain itself — Gremlin
/// `values('k').is(gt(50)).sum()` (69 ms: its `sum` read a Project slot) reaches the fold's frontier
/// mode (item 2679) like `has('k', gt(50)).values('k').sum()`.
fn agg_through_project(
    input: &Plan,
    keys: &[(String, Expr)],
    aggs: &[Agg],
) -> Option<(AggKeys, Vec<Agg>)> {
    let Plan::Project { items, .. } = input else {
        return None;
    };
    let [(_, e)] = items.as_slice() else {
        return None;
    };
    // Item 2703: also an element's id / label (`element_id` / `element_label` of a slot — Gremlin `id()` /
    // `label()`), which item 2673 already treats as unable to raise. `label().groupCount()` groups on
    // it: 208 ms at fanout 6 through the projection, where the inlined key reaches the node-grouped
    // count (item 2702).
    let id_or_label = matches!(e, Expr::Call { name, args }
        if matches!(name.as_str(), "element_id" | "element_label")
            && matches!(args.as_slice(), [Expr::Slot(_)]));
    // Item 2724: anything `infallible` (a coalesce's CASE over existence tests), as well.
    if !id_or_label
        && !matches!(e, Expr::Slot(_) | Expr::Prop { .. } | Expr::Lit(_))
        && !infallible(e)
    {
        return None;
    }
    let inline = |x: &Expr| {
        if reads_slot_other_than_0(x) {
            None
        } else {
            crate::gremlin::subst_slot0(x, e)
        }
    };
    let keys = keys
        .iter()
        .map(|(n, k)| Some((n.clone(), inline(k)?)))
        .collect::<Option<Vec<_>>>()?;
    let aggs = aggs
        .iter()
        .map(|a| {
            Some(Agg {
                arg: match &a.arg {
                    None => None,
                    Some(x) => Some(inline(x)?),
                },
                ..a.clone()
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some((keys, aggs))
}

/// Items 2678 and 2774: a filter moves below a projection, per CONJUNCT, through a projection of any width.
/// (Item 2678 shipped the one-item form: Gremlin `values('k').is(gt(50)).count()` was 133x `has('k', gt(50))
/// .count()` natively — the filter sat above the projection, where no count route looks. Item 2774 generalised it.) A conjunct
/// moves below `Project [items]` when either
/// - every slot it reads names an item that is itself a plain `Slot(s)` — it is then the same conjunct with each
///   slot renamed to `s` (`map_slots`, which also refuses the subquery and path families). This is the GQL
///   `WITH a, a.k AS k WHERE a.n = 7` shape: the predicate reads `a` through the projection, and before this it
///   stayed above, so the seed arms never saw `a.n = 7` over the scan — `MATCH (a:P) WITH a, a.k AS k WHERE
///   a.n = 7` scanned where `MATCH (a:P) WHERE a.n = 7 WITH a, a.k AS k` seeked; or
/// - it reads ONE item that is a property or a constant, which is item 2678's one-item rule after a renumbering.
///
/// Exact for the same reasons as 2678: a projection keeps rows one for one, the moved conjunct sees the same
/// values, and an item that is a slot, a property or a constant cannot raise. The rest stays above (AND is symmetric for the keep-TRUE filter).
/// Returns `(moved, kept)`, or `None` when nothing moves.
fn filter_split_through_project(input: &Plan, pred: &Expr) -> Option<(Expr, Option<Expr>)> {
    let Plan::Project { items, .. } = input else {
        return None;
    };
    split_through_items(pred, items, |_| true)
}

/// Split `pred` into the conjuncts that `conjunct_through_items` can carry below an operator whose output slots
/// are `items` (and that `extra` admits) and the rest; `None` when nothing moves. Shared by the projection rule
/// (items 2678 / 2774) and the group-key rule (item 2777).
fn split_through_items(
    pred: &Expr,
    items: &[(String, Expr)],
    extra: impl Fn(&Expr) -> bool,
) -> Option<(Expr, Option<Expr>)> {
    let mut conj = Vec::new();
    flatten_and(pred.clone(), &mut conj);
    let (mut moved, mut kept) = (Vec::new(), Vec::new());
    for c in conj {
        match extra(&c)
            .then(|| conjunct_through_items(&c, items))
            .flatten()
        {
            Some(m) => moved.push(m),
            None => kept.push(c),
        }
    }
    Some((and_all(moved)?, and_all(kept)))
}

/// One conjunct, rewritten to read an operator's INPUT where its output slot `j` is `items[j]`: renamed when
/// every slot it reads is a plain-`Slot` item, or substituted when it reads one slot / property / constant item.
/// A slot past `items` (an aggregate's value column) maps to nothing, so a conjunct reading one refuses.
fn conjunct_through_items(c: &Expr, items: &[(String, Expr)]) -> Option<Expr> {
    let rename = || -> Option<Expr> {
        let renamed = map_slots(c, &|j| match items.get(j) {
            Some((_, Expr::Slot(s))) => *s,
            _ => usize::MAX,
        })?;
        (max_slot(&renamed) != Some(usize::MAX)).then_some(renamed)
    };
    // A conjunct reading ONE item `j` that is a property or a constant — `WITH a.n AS v, a.k AS k WHERE v = 7` —
    // is item 2678's one-item case once `j` is renumbered to slot 0: `subst_slot0` then puts the item in (and
    // refuses an element read of a value, which has no properties).
    let through_one_item = || -> Option<Expr> {
        items.iter().enumerate().find_map(|(j, (_, item))| {
            if !matches!(item, Expr::Slot(_) | Expr::Prop { .. } | Expr::Lit(_)) {
                return None;
            }
            let only_j = map_slots(c, &|x| if x == j { 0 } else { usize::MAX })?;
            if max_slot(&only_j) != Some(0) {
                return None; // reads another item too, or no slot at all (the rename handles a constant)
            }
            crate::gremlin::subst_slot0(&only_j, item)
        })
    };
    rename().or_else(through_one_item)
}

/// Does `e` read any slot but 0 (directly, or as a property / label test of one)? Conservative: an
/// expression it cannot classify counts as reading one.
fn reads_slot_other_than_0(e: &Expr) -> bool {
    match e {
        Expr::Slot(n)
        | Expr::Prop { slot: n, .. }
        | Expr::PropertyExists { slot: n, .. }
        | Expr::IsLabeled { slot: n, .. } => *n != 0,
        Expr::Lit(_) | Expr::Param(_) => false,
        Expr::Compare { left, right, .. }
        | Expr::Arith { left, right, .. }
        | Expr::And(left, right)
        | Expr::Or(left, right)
        | Expr::Xor(left, right) => reads_slot_other_than_0(left) || reads_slot_other_than_0(right),
        Expr::Not(x) => reads_slot_other_than_0(x),
        Expr::IsNull { expr, .. } => reads_slot_other_than_0(expr),
        Expr::In { needle, haystack } => {
            reads_slot_other_than_0(needle) || reads_slot_other_than_0(haystack)
        }
        Expr::Call { args, .. } | Expr::List { items: args } => {
            args.iter().any(reads_slot_other_than_0)
        }
        _ => true,
    }
}

/// Item 2661: Gremlin `fold().count(local)` — `Project [list_count(Slot(0))]` over a keyless
/// `Aggregate` of ONE non-DISTINCT `Collect` — is the number of rows folded: Gremlin's `fold`
/// (`AggFn::Collect`, unlike GQL's `collect_list`) KEEPS a null, so the list has exactly one element
/// per row, and an empty input folds to `[]`, length 0 — what a row count gives. Rewritten to
/// `count(*)` under the same name, the 4.3M-element list is never built (673.75 MiB at fanout 6),
/// and the count-blind rule (item 2659) then peels the projection under it.
///
/// The folded argument is no longer evaluated, so it must be one that cannot RAISE: a slot, a
/// property or a constant only.
fn fold_count_local(input: &Plan, items: &[(String, Expr)]) -> bool {
    let [(_, Expr::Call { name, args })] = items else {
        return false;
    };
    if name != "list_count" || !matches!(args.as_slice(), [Expr::Slot(0)]) {
        return false;
    }
    let Plan::Aggregate { keys, aggs, .. } = input else {
        return false;
    };
    let [agg] = aggs.as_slice() else {
        return false;
    };
    keys.is_empty()
        && agg.func == AggFn::Collect
        && !agg.distinct
        && agg.frac.is_none()
        && matches!(
            agg.arg,
            Some(Expr::Slot(_) | Expr::Prop { .. } | Expr::Lit(_))
        )
}

#[cfg(test)]
pub(crate) fn fold_count_local_for_test(input: &Plan, items: &[(String, Expr)]) -> bool {
    fold_count_local(input, items)
}

/// Is this aggregate a bare ROW count — `count(*)` / Gremlin `count()` — which reads no column?
fn agg_is_row_count(a: &Agg) -> bool {
    a.func == AggFn::Count && a.arg.is_none() && !a.distinct && a.frac.is_none()
}

/// Is this operator INVISIBLE to a row count above it (item 2659)? It must keep every row, one for
/// one, and must not be able to RAISE — dropping a fault would turn an error into a count:
///
/// - `PathRecord` only extends the lineage sidecar;
/// - a `Project` / `MapSlot` whose expressions are on the infallible WHITELIST below, where the
///   Gremlin vertex path `path_nodes(Path)` counts: it renders each lineage node and has no failure
///   arm. `path_values` (`path().by(k)`) is not on it and is kept.
///
/// Gremlin `out()x3.path().count()` held every path WITH its lineage — wasm ran out of memory at
/// fanout 6 (3.29 GB) to return one number. With these peeled, no `Expr::Path` is left, lineage is
/// off, and the count reaches the streamed routes.
fn count_blind(p: &Plan) -> bool {
    // A WHITELIST, not `!can_raise`: `can_raise` is deliberately permissive (its catch-all is
    // `false`, for index seeding — see its doc), and a `COUNT { … }` / `VALUE { … }` subquery
    // binder that divides by zero passed it and had its fault dropped
    // (`let-subquery-inline.test.ts`, "a ZERO-read binder is still EVALUATED"). Only reads that
    // cannot fail: a slot, a constant, a property, the path itself, and the vertex path render.
    match p {
        Plan::PathRecord { .. } => true,
        Plan::Project { items, .. } => items.iter().all(|(_, e)| infallible(e)),
        Plan::MapSlot { value, .. } => infallible(value),
        _ => false,
    }
}

/// An expression that cannot RAISE — the whitelist `count_blind` (item 2659) and
/// `fold_size_of_list_literal` (item 2682) share.
fn infallible(e: &Expr) -> bool {
    match e {
        Expr::Slot(_) | Expr::Lit(_) | Expr::Prop { .. } | Expr::Path => true,
        Expr::Call { name, args } => {
            name == "path_nodes" && matches!(args.as_slice(), [Expr::Path])
        }
        // Item 2674: a map / list LITERAL of infallible parts cannot raise either — its keys
        // are literal strings — and a projection of one keeps every row (`omit_absent` drops
        // ENTRIES, never rows). Gremlin `project('a','b').by('k').by('n').count()` lowers to
        // exactly that and held 61.50 MiB at fanout 6 building maps nobody read.
        Expr::MapLit { entries, .. } => entries.iter().all(|(_, v)| infallible(v)),
        Expr::List { items } => items.iter().all(infallible),
        // GQL's map literal `{a: ..}` is a `Record`; same reasoning.
        Expr::Record { fields } => fields.iter().all(|(_, v)| infallible(v)),
        // Item 2724: a CASE whose every condition is an existence or label test (always a boolean, never
        // raised) and whose every value cannot raise — Gremlin `coalesce(values('a'), values('b'))` lowers to
        // exactly this, `CASE WHEN has(a) THEN a ELSE b`.
        Expr::Case {
            branches,
            otherwise,
        } => {
            branches.iter().all(|(c, v)| {
                matches!(c, Expr::PropertyExists { .. } | Expr::IsLabeled { .. }) && infallible(v)
            }) && otherwise.as_deref().is_none_or(infallible)
        }
        _ => false,
    }
}

/// Item 2682: `size([e1, .., en])` / `cardinality(..)` over a list LITERAL of infallible items is the
/// constant `n`. A list literal always evaluates to a `List` of exactly its item count (a NULL item is
/// an element, not a hole), and no item can raise, so nothing is hidden. GQL
/// `RETURN sum(size([z.k, z.n]))` built and dropped a two-element list per row: 188 ms at fanout 6
/// against `sum(2)`'s 20. Applied to an aggregate's arguments, where it was priced.
fn fold_size_of_list_literal(e: &Expr) -> Option<Expr> {
    let Expr::Call { name, args } = e else {
        return None;
    };
    if !matches!(name.as_str(), "size" | "cardinality") {
        return None;
    }
    let [Expr::List { items }] = args.as_slice() else {
        return None;
    };
    if !items.iter().all(infallible) {
        return None;
    }
    Some(Expr::Lit(Value::Num(items.len() as f64)))
}

/// Does this `OrderPage` keep every row it is given, in whatever order?
///
/// A `limit`, or a `skip` past the first row, changes WHICH rows reach what is above it and is
/// never droppable. `skip: Some(0)` is the `OFFSET 0` spelling and keeps everything.
fn page_keeps_every_row(skip: Option<usize>, limit: Option<usize>) -> bool {
    limit.is_none() && skip.is_none_or(|s| s == 0)
}

fn apply_local(plan: Plan, idx: &dyn IndexOracle) -> (Plan, bool) {
    // An edge id pins a hop to ONE source node (item 620). Checked here rather than as an arm
    // below: the shape spans three plan levels while the arms dispatch on one, and the arm
    // position it needs sits above an unguarded catch-all that would swallow it.
    if let Some(seeded) = seed_from_pinned_edge_id(&plan) {
        return (seeded, true);
    }
    match plan {
        // A SORT below a scalar aggregate that cannot read it — items 549 (TS) and 550 (here).
        //
        // ISO puts `<order by and page statement>` in the `primitiveQueryStatement` position
        // (§14.10), so `MATCH … ORDER BY n.age RETURN count(*)` is a legal spelling with a sort
        // standing under the aggregate. The aggregate folds every row it is given and a keyless
        // `Aggregate` is ONE row, so for an order-free fold the sort is pure cost. Measured at
        // 200,000 vertices / 200,000 edges:
        //
        // ```text
        //   MATCH (n:Person) RETURN count(*)                   0.01 ms
        //   MATCH (n:Person) ORDER BY n.age RETURN count(*)   10.07     -> 0.01
        //   MATCH (n:Person) ORDER BY n.age RETURN max(n.age) 10.30     -> 0.47
        // ```
        //
        // Three conditions, each of which is a wrong answer without it: the aggregate must be
        // KEYLESS (with group keys the group ORDER is first-seen, which the sort sets), every
        // aggregate must be order-free ([`agg_is_order_free`] — `collect` reads the order
        // outright), and the page must keep every row ([`page_keeps_every_row`] — a `LIMIT`
        // chooses which rows are folded at all).
        //
        // And the sort keys must not RAISE. Two ways they can, and both are refused:
        //
        //   - `ORDER BY 1 / 0` faults on its own arithmetic. [`can_raise`] is the same guard the
        //     filter-merge rule above uses.
        //   - a GREMLIN page (`fault_on_element`) over a key that turns out to be a graph element
        //     faults at RUNTIME — the backstop in `exec::order` for a mixed/branch frontier the
        //     parser could not classify. So this arm takes only GQL-built pages, where
        //     `ORDER BY <element>` sorts by external id instead and cannot fault.
        //
        // Declining every Gremlin page also leaves `order().by('k')` alone, which is a FILTER as
        // much as a sort — TinkerPop drops a traverser whose key is absent. The drop itself lives
        // in a separate `Filter(PropertyExists)` the lowering emits, so it would survive this
        // rewrite; the runtime element fault is the reason to decline, not the drop.
        // A `PropertyExists` implied by a null-rejecting comparison is dropped (item 2681).
        Plan::Filter { input, pred } if drop_implied_exists(&pred).is_some() => (
            Plan::Filter {
                input,
                pred: drop_implied_exists(&pred).expect("checked"),
            },
            true,
        ),
        // A `PropertyExists` above a page whose input already filtered on it is dropped (item 2686).
        Plan::Filter { input, pred } if exists_already_below_page(&input, &pred) => (*input, true),
        // A one-property projection over a page sorted by SEVERAL properties of its slot, one of them
        // the projected one, sorts a projection of every key instead (item 2700).
        Plan::Project { input, items } if project_of_multi_page_keys(&input, &items).is_some() => {
            let (key_props, item_at) = project_of_multi_page_keys(&input, &items).expect("checked");
            let Plan::OrderPage {
                input: inner,
                keys,
                skip,
                limit,
                fault_on_element,
            } = *input
            else {
                unreachable!("project_of_multi_page_keys checked an OrderPage")
            };
            let at = |e: &Expr| key_props.iter().position(|(_, k)| expr_is_prop(k, e));
            let keys = keys
                .into_iter()
                .map(|k| SortKey {
                    expr: Expr::Slot(at(&k.expr).expect("every key is a projected property")),
                    ..k
                })
                .collect();
            let [(name, _)] = items.as_slice() else {
                unreachable!("one item")
            };
            (
                Plan::Project {
                    input: Box::new(Plan::OrderPage {
                        input: Box::new(Plan::Project {
                            input: inner,
                            items: key_props,
                        }),
                        keys,
                        skip,
                        limit,
                        fault_on_element,
                    }),
                    items: vec![(name.clone(), Expr::Slot(item_at))],
                },
                true,
            )
        }
        // A one-property projection over a page sorted by THAT property swaps below it (item 2686).
        Plan::Project { input, items } if project_of_page_key(&input, &items) => {
            let Plan::OrderPage {
                input: inner,
                keys,
                skip,
                limit,
                fault_on_element,
            } = *input
            else {
                unreachable!("project_of_page_key checked an OrderPage")
            };
            let keys = keys
                .into_iter()
                .map(|k| SortKey {
                    expr: Expr::Slot(0),
                    ..k
                })
                .collect();
            (
                Plan::OrderPage {
                    input: Box::new(Plan::Project {
                        input: inner,
                        items,
                    }),
                    keys,
                    skip,
                    limit,
                    fault_on_element,
                },
                true,
            )
        }
        // A keyless aggregate that IGNORES the null rows an OPTIONAL hop's misses land is the aggregate over the
        // plain hop (item 2782). `MATCH (a)-[:E]->(x) OPTIONAL MATCH (x)-[:E]->(z) RETURN count(z)` counts only the
        // non-null `z` — exactly the complete two-hop paths — yet it materialized every optional row (a miss row per
        // source with no neighbour) and declined every count route, which all expect `Expand`. See
        // `optional_misses_are_ignored` for what qualifies.
        Plan::Aggregate { input, keys, aggs }
            if keys.is_empty() && optional_misses_are_ignored(&input, &aggs) =>
        {
            let Plan::OptionalExpand {
                input: oin,
                from,
                dir,
                edge_label,
                bind_edge,
                landing_pred,
                ..
            } = *input
            else {
                unreachable!("optional_misses_are_ignored matched an OptionalExpand")
            };
            let hop = Plan::Expand {
                input: oin,
                from,
                dir,
                edge_label,
                bind_edge,
                double_loops: false, // the optional walk visits a self-loop once (`for_each_nbr(.., false)`)
            };
            let hop = match landing_pred {
                // The landing predicate is evaluated over the SAME slot layout the hop emits, with the filter's
                // own rules, so it is a Filter over the plain hop with the miss rows removed.
                Some(pred) => Plan::Filter {
                    input: Box::new(hop),
                    pred: *pred,
                },
                None => hop,
            };
            (
                Plan::Aggregate {
                    input: Box::new(hop),
                    keys,
                    aggs,
                },
                true,
            )
        }
        // `sample(n)` under a bare `count(*)` is a keyless `limit(n)` (item 2713).
        Plan::Aggregate { input, keys, aggs }
            if keys.is_empty()
                && !aggs.is_empty()
                && aggs
                    .iter()
                    .all(|a| a.func == AggFn::Count && a.arg.is_none() && !a.distinct)
                && matches!(input.as_ref(), Plan::Sample { input: x, .. } if sample_chain_cannot_raise(x)) =>
        {
            let Plan::Sample { input: x, n } = *input else {
                unreachable!("matched above")
            };
            (
                Plan::Aggregate {
                    input: Box::new(Plan::OrderPage {
                        input: x,
                        keys: vec![],
                        skip: None,
                        limit: Some(n),
                        fault_on_element: false,
                    }),
                    keys,
                    aggs,
                },
                true,
            )
        }
        // `fold().unfold()` under an aggregate reading only the element is the folded stream (item 2710).
        Plan::Aggregate { input, keys, aggs }
            if fold_unfold_input(&input, &keys, &aggs).is_some() =>
        {
            let projected = fold_unfold_input(&input, &keys, &aggs).expect("checked");
            let to0 = |e: &Expr| crate::exec::fastpath::remap_slot(e, 1, 0);
            (
                Plan::Aggregate {
                    input: Box::new(projected),
                    keys: keys.iter().map(|(n, e)| (n.clone(), to0(e))).collect(),
                    aggs: aggs
                        .into_iter()
                        .map(|mut a| {
                            a.arg = a.arg.as_ref().map(to0);
                            a
                        })
                        .collect(),
                },
                true,
            )
        }
        // `count(<a bound element>)` over a plain chain is `count(*)` (item 2729).
        Plan::Aggregate {
            input,
            keys,
            mut aggs,
        } if aggs.iter().any(|a| counts_a_bound_element(a, &input)) => {
            for a in aggs.iter_mut() {
                if counts_a_bound_element(a, &input) {
                    a.arg = None;
                }
            }
            (Plan::Aggregate { input, keys, aggs }, true)
        }
        // A KEYED collect unwound under an order-insensitive aggregate is the keyed stream (item 2728).
        Plan::Aggregate { input, keys, aggs }
            if keyed_collect_unwind(&input, &keys, &aggs).is_some() =>
        {
            let (projected, k) = keyed_collect_unwind(&input, &keys, &aggs).expect("checked");
            let down = |e: &Expr| crate::exec::fastpath::remap_slot(e, k + 1, k);
            (
                Plan::Aggregate {
                    input: Box::new(projected),
                    keys: keys.iter().map(|(n, e)| (n.clone(), down(e))).collect(),
                    aggs: aggs
                        .into_iter()
                        .map(|mut a| {
                            a.arg = a.arg.as_ref().map(down);
                            a
                        })
                        .collect(),
                },
                true,
            )
        }
        // A one-column `DistinctBy([0])` under an aggregate is a whole-row `Distinct` (item 2688).
        Plan::Aggregate { input, keys, aggs } if one_column_dedup(&input) => {
            let Plan::DistinctBy { input: inner, .. } = *input else {
                unreachable!("one_column_dedup checked a DistinctBy")
            };
            (
                Plan::Aggregate {
                    input: Box::new(Plan::Distinct { input: inner }),
                    keys,
                    aggs,
                },
                true,
            )
        }
        // `size(collect_list(x))` read only through `size` is `count(x)` (item 2690).
        Plan::Project { input, items } if size_of_collect_list(&input, &items).is_some() => {
            let (aggs, items) = size_of_collect_list(&input, &items).expect("checked");
            let Plan::Aggregate {
                input: inner, keys, ..
            } = *input
            else {
                unreachable!("size_of_collect_list checked an Aggregate")
            };
            (
                Plan::Project {
                    input: Box::new(Plan::Aggregate {
                        input: inner,
                        keys,
                        aggs,
                    }),
                    items,
                },
                true,
            )
        }
        // The same, read by an OUTER aggregate: `WITH a, collect_list(x) AS l RETURN sum(size(l))` (item 2714).
        Plan::Aggregate { input, keys, aggs }
            if size_of_collect_list(&input, &outer_agg_reads(&keys, &aggs)).is_some() =>
        {
            let (inner_aggs, reads) =
                size_of_collect_list(&input, &outer_agg_reads(&keys, &aggs)).expect("checked");
            let Plan::Aggregate {
                input: inner,
                keys: inner_keys,
                ..
            } = *input
            else {
                unreachable!("size_of_collect_list checked an Aggregate")
            };
            let mut reads = reads.into_iter().map(|(_, e)| e);
            let keys: AggKeys = keys
                .into_iter()
                .map(|(n, _)| (n, reads.next().expect("one read per key")))
                .collect();
            let aggs: Vec<Agg> = aggs
                .into_iter()
                .map(|mut a| {
                    if a.arg.is_some() {
                        a.arg = Some(reads.next().expect("one read per argument"));
                    }
                    a
                })
                .collect();
            (
                Plan::Aggregate {
                    input: Box::new(Plan::Aggregate {
                        input: inner,
                        keys: inner_keys,
                        aggs: inner_aggs,
                    }),
                    keys,
                    aggs,
                },
                true,
            )
        }
        // `size` of an infallible list literal is its item count (item 2682).
        Plan::Aggregate { input, keys, aggs }
            if aggs.iter().any(|a| {
                a.arg
                    .as_ref()
                    .is_some_and(|x| fold_size_of_list_literal(x).is_some())
            }) =>
        {
            let aggs = aggs
                .into_iter()
                .map(|mut a| {
                    if let Some(f) = a.arg.as_ref().and_then(fold_size_of_list_literal) {
                        a.arg = Some(f);
                    }
                    a
                })
                .collect();
            (Plan::Aggregate { input, keys, aggs }, true)
        }
        // An aggregate reads THROUGH a one-item projection (item 2680).
        Plan::Aggregate { input, keys, aggs }
            if agg_through_project(&input, &keys, &aggs).is_some() =>
        {
            let (keys, aggs) = agg_through_project(&input, &keys, &aggs).expect("checked");
            let Plan::Project { input: inner, .. } = *input else {
                unreachable!("agg_through_project matched a Project")
            };
            (
                Plan::Aggregate {
                    input: inner,
                    keys,
                    aggs,
                },
                true,
            )
        }
        // A filter on a projected value moves BELOW the projection (item 2678) — conjunct by conjunct since
        // item 2774, and through a projection of ANY width when the conjunct reads only items that are plain
        // slots (`WITH a, a.k AS k WHERE a.n = 7`), so the seed arms can then see it.
        Plan::Filter { input, pred } if filter_split_through_project(&input, &pred).is_some() => {
            let (pushed, kept) = filter_split_through_project(&input, &pred).expect("checked");
            let Plan::Project {
                input: inner,
                items,
            } = *input
            else {
                unreachable!("filter_split_through_project matched a Project")
            };
            let project = Plan::Project {
                input: Box::new(Plan::Filter {
                    input: inner,
                    pred: pushed,
                }),
                items,
            };
            (
                match kept {
                    None => project,
                    Some(pred) => Plan::Filter {
                        input: Box::new(project),
                        pred,
                    },
                },
                true,
            )
        }
        // A filter on GROUP KEYS moves below a keyed `Aggregate` (item 2777): `WITH a, count(b) AS c WHERE a.n = 7`
        // grouped the whole label and then kept one group; filtering first keeps exactly that group's rows, which
        // then reach the scan and seek. Exact for the reasons of a projection (the key items are what the conjunct
        // reads — `conjunct_through_items`, refusing any conjunct that reads an aggregate column) plus the dedup's:
        // a group is rows with `group_key`-EQUAL keys, so the conjunct must answer them alike (`dedup_blind`) and
        // not raise; it then keeps or drops whole groups, and each surviving group folds the same rows. KEYED only —
        // a keyless aggregate answers one row even over an empty input (`count(*) = 0`), which filtering first
        // would turn from "drop that row" into "keep a zero".
        Plan::Filter { input, pred } if group_key_filter(&input, &pred).is_some() => {
            let (moved, kept) = group_key_filter(&input, &pred).expect("checked");
            let Plan::Aggregate {
                input: inner,
                keys,
                aggs,
            } = *input
            else {
                unreachable!("group_key_filter matched an Aggregate")
            };
            let agg = Plan::Aggregate {
                input: Box::new(Plan::Filter {
                    input: inner,
                    pred: moved,
                }),
                keys,
                aggs,
            };
            (
                match kept {
                    None => agg,
                    Some(pred) => Plan::Filter {
                        input: Box::new(agg),
                        pred,
                    },
                },
                true,
            )
        }
        // A filter moves BELOW a whole-row `Distinct` (item 2775), conjunct by conjunct, when the conjunct cannot
        // raise and cannot tell apart two rows the dedup calls equal (`dedup_blind`). `WITH DISTINCT a WHERE a.n = 7`
        // kept its Filter above the dedup, so item 2774's move below the projection never saw it and the label was
        // scanned; below the dedup it reaches the projection, then the scan, and seeks. Exact: the dedup keeps the
        // FIRST row of each group, and a dedup-blind conjunct answers every row of a group alike, so filtering
        // first keeps or drops whole groups — the same surviving groups, each with the same first row.
        Plan::Filter { input, pred }
            if matches!(input.as_ref(), Plan::Distinct { .. }) && any_dedup_movable(&pred) =>
        {
            let Plan::Distinct { input: inner } = *input else {
                unreachable!("guarded on a Distinct")
            };
            let mut conj = Vec::new();
            flatten_and(pred, &mut conj);
            let (moved, kept): (Vec<Expr>, Vec<Expr>) = conj
                .into_iter()
                .partition(|c| !can_raise(c) && dedup_blind(c));
            let moved = and_all(moved).expect("the guard found one");
            let distinct = Plan::Distinct {
                input: Box::new(Plan::Filter {
                    input: inner,
                    pred: moved,
                }),
            };
            (
                match and_all(kept) {
                    None => distinct,
                    Some(pred) => Plan::Filter {
                        input: Box::new(distinct),
                        pred,
                    },
                },
                true,
            )
        }
        // Gremlin `fold().count(local)` is a ROW count (item 2661).
        Plan::Project { input, items } if fold_count_local(&input, &items) => {
            let (name, _) = items.into_iter().next().expect("one item, checked");
            let Plan::Aggregate { input, keys, .. } = *input else {
                unreachable!("fold_count_local checked an Aggregate")
            };
            (
                Plan::Aggregate {
                    input,
                    keys,
                    aggs: vec![Agg {
                        func: AggFn::Count,
                        arg: None,
                        distinct: false,
                        name,
                        frac: None,
                        null_on_empty: false,
                        numeric_only: false,
                        empty_no_row: false,
                    }],
                },
                true,
            )
        }
        // Armed only by `drop_inert_path_records`, over a plan that reads no path.
        Plan::PathRecord { input, .. } if PATH_RECORDS_INERT.with(|c| c.get()) => (*input, true),
        Plan::Aggregate { input, keys, aggs }
            if keys.is_empty()
                && !aggs.is_empty()
                && aggs.iter().all(agg_is_row_count)
                && count_blind(&input) =>
        {
            let inner = match *input {
                Plan::PathRecord { input, .. }
                | Plan::Project { input, .. }
                | Plan::MapSlot { input, .. } => input,
                _ => unreachable!("count_blind admits only these three"),
            };
            (
                Plan::Aggregate {
                    input: inner,
                    keys,
                    aggs,
                },
                true,
            )
        }
        Plan::Aggregate { input, keys, aggs } => match *input {
            Plan::OrderPage {
                input: inner,
                keys: sort_keys,
                skip,
                limit,
                fault_on_element,
            } if keys.is_empty()
                && !fault_on_element
                && page_keeps_every_row(skip, limit)
                && aggs.iter().all(agg_is_order_free)
                && !sort_keys.iter().any(|k| can_raise(&k.expr)) =>
            {
                (
                    Plan::Aggregate {
                        input: inner,
                        keys,
                        aggs,
                    },
                    true,
                )
            }
            other => (
                Plan::Aggregate {
                    input: Box::new(other),
                    keys,
                    aggs,
                },
                false,
            ),
        },
        // A page that sorts by nothing and keeps everything — the `OFFSET 0` spelling, 0.57ms
        // against 0.01 for the same count without it. An identity whatever is above it, so unlike
        // the arm before this one it needs no condition on its consumer.
        Plan::OrderPage {
            input,
            keys,
            skip,
            limit,
            fault_on_element,
        } => {
            if keys.is_empty() && page_keeps_every_row(skip, limit) {
                (*input, true)
            } else {
                (
                    Plan::OrderPage {
                        input,
                        keys,
                        skip,
                        limit,
                        fault_on_element,
                    },
                    false,
                )
            }
        }
        Plan::Filter { input, pred } => match *input {
            // filter-merge: `Filter(Filter(x, p2), p1)` -> `Filter(x, p1 AND p2)`.
            //
            // DECLINED when the OUTER predicate can raise. In the nested form the inner filter
            // runs first and the outer one sees only its survivors; merged, both are evaluated on
            // every row arriving at the filter — `AND` here is a vectorized three-valued fold, not
            // control flow, so the order inside the conjunction does not change that. A raising
            // outer predicate therefore faults on rows the inner filter had removed.
            //
            // It is the OUTER one that matters: the inner predicate was already being evaluated on
            // every row that reached it, so merging cannot widen what it sees.
            //
            // NOT a conformance fix — see `can_raise`. This is the predictable behaviour, chosen
            // because it costs nothing and because the nested form is the order the equivalent JS
            // composition implies (`rows.flatMap(expand).filter(pred)` never shows `pred` a row
            // the expand did not produce).
            Plan::Filter {
                input: inner,
                pred: p_inner,
            } if !can_raise(&pred) => (
                Plan::Filter {
                    input: inner,
                    pred: Expr::And(Box::new(pred), Box::new(p_inner)),
                },
                true,
            ),
            // predicate pushdown below an Expand: legal for any conjunct that reads
            // only slots existing BELOW the expand (i.e. not the slot the expand
            // appends, whose index equals the input's width).
            //
            // SPLIT, for the same reason VarLength splits below. An all-or-nothing
            // guard refuses a MIXED conjunction outright, and a mixed conjunction is
            // what the ordinary pattern `(a:L)-[:T]->(b:M) WHERE a.k > v` becomes:
            // the two labels lower to two stacked filters, the merge rule fuses them
            // into one `And` with the predicate, and from then on the slot-0 conjunct
            // that could have SEEDED the scan is trapped above the hop by the slot-1
            // label check sitting next to it. Measured (200k x 8, range index on
            // `age`): 9382us against 31.6us for the same query with the far node left
            // unlabelled — writing a label made it 300x slower.
            //
            // The `any_pushable` guard is load-bearing: without it this arm matches
            // EVERY Expand and starves the interval-overlap fusion arm below, whose
            // predicate reads the bound edge slot and is pushable by nothing.
            Plan::Expand {
                input: ein,
                from,
                dir,
                edge_label,
                bind_edge,
                double_loops,
            } if any_pushable(&pred, width(&ein)) => {
                let (below, above) = split_pushable(pred, width(&ein));
                let pushed = below.is_some();
                let input = match below {
                    Some(below) => Box::new(Plan::Filter {
                        input: ein,
                        pred: below,
                    }),
                    None => ein,
                };
                let ex = Plan::Expand {
                    input,
                    from,
                    dir,
                    edge_label,
                    bind_edge,
                    double_loops,
                };

                match above {
                    // Everything pushed.
                    None => (ex, true),
                    // A residual stays above. `changed` is true only when a conjunct
                    // actually moved — otherwise this rebuilds the same plan forever
                    // and the fixpoint spins to its iteration cap on every query.
                    Some(above) => (
                        Plan::Filter {
                            input: Box::new(ex),
                            pred: above,
                        },
                        pushed,
                    ),
                }
            }
            // predicate pushdown below a VarLength / ShortestPath: both append the
            // reached endpoint at slot `width(input)`, keeping every input slot in
            // place, so any conjunct that reads only those input slots (the classic
            // case: a filter on the traversal SOURCE, `WHERE a.age = 1`) filters the
            // input BEFORE the expansion. The predicate is SPLIT — the source part is
            // pushed, a residual on the target stays above — because otherwise a
            // mixed `a.age = 1 AND b.age = 2` refuses to push at all and the walk
            // runs from every node: catastrophic for an unbounded `->*` reach
            // (measured: a source-filtered ANY SHORTEST went from "does not finish"
            // to instant).
            Plan::VarLength {
                input: vin,
                from,
                dir,
                edge_label,
                min,
                max,
                mode,
                until,
                body_filter,
                double_loops,
                path_need,
            } => {
                let (below, above) = split_pushable(pred, width(&vin));
                match below {
                    // No conjunct reads only the input — rebuild unchanged.
                    None => {
                        let vl = Plan::VarLength {
                            input: vin,
                            from,
                            dir,
                            edge_label,
                            min,
                            max,
                            mode,
                            until,
                            body_filter,
                            double_loops,
                            path_need,
                        };
                        (
                            Plan::Filter {
                                input: Box::new(vl),
                                pred: above.expect("a filter predicate is non-empty"),
                            },
                            false,
                        )
                    }
                    Some(below) => {
                        let inner = Plan::VarLength {
                            input: Box::new(Plan::Filter {
                                input: vin,
                                pred: below,
                            }),
                            from,
                            dir,
                            edge_label,
                            min,
                            max,
                            mode,
                            until,
                            body_filter,
                            double_loops,
                            path_need,
                        };
                        match above {
                            Some(a) => (
                                Plan::Filter {
                                    input: Box::new(inner),
                                    pred: a,
                                },
                                true,
                            ),
                            None => (inner, true),
                        }
                    }
                }
            }
            Plan::ShortestPath {
                input: sin,
                from,
                dir,
                edge_label,
                min,
                max,
                selector,
                edge_pred,
                path_need,
            } => {
                let (below, above) = split_pushable(pred, width(&sin));
                match below {
                    None => {
                        let sp = Plan::ShortestPath {
                            input: sin,
                            from,
                            dir,
                            edge_label,
                            min,
                            max,
                            selector,
                            edge_pred,
                            path_need,
                        };
                        (
                            Plan::Filter {
                                input: Box::new(sp),
                                pred: above.expect("a filter predicate is non-empty"),
                            },
                            false,
                        )
                    }
                    Some(below) => {
                        let inner = Plan::ShortestPath {
                            input: Box::new(Plan::Filter {
                                input: sin,
                                pred: below,
                            }),
                            from,
                            dir,
                            edge_label,
                            min,
                            max,
                            selector,
                            edge_pred,
                            path_need,
                        };
                        match above {
                            Some(a) => (
                                Plan::Filter {
                                    input: Box::new(inner),
                                    pred: a,
                                },
                                true,
                            ),
                            None => (inner, true),
                        }
                    }
                }
            }
            // interval-overlap fusion: `Filter(r.lo <= X AND r.hi >= Y)` over a
            // bind_edge Expand → an `IntervalExpand` (seek-or-scan). The predicate
            // reads the bound EDGE slot (= the expand's input width), so the
            // pushdown arm above never fires for it; here it fuses into the hop so
            // an interval-indexed store can seek. Non-interval predicates on the
            // edge fall through unchanged.
            Plan::Expand {
                input: ein,
                from,
                dir,
                edge_label,
                bind_edge: true,
                double_loops,
            } => {
                let iw = width(&ein);
                if let Some((lo_key, hi_key, qlo, qhi)) = interval_pattern(&pred, iw) {
                    (
                        Plan::IntervalExpand {
                            input: ein,
                            from,
                            dir,
                            edge_label,
                            lo_key,
                            hi_key,
                            qlo: Box::new(qlo),
                            qhi: Box::new(qhi),
                            bind_edge: true,
                        },
                        true,
                    )
                } else {
                    (
                        Plan::Filter {
                            input: Box::new(Plan::Expand {
                                input: ein,
                                from,
                                dir,
                                edge_label,
                                bind_edge: true,
                                double_loops,
                            }),
                            pred,
                        },
                        false,
                    )
                }
            }
            // Below an OPTIONAL hop (item 2776): a conjunct reading only the hop's INPUT slots moves under it. The
            // hop keeps every input row — at least one output row each, the input slots unchanged, a miss null-padded
            // in the APPENDED slots only — so filtering the input first drops exactly the output rows the filter
            // above would have dropped, and a non-raising conjunct (`pushable`) sees the same values. `MATCH (a:P)
            // OPTIONAL MATCH (a)-[:E]->(b) WITH a, b WHERE a.n = 7` scanned the label; below the hop it seeds.
            Plan::OptionalExpand {
                input: oin,
                from,
                dir,
                edge_label,
                keep_source,
                bind_edge,
                landing_pred,
            } if any_pushable(&pred, width(&oin)) => {
                let (below, above) = split_pushable(pred, width(&oin));
                let below = below.expect("the guard found a pushable conjunct");
                let hop = Plan::OptionalExpand {
                    input: Box::new(Plan::Filter {
                        input: oin,
                        pred: below,
                    }),
                    from,
                    dir,
                    edge_label,
                    keep_source,
                    bind_edge,
                    landing_pred,
                };
                match above {
                    None => (hop, true),
                    Some(pred) => (
                        Plan::Filter {
                            input: Box::new(hop),
                            pred,
                        },
                        true,
                    ),
                }
            }
            // predicate pushdown into a Join's LEFT side: legal when the predicate
            // reads only left slots (indices < left width; the join keeps the left
            // slots' indices, so no remap is needed).
            // `pushable`, not `refs_below`: a raising predicate above the join sees only JOINED
            // rows, and on the left side it sees every left row, including those the join drops.
            Plan::Join { left, right, on } if pushable(&pred, width(&left)) => (
                Plan::Join {
                    left: Box::new(Plan::Filter { input: left, pred }),
                    right,
                    on,
                },
                true,
            ),
            // …and into the RIGHT side, which needs the slot remap `right_pushable` does.
            // Exact for this operator because `Plan::Join` is INNER (the optional form is
            // `Plan::OptionalExpand`): filtering right rows before the product admits
            // exactly the rows filtering the product would have.
            //
            // THE LIMIT CASE IS WHY THIS WAS WORTH FINISHING. A `Filter` sitting above a
            // `Join` is what stops a capped page streaming: `streaming_chain` has no `Join`
            // arm, so `pull_capped_stream` declines and the general path materializes the
            // WHOLE filtered product. Measured at 100,000 users x 4, `MATCH (s:Tiny)
            // MATCH (u:User) WHERE u.k > 5 RETURN s.k LIMIT 1` cost 11.189ms and was FLAT in
            // the limit (10.201ms at LIMIT 64) — the `eager-tail-cache` signature — against
            // 0.001ms for the same product without the `WHERE`. Pushing the predicate into
            // the right input removes the `Filter` from above the join, so the existing
            // row-preserving cap applies again.
            Plan::Join { left, right, on } if right_pushable(&pred, width(&left)).is_some() => {
                let inner = right_pushable(&pred, width(&left))
                    .expect("the match guard just returned Some");
                (
                    Plan::Join {
                        left,
                        right: Box::new(Plan::Filter {
                            input: right,
                            pred: inner,
                        }),
                        on,
                    },
                    true,
                )
            }
            // …and a MIXED conjunction over a Join (item 2773): each conjunct that reads only one side goes to that
            // side, the rest stays above. The two arms above move only a WHOLE predicate, so the comma pattern's
            // `MATCH (a:P), (b:P) WHERE a.n = 7 AND b.n = 8` — one conjunct per side — kept its Filter above the
            // product and enumerated |P|^2 rows (the wasm engine ran out of memory at 20,000), while the inline
            // spelling `(a:P {n: 7}), (b:P {n: 8})` seeks both sides: two spellings, one meaning, 10^4x apart. The
            // same `pushable` / `right_pushable` gates apply per conjunct (neither moves a raising predicate), and AND
            // is symmetric for the keep-TRUE filter, so the regrouping is exact. The guard declines unless at least
            // one conjunct moves, so the fixpoint cannot spin on an unchanged plan.
            Plan::Join { left, right, on } if any_join_side_pushable(&pred, width(&left)) => {
                let lw = width(&left);
                let mut conj = Vec::new();
                flatten_and(pred, &mut conj);
                let (mut to_left, mut to_right, mut above) = (Vec::new(), Vec::new(), Vec::new());
                for c in conj {
                    if pushable(&c, lw) {
                        to_left.push(c);
                    } else if let Some(rc) = right_pushable(&c, lw) {
                        to_right.push(rc);
                    } else {
                        above.push(c);
                    }
                }
                let side = |input: Box<Plan>, conj: Vec<Expr>| match and_all(conj) {
                    Some(pred) => Box::new(Plan::Filter { input, pred }),
                    None => input,
                };
                let join = Plan::Join {
                    left: side(left, to_left),
                    right: side(right, to_right),
                    on,
                };
                match and_all(above) {
                    None => (join, true),
                    Some(pred) => (
                        Plan::Filter {
                            input: Box::new(join),
                            pred,
                        },
                        true,
                    ),
                }
            }
            // index seed: `Filter(prop <op> literal) over Scan(label)` -> a seek.
            // `=` seeds an IndexSeek, a range op a RangeSeek; both are semantic
            // no-ops (the seek yields exactly Scan+Filter rows) and both spellings
            // are handled (see `seek_target`/`range_seek_target`) so neither
            // silently keeps scanning.
            // An UNLABELLED scan seeds too. The label was once required here, which
            // meant `MATCH (n) WHERE n.age > 98` could never touch an index —
            // measured 303us against 30.6us for the labelled spelling over the same
            // rows. Both property indexes are global, so the label was only ever a
            // post-filter on the seek's output (see `Plan::IndexSeek`).
            Plan::Scan { label: l } => {
                // An id equality is tried FIRST and gated on nothing. Every other seed here
                // asks an index oracle whether seeking beats scanning; this one cannot lose,
                // because `element_id(n) = '<id>'` keeps at most ONE row and resolves through
                // the store's `ext_to_node` hash — no index need exist. Before item 617 there
                // was no rewrite at all, and `Plan::NodeSeed` was constructed in exactly one
                // place in the crate (the Gremlin parser), so GQL had no id seed: measured at
                // 1.803ms against a Gremlin `g.V('12345')` below the timer's resolution on a
                // 100,000-node fixture, a 7,513x spread that `spelling_probe` flags as a cliff.
                if let Some(ext) = id_seek_target(&pred) {
                    (
                        Plan::NodeSeed {
                            ext_ids: ext,
                            label: l,
                            scan_order: true,
                        },
                        true,
                    )
                } else if let Some((key, value)) =
                    seek_target(&pred).filter(|(k, v)| eq_seek_worth_it(idx, k, v))
                {
                    (
                        Plan::IndexSeek {
                            label: l,
                            key,
                            value,
                        },
                        true,
                    )
                } else if let Some(seeks) = multi_seek(&pred, l.clone(), idx) {
                    // An `IN` list or a same-key `=`-OR-chain: one seek per distinct value,
                    // concatenated. Neither spelling seeded at all before — `seek_target` matches
                    // only a single `Compare { op: Eq }` — so both scanned the whole label.
                    (seeks, true)
                } else if let Some((key, lo, hi)) = prefix_interval(&pred, idx) {
                    // A PREFIX as the interval it denotes (item 1027). The `starts_with` filter is
                    // KEPT above the seek: `prefix_upper` only has to bound a superset, so the
                    // answer does not depend on its arithmetic, and the candidate set it filters
                    // is tiny by construction (the gate admitted it as selective).
                    (
                        Plan::Filter {
                            input: Box::new(Plan::RangeSeek {
                                label: l,
                                key,
                                op: lo.0,
                                value: lo.1,
                                upper: Some(hi),
                            }),
                            pred,
                        },
                        true,
                    )
                } else if let Some((key, op, value)) = range_seek_target(&pred)
                    .filter(|(k, _, _)| idx.has_range_index(k))
                    .filter(|(k, op, v)| seek_beats_scan(idx, k, *op, v))
                {
                    // Only seed a RangeSeek when a range index can actually serve it.
                    // Without one, RangeSeek's fallback SCANS and BOXES each cell, which
                    // is SLOWER than leaving a `Filter(Scan)` — that hits the vectorized
                    // raw-`&str`/raw-f64 compare in `try_filter_keep`. (A standalone
                    // range predicate here must match the conjunct path, which already
                    // gates its Range seed on `has_range_index`.)
                    (
                        Plan::RangeSeek {
                            label: l,
                            key,
                            op,
                            value,
                            upper: None,
                        },
                        true,
                    )
                } else if let Some((seed, residual)) = seed_from_conjuncts(&pred, idx) {
                    // `Filter(a = x AND …)(Scan)` — seed ONE conjunct and keep the rest
                    // as a residual filter over the seek, so `WHERE k = x AND …` costs
                    // the same as the inline `(n:L {k: x, …})` (which seeds because it
                    // lowers to stacked single filters). Without this a multi-predicate
                    // WHERE ran the whole conjunction over a full Scan — measured 34x
                    // its inline twin. The seek is semantically Scan+Filter(conjunct),
                    // so peeling one conjunct out is a no-op on the rows.
                    let seek = match seed {
                        Seed::Id(ext) => Plan::NodeSeed {
                            ext_ids: ext,
                            label: l,
                            scan_order: true,
                        },
                        Seed::Index(key, value) => Plan::IndexSeek {
                            label: l,
                            key,
                            value,
                        },
                        Seed::Range(key, op, value, upper) => Plan::RangeSeek {
                            label: l,
                            key,
                            op,
                            value,
                            upper,
                        },
                        // An `IN`/`=`-OR-chain conjunct: the same union of seeks a whole-predicate
                        // one builds. `expect` is sound because `seed_from_conjuncts` only emits
                        // `Multi` once `multi_seek_worth_it` has passed, which requires >= 2
                        // values.
                        Seed::Multi(key, values) => union_of_seeks(l, &key, values)
                            .expect("Seed::Multi carries at least two values"),
                    };
                    let out = match residual {
                        Some(pred) => Plan::Filter {
                            input: Box::new(seek),
                            pred,
                        },
                        None => seek,
                    };
                    (out, true)
                } else {
                    (
                        Plan::Filter {
                            input: Box::new(Plan::Scan { label: l }),
                            pred,
                        },
                        false,
                    )
                }
            }
            other => (
                Plan::Filter {
                    input: Box::new(other),
                    pred,
                },
                false,
            ),
        },
        other => (other, false),
    }
}

/// Does `expr` reference only slots `< bound` (so it can move below an operator
/// whose output starts at slot `bound`)? An expression that references no slots
/// (a constant, or a Path) trivially qualifies.
fn refs_below(expr: &Expr, bound: usize) -> bool {
    max_slot(expr).is_none_or(|m| m < bound)
}

/// Item 2778: fold `Arith` over two NUMBER literals, bottom-up, for `+`, `-` and `*` only. Each is ONE IEEE-754
/// operation, exactly what `evaluator::arith_general` computes for a `Col::Num` pair at run time, so the folded
/// value is bit-identical to the unfolded one (`literal_arithmetic_folds_to_the_runtime_value` pins that over
/// NaN, the infinities, -0.0 and rounding cases). `/` and `%` are NOT folded: a zero divisor raises at run time,
/// and leaving them alone keeps that raise where it was. A non-number literal (NULL, a string, a temporal) is left
/// for the evaluator, whose rules for those differ. Nothing else in an expression is touched.
fn fold_lit_arith(e: Expr) -> Expr {
    use crate::ir::ArithOp::{Add, Mul, Sub};
    use crate::value::Value;
    match e {
        Expr::Arith { op, left, right } => {
            let (l, r) = (fold_lit_arith(*left), fold_lit_arith(*right));
            match (op, &l, &r) {
                (Add | Sub | Mul, Expr::Lit(Value::Num(x)), Expr::Lit(Value::Num(y))) => {
                    Expr::Lit(Value::Num(match op {
                        Add => x + y,
                        Sub => x - y,
                        _ => x * y,
                    }))
                }
                _ => Expr::Arith {
                    op,
                    left: Box::new(l),
                    right: Box::new(r),
                },
            }
        }
        other => other,
    }
}

/// Flatten a top-level AND tree into its conjuncts (order preserved).
fn flatten_and(e: Expr, out: &mut Vec<Expr>) {
    match e {
        Expr::And(a, b) => {
            flatten_and(*a, out);
            flatten_and(*b, out);
        }
        other => out.push(other),
    }
}

/// Rebuild a left-leaning AND-chain from conjuncts; `None` if empty.
fn and_all(conjs: Vec<Expr>) -> Option<Expr> {
    let mut it = conjs.into_iter();
    let first = it.next()?;
    Some(it.fold(first, |acc, e| Expr::And(Box::new(acc), Box::new(e))))
}

/// Flatten a top-level OR tree into its disjuncts (order preserved).
fn flatten_or(e: Expr, out: &mut Vec<Expr>) {
    match e {
        Expr::Or(a, b) => {
            flatten_or(*a, out);
            flatten_or(*b, out);
        }
        other => out.push(other),
    }
}

/// Rebuild a left-leaning OR-chain from disjuncts; `None` if empty.
fn or_all(disj: Vec<Expr>) -> Option<Expr> {
    let mut it = disj.into_iter();
    let first = it.next()?;
    Some(it.fold(first, |acc, e| Expr::Or(Box::new(acc), Box::new(e))))
}

/// A numeric bound `Prop{slot,key} <op> Num` (or the mirror) — the atom the
/// contradiction simplifier reasons over. `None` for anything else.
fn num_bound(e: &Expr) -> Option<(usize, String, CompareOp, f64)> {
    let Expr::Compare { op, left, right } = e else {
        return None;
    };
    match (left.as_ref(), right.as_ref()) {
        (Expr::Prop { slot, key }, Expr::Lit(crate::value::Value::Num(v))) => {
            Some((*slot, key.clone(), *op, *v))
        }
        (Expr::Lit(crate::value::Value::Num(v)), Expr::Prop { slot, key }) => {
            Some((*slot, key.clone(), flip_cmp(*op), *v))
        }
        _ => None,
    }
}

/// Are two numeric bounds on the SAME property jointly UNSATISFIABLE for every present
/// value (`x < 26` AND `x >= 71`)? Builds the feasible interval (tightest lower, tightest
/// upper) and reports it empty. Conservative: `Ne` bounds and any non-overlap it cannot
/// prove return `false` (keep the branch). NULL is irrelevant — a NULL cell makes both the
/// original and the simplified predicate UNKNOWN, so pruning a provably-false disjunct is
/// three-valued-safe.
fn bounds_contradict(a: (CompareOp, f64), b: (CompareOp, f64)) -> bool {
    let mut lo: Option<(f64, bool)> = None; // (value, inclusive)
    let mut hi: Option<(f64, bool)> = None;
    let tighten_lo = |lo: &mut Option<(f64, bool)>, v: f64, incl: bool| {
        if lo.is_none_or(|(cur, ci)| v > cur || (v == cur && !incl && ci)) {
            *lo = Some((v, incl));
        }
    };
    let tighten_hi = |hi: &mut Option<(f64, bool)>, v: f64, incl: bool| {
        if hi.is_none_or(|(cur, ci)| v < cur || (v == cur && !incl && ci)) {
            *hi = Some((v, incl));
        }
    };
    for (op, v) in [a, b] {
        match op {
            CompareOp::Gt => tighten_lo(&mut lo, v, false),
            CompareOp::Ge => tighten_lo(&mut lo, v, true),
            CompareOp::Lt => tighten_hi(&mut hi, v, false),
            CompareOp::Le => tighten_hi(&mut hi, v, true),
            CompareOp::Eq => {
                tighten_lo(&mut lo, v, true);
                tighten_hi(&mut hi, v, true);
            }
            CompareOp::Ne => return false, // a hole, not an interval bound
        }
    }
    match (lo, hi) {
        (Some((l, li)), Some((h, hii))) => l > h || (l == h && !(li && hii)),
        _ => false,
    }
}

/// `X AND (Y OR Z)` where `X ∧ Z` is numerically contradictory ⇒ `Z` can never hold for a
/// row that also satisfies `X`, so it drops out of the OR (`(X AND Y) OR (X AND false)` =
/// `X AND Y`). Given the AND's sibling numeric `bounds`, prune every disjunct of an OR
/// conjunct that a sibling contradicts; a fully-pruned OR is unsatisfiable under the AND
/// (Lit false). Non-OR conjuncts pass through. Logically exact → byte-identical.
fn prune_or_branches(e: Expr, bounds: &[(usize, String, CompareOp, f64)]) -> Expr {
    if !matches!(e, Expr::Or(_, _)) {
        return e;
    }
    let mut disj = Vec::new();
    flatten_or(e, &mut disj);
    let before = disj.len();
    disj.retain(|d| match num_bound(d) {
        Some((s, k, op, v)) => !bounds.iter().any(|(bs, bk, bop, bv)| {
            *bs == s && *bk == k && bounds_contradict((op, v), (*bop, *bv))
        }),
        None => true, // keep non-numeric disjuncts (unanalyzed)
    });
    if disj.len() == before {
        return or_all(disj).expect("non-empty: nothing was pruned");
    }
    or_all(disj).unwrap_or(Expr::Lit(crate::value::Value::Bool(false)))
}

/// Can evaluating this expression RAISE, rather than yield a value or NULL?
///
/// Conservative and deliberately narrow: arithmetic (a zero divisor, a non-numeric operand), a
/// function call (the numeric and string guards fault rather than coerce), and a CAST. It does NOT
/// claim a bare comparison is safe — a cross-type ORDERING faults too — because blocking those from
/// pushdown would block index seeding, which is the pushdown's whole purpose.
///
/// # This is a quality-of-implementation choice, not a conformance requirement
///
/// ISO/IEC 39075 makes both halves of this question implementation-dependent, in its FREE
/// `-implementation-dependent.xml` artifact (see `research/iso-39075/`):
///
/// - **US008** — "The actual order of expression evaluation."
/// - **UA004** — "Whether or not that exception condition is actually raised when the evaluation
///   of an *inessential part* of an expression or search condition would cause an exception to be
///   raised."
///
/// So a conforming implementation may relocate a raising predicate and surface an exception the
/// unoptimized plan avoided. We decline to, for the two reasons the guards' comments give: it
/// costs nothing measurable at these sites, and the unrelocated order is the one the equivalent JS
/// composition implies.
///
/// Where it DOES cost something we do not pay it: pattern REVERSAL re-seeds from the far end, so
/// every intermediate row set changes and no cheap guard exists — guarding it would decline
/// reversal for any pattern containing one raising conjunct, against a measured 263,502us -> 37.4us.
/// Errors from a reversed pattern are therefore plan-dependent, which US008/UA004 permit. Audit
/// item 69 has the reasoning; the fuzzers' invariants are scoped to match.
fn can_raise(e: &Expr) -> bool {
    match e {
        Expr::Arith { .. } | Expr::Call { .. } | Expr::Cast { .. } => true,
        Expr::And(a, b) | Expr::Or(a, b) | Expr::Xor(a, b) => can_raise(a) || can_raise(b),
        Expr::Not(a) => can_raise(a),
        // Item 2548: every CONTAINER must be transparent, or a raiser hides inside it and a
        // rewrite relocates it. `Xor` was the tell — the structural twin of `And`/`Or`, and the
        // only one of the four boolean connectives that did not recurse. Measured: five shapes
        // turned rows into a fault. These are containers, not leaf predicates, so recursing costs
        // none of the index-seeding latitude item 69 deliberately kept for a bare `Compare`.
        Expr::Case {
            branches,
            otherwise,
        } => {
            branches
                .iter()
                .any(|(when, then)| can_raise(when) || can_raise(then))
                || otherwise.as_deref().is_some_and(can_raise)
        }
        Expr::List { items } => items.iter().any(can_raise),
        Expr::Record { fields } => fields.iter().any(|(_, e)| can_raise(e)),
        Expr::MapLit { entries, .. } => entries.iter().any(|(_, e)| can_raise(e)),
        Expr::Field { base, .. } => can_raise(base),
        Expr::Index { base, index, .. } => can_raise(base) || can_raise(index),
        Expr::Compare { left, right, .. } => can_raise(left) || can_raise(right),
        Expr::In { needle, haystack } => can_raise(needle) || can_raise(haystack),
        // Item 3730: `IS [NOT] NULL` / `IS [NOT] UNKNOWN` is a container like the ones above and
        // was the last one that did not recurse. `('a' - 100) IS UNKNOWN` reads no slot, so it was
        // pushed below a hop to the scan, where it raised before the sibling conjunct that settles
        // every row could run — the raw plan answered no rows and the optimized one faulted.
        Expr::IsNull { expr, .. } => can_raise(expr),
        _ => false,
    }
}

/// May this conjunct move BELOW an operator that appends slots `>= bound`?
///
/// Two conditions, and they are kept in one place because the second was added later: it must read
/// only slots below the bound, and it must not be able to RAISE. Splitting the rule across the
/// precheck and the split itself let a mutation of either survive, since the other still declined.
fn pushable(e: &Expr, bound: usize) -> bool {
    refs_below(e, bound) && !can_raise(e)
}

/// The mirror of [`pushable`] for a Join's RIGHT side: does `pred` read ONLY slots at or
/// above `left_width`, without raising — and if so, what is it in the right input's own
/// slot space?
///
/// The right input numbers its slots from 0 while the join places them at
/// `left_width + j`, so unlike the left side this needs a remap, which is why it was
/// deferred when left-side pushdown landed. `map_slots` does the remap AND supplies the
/// safety: it refuses the subquery family and every path expression outright, so neither
/// can be moved below the join by this rule.
///
/// ONE PASS DOES BOTH CHECKS. A slot BELOW the boundary maps to `usize::MAX`, which
/// `max_slot` then reports — so "reads a left slot" is detected by the same traversal that
/// builds the remap, rather than by a second `min_slot` walker that would have to be kept
/// in step with `max_slot` as `Expr` grows.
///
/// `!can_raise` is load-bearing and asymmetric with the left side. A raising predicate
/// ABOVE the join is evaluated only on JOINED rows, so if the left input is empty it never
/// runs at all; pushed into the right it would run on every right row and could raise where
/// the query did not. `pushable` excludes raising predicates for the same reason.
///
/// Requires at least one slot reference, so a constant predicate is left to the left-side
/// arm (which takes it, `refs_below` being vacuously true) instead of being pushed twice.
fn right_pushable(pred: &Expr, left_width: usize) -> Option<Expr> {
    if can_raise(pred) || max_slot(pred).is_none() {
        return None;
    }
    let shifted = map_slots(pred, &|s| s.checked_sub(left_width).unwrap_or(usize::MAX))?;
    (max_slot(&shifted) != Some(usize::MAX)).then_some(shifted)
}

/// Does ANY top-level conjunct of `pred` read only slots `< bound` and not raise? The cheap
/// non-consuming precheck [`split_pushable`] needs as a match guard, so an arm that
/// would push nothing declines and lets a later arm match the same operator.
fn any_pushable(e: &Expr, bound: usize) -> bool {
    match e {
        Expr::And(a, b) => any_pushable(a, bound) || any_pushable(b, bound),
        other => pushable(other, bound),
    }
}

/// Item 2775: does `e` answer alike for any two rows a whole-row `Distinct` calls EQUAL? The dedup keys rows by
/// `group_key`, which collapses `-0.0` with `0.0` and one NaN with another, so a conjunct that could tell those apart
/// (`1 / x`, a function call, a string rendering) is not blind. Comparisons, the boolean connectives, null / label /
/// existence tests, IN, and the plain reads (slot, property, literal, parameter) treat those values alike — every
/// comparison already equates `-0.0` with `0.0`, and NaN compares unequal to everything, itself included.
/// Conservative: anything not listed is not blind.
fn dedup_blind(e: &Expr) -> bool {
    match e {
        Expr::Slot(_)
        | Expr::Prop { .. }
        | Expr::Lit(_)
        | Expr::Param(_)
        | Expr::PropertyExists { .. }
        | Expr::IsLabeled { .. } => true,
        Expr::Compare { left, right, .. }
        | Expr::And(left, right)
        | Expr::Or(left, right)
        | Expr::Xor(left, right) => dedup_blind(left) && dedup_blind(right),
        Expr::Not(x) => dedup_blind(x),
        Expr::IsNull { expr, .. } => dedup_blind(expr),
        Expr::In { needle, haystack } => dedup_blind(needle) && dedup_blind(haystack),
        _ => false,
    }
}

/// Item 2782: is `input` a GQL `OptionalExpand` (a miss lands NULL, not the source) under aggregates that all
/// IGNORE the rows a miss produces? A miss row differs from a real one only in its APPENDED slots (the landed node,
/// and the edge when bound), which hold the NULL sentinel; so an aggregate qualifies when it skips NULL inputs
/// (`count(expr)`, `sum`, `avg`, `min`, `max`, DISTINCT or not — never `count(*)`, which counts the row) and its
/// argument reads ONLY an appended slot, directly or as a property, which a NULL element turns into NULL. Every
/// such aggregate then sees exactly the non-miss rows, which are the plain hop's rows in the same order — so even a
/// float `sum` folds the same values in the same sequence. KEYLESS only (checked by the caller): a keyed
/// aggregate would lose the groups whose rows were all misses.
fn optional_misses_are_ignored(input: &Plan, aggs: &[Agg]) -> bool {
    let Plan::OptionalExpand {
        input: oin,
        keep_source: false,
        ..
    } = input
    else {
        return false;
    };
    let w = width(oin);
    !aggs.is_empty()
        && aggs.iter().all(|a| {
            matches!(
                a.func,
                AggFn::Count | AggFn::Sum | AggFn::Avg | AggFn::Min | AggFn::Max
            ) && a.frac.is_none()
                && match &a.arg {
                    Some(Expr::Slot(s) | Expr::Prop { slot: s, .. }) => *s >= w,
                    _ => false,
                }
        })
}

/// Item 2777: the group-key conjuncts of `pred` that move below a KEYED `Aggregate`, and the rest.
fn group_key_filter(input: &Plan, pred: &Expr) -> Option<(Expr, Option<Expr>)> {
    let Plan::Aggregate { keys, .. } = input else {
        return None;
    };
    if keys.is_empty() {
        return None;
    }
    split_through_items(pred, keys, |c| !can_raise(c) && dedup_blind(c))
}

/// The guard of item 2775's arm: does any conjunct of `pred` move below a `Distinct`?
fn any_dedup_movable(e: &Expr) -> bool {
    match e {
        Expr::And(a, b) => any_dedup_movable(a) || any_dedup_movable(b),
        other => !can_raise(other) && dedup_blind(other),
    }
}

/// Does ANY top-level conjunct of `pred` move into one side of a Join whose left input is `left_width` wide —
/// `pushable` on the left, or `right_pushable` on the right? The match guard of item 2773's split arm.
fn any_join_side_pushable(e: &Expr, left_width: usize) -> bool {
    match e {
        Expr::And(a, b) => {
            any_join_side_pushable(a, left_width) || any_join_side_pushable(b, left_width)
        }
        other => pushable(other, left_width) || right_pushable(other, left_width).is_some(),
    }
}

/// Split `pred`'s conjuncts into those referencing only slots `< bound` (pushable
/// below an operator that appends slots ≥ `bound`) and the rest. AND is symmetric
/// for the keep-TRUE filter, so re-grouping is exact. Returns `(below, above)`.
fn split_pushable(pred: Expr, bound: usize) -> (Option<Expr>, Option<Expr>) {
    let mut conj = Vec::new();
    flatten_and(pred, &mut conj);
    let (below, above): (Vec<Expr>, Vec<Expr>) = conj.into_iter().partition(|c| pushable(c, bound));
    (and_all(below), and_all(above))
}

/// Classify one comparison against the edge in slot `edge_slot` as an interval
/// endpoint constraint: `Prop{edge_slot,k} <= bound` (the LO axis, `false`) or
/// `Prop{edge_slot,k} >= bound` (the HI axis, `true`), including the mirrored
/// spellings (`bound >= prop`, `bound <= prop`). Returns `(is_hi, key, bound)`.
fn interval_side(c: &Expr, edge_slot: usize) -> Option<(bool, String, Expr)> {
    let Expr::Compare { op, left, right } = c else {
        return None;
    };
    // Put the edge Prop on the left, flipping the operator if it was on the right.
    let (key, bound, op) = match (&**left, &**right) {
        (Expr::Prop { slot, key }, _) if *slot == edge_slot => {
            (key.clone(), (**right).clone(), *op)
        }
        (_, Expr::Prop { slot, key }) if *slot == edge_slot => {
            (key.clone(), (**left).clone(), flip_cmp(*op))
        }
        _ => return None,
    };
    match op {
        CompareOp::Le => Some((false, key, bound)), // prop <= bound → lo axis
        CompareOp::Ge => Some((true, key, bound)),  // prop >= bound → hi axis
        _ => None,                                  // strict/eq don't map to closed overlap
    }
}

/// Swap the operands' order of a comparison (so `a OP b` ⇔ `b flip(OP) a`).
fn flip_cmp(op: CompareOp) -> CompareOp {
    match op {
        CompareOp::Lt => CompareOp::Gt,
        CompareOp::Gt => CompareOp::Lt,
        CompareOp::Le => CompareOp::Ge,
        CompareOp::Ge => CompareOp::Le,
        CompareOp::Eq => CompareOp::Eq,
        CompareOp::Ne => CompareOp::Ne,
    }
}

/// Recognize `r.lo <= X AND r.hi >= Y` (in any spelling/order) on the edge bound
/// at slot `edge_slot` (which equals the expand's input width). Returns
/// `(lo_key, hi_key, qlo, qhi)` for an `IntervalExpand` (`qlo = Y`, `qhi = X`).
/// Both bounds must be evaluable over the input row (reference only slots below
/// the hop), so they never depend on the edge/node the hop appends.
fn interval_pattern(pred: &Expr, edge_slot: usize) -> Option<(String, String, Expr, Expr)> {
    let Expr::And(a, b) = pred else { return None };
    let sa = interval_side(a, edge_slot)?;
    let sb = interval_side(b, edge_slot)?;
    // Need exactly one lo-axis and one hi-axis constraint.
    let ((_, lo_key, qhi), (_, hi_key, qlo)) = match (sa.0, sb.0) {
        (false, true) => (sa, sb),
        (true, false) => (sb, sa),
        _ => return None,
    };
    if !refs_below(&qhi, edge_slot) || !refs_below(&qlo, edge_slot) {
        return None;
    }
    Some((lo_key, hi_key, qlo, qhi))
}

/// The highest slot index an expression reads, or `None` if it reads no slots.
pub(crate) fn max_slot(expr: &Expr) -> Option<usize> {
    match expr {
        Expr::Slot(n) => Some(*n),
        Expr::Prop { slot, .. } | Expr::IsLabeled { slot, .. } => Some(*slot),
        Expr::Lit(_) | Expr::Param(_) => None,
        // A path-reading expression (`simplePath`'s `not(path_has_dup(Path))`,
        // `path()` accessors) depends on EVERY hop taken, not on a fixed slot — so it
        // must never be pushed below an Expand / VarLength / ShortestPath that extends
        // the path. Claim it reads the topmost possible slot so `refs_below` is always
        // false. (Without this, filter-pushdown moved the simplePath filter below the
        // Expands that build the path, where it saw a one-node path and passed
        // everything — silently dropping the filter.)
        Expr::Path
        | Expr::PathAccess { .. }
        | Expr::GremlinPath { .. }
        | Expr::GremlinFullPath { .. } => Some(usize::MAX),
        Expr::Not(x) => max_slot(x),
        Expr::And(a, b)
        | Expr::Or(a, b)
        | Expr::Xor(a, b)
        | Expr::Arith {
            left: a, right: b, ..
        }
        | Expr::In {
            needle: a,
            haystack: b,
        } => merge_max(max_slot(a), max_slot(b)),
        Expr::Call { args, .. } | Expr::GraphPred { args, .. } | Expr::List { items: args } => {
            args.iter().fold(None, |acc, a| merge_max(acc, max_slot(a)))
        }
        Expr::Record { fields }
        | Expr::MapLit {
            entries: fields, ..
        } => fields
            .iter()
            .fold(None, |acc, (_, e)| merge_max(acc, max_slot(e))),
        Expr::Field { base, .. } => max_slot(base),
        Expr::Index { base, index, .. } => merge_max(max_slot(base), max_slot(index)),
        Expr::Case {
            branches,
            otherwise,
        } => {
            let mut m = otherwise.as_deref().and_then(max_slot);
            for (c, v) in branches {
                m = merge_max(m, merge_max(max_slot(c), max_slot(v)));
            }
            m
        }
        Expr::Compare { left, right, .. } => merge_max(max_slot(left), max_slot(right)),
        Expr::Cast { expr, .. } | Expr::IsNull { expr, .. } => max_slot(expr),
        Expr::PropertyExists { slot, .. } => Some(*slot),
        // EXISTS correlates on outer slots below `outer_width`; claim it reads up
        // to the topmost, so the predicate is never pushed below an operator that
        // binds a variable it might reference.
        Expr::Exists { outer_width, .. }
        | Expr::CountSubquery { outer_width, .. }
        | Expr::ScalarSubquery { outer_width, .. }
        | Expr::CollectSubquery { outer_width, .. }
        | Expr::AggSubquery { outer_width, .. } => outer_width.checked_sub(1),
        // An uncorrelated body reads no outer slot.
        Expr::UncorrelatedExists { .. }
        | Expr::UncorrelatedCount { .. }
        | Expr::UncorrelatedScalar { .. } => None,
    }
}

fn merge_max(a: Option<usize>, b: Option<usize>) -> Option<usize> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (x, None) | (None, x) => x,
    }
}

/// The number of slots a plan's output rows carry — used to know which slots
/// exist below an operator for pushdown legality.
pub(crate) fn width(plan: &Plan) -> usize {
    match plan {
        Plan::Scan { .. }
        | Plan::NodeSeed { .. }
        | Plan::EdgeScan
        | Plan::EdgeSeed { .. }
        // One external id -> at most one endpoint node, so width 1, like every other seed.
        | Plan::EdgeEndpointSeed { .. }
        | Plan::IndexSeek { .. }
        | Plan::RangeSeek { .. } => 1,
        // A named procedure yields exactly two columns: node id + its result.
        Plan::CallProcedure { .. } => 2,
        // The unit row is ONE dummy column. It roots every query that does not start with a pattern (`FOR …`, `LET …`,
        // `RETURN …`), so the slots above it count it. It was 0 here, and a filter above `FOR … MATCH …` was then pushed
        // to the wrong side of the join, where its slot does not exist (item 3778).
        Plan::Row => 1,
        // Unwind appends the element and, optionally, an ordinal counter.
        Plan::Unwind { input, ordinal, .. } => width(input) + 1 + usize::from(ordinal.is_some()),
        // Writes carry no output row. `InsertReturn` is a write too — its RETURN
        // rows are produced by the executor, not by this read-side width pass.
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
        | Plan::Staged(_)
        | Plan::TxControl { .. } => 0,

        // A bind_edge Expand appends TWO slots (edge then node).
        Plan::Expand {
            input, bind_edge, ..
        }
        | Plan::IntervalExpand {
            input, bind_edge, ..
        } => width(input) + if *bind_edge { 2 } else { 1 },
        Plan::VarLength { input, .. } | Plan::ShortestPath { input, .. } => width(input) + 1,
        // A Branch (union/coalesce/optional/choose) concatenates its bodies, each RECONVERGED
        // to a single frontier column — so its output is that body width (1), NOT
        // `width(input) + 1`. Over-counting it let filter-pushdown move a predicate that reads
        // the branch's frontier slot below an Expand that produces it (out-of-range at run).
        Plan::Branch { bodies, .. } => bodies.first().map_or(1, width),
        // Every arm reconverges to a single frontier column, so the output is width-1.
        Plan::PerElementBranch { .. } => 1,
        Plan::Reconverge { .. } => 1,
        // A bound-edge OPTIONAL MATCH appends the edge column too.
        Plan::OptionalExpand {
            input, bind_edge, ..
        } => width(input) + if *bind_edge { 2 } else { 1 },
        // The endpoint column plus one list column per group variable.
        Plan::RepeatGroup {
            input, group_binds, ..
        } => width(input) + 1 + group_binds.len(),
        // The endpoint column plus one (possibly nested) list column per bound var.
        Plan::NestedGroup {
            input, bind_slots, ..
        } => width(input) + 1 + bind_slots.len(),
        Plan::PathRecord { input, .. }
        | Plan::Filter { input, .. }
        | Plan::OrderPage { input, .. }
        | Plan::Distinct { input }
        | Plan::Fail { input, .. }
        | Plan::DistinctBy { input, .. }
        | Plan::Tail { input, .. }
        | Plan::Sample { input, .. }
        | Plan::SortLocal { input, .. } => width(input),
        // The padded null row carries exactly the pattern's columns.
        Plan::NullPadIfEmpty { width, .. } => *width,
        // A left-outer correlated scan appends the matched (or NULL) node.
        Plan::OptionalScan { input, .. } => width(input) + 1,
        Plan::Project { items, .. } => items.len(),
        Plan::Aggregate { keys, aggs, .. } => keys.len() + aggs.len(),
        Plan::GroupToMap { .. } => 1,
        Plan::Tree { .. } => 1,
        Plan::MapSlot { input, append, .. } => width(input) + usize::from(*append),
        Plan::EdgeVertex { input, .. } => width(input) + 1,
        Plan::Subgraph { .. } => 1,
        Plan::Enumerate { .. } => 1,
        Plan::ShortestPathEnum { .. } => 1,
        Plan::AlgoAnnotate { input, .. } => width(input) + 1,
        Plan::Join { left, right, .. } => width(left) + width(right),
        // UNION's result columns are the LEFT arm's.
        Plan::Union { left, .. } => width(left),
        // Outer slots kept, plus one column per yielded subquery expression.
        Plan::CallInline {
            outer_width,
            yields,
            ..
        } => outer_width + yields.len(),
        Plan::EachRow {
            input, width: w, ..
        } => width(input) + w,
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod rewrite_fuzz;

// ─────────────────────────────────────────────────────────── pattern orientation ───

/// Rewrite every slot index in an expression through `f`, or refuse.
///
/// Refuses (`None`) for anything whose slot references are not plainly local: a
/// correlated subquery carries its own `outer_width` and a body that reads outer
/// slots by index, and a path expression depends on the ORDER hops were taken, which
/// a reversal changes. Refusing keeps [`reverse_chain`] honest — it only reverses a
/// pattern when every consumer above it can be renamed exactly.
/// Clear `bind_edge` on an `Expand` under a keyless bare-`count(*)` aggregate, seeing through the
/// endpoint-only `Filter`/`Project` nodes between them — items 1146 and 1147.
///
/// `outE(T).inV()` is the other spelling of `out(T)` (TinkerPop ground truth at item 1145: both
/// give ids [2, 4] on the modern toy graph, while `outV` gives [1, 1] and is a DIFFERENT question).
/// The parser collapses the `inV` onto the Expand's already-landed target, but leaves
/// `bind_edge: true` — and that lone boolean keeps the chain a slot wider, which is enough for
/// every count fast path to decline. Item 1145 priced it:
///
/// ```text
///   out().count()                     0.2 us     outE().inV().count()           624.0   3120x
///   out().has(age).count()           83.4        outE().inV().has(age).count() 2520.7     30x
///   out().values(age).count()        83.1        outE().inV().values(age)...   2406.3     29x
/// ```
///
/// Item 1146 shipped the FIRST line (the aggregate directly over the Expand, no remapping needed).
/// This handles the other two: with the edge column gone the target moves from slot `e + 1` to `e`,
/// so each intervening expression is remapped by exactly that.
///
/// THE GUARD IS `reads_only_slot(expr, e + 1)`, and it is doing two jobs at once: it proves nothing
/// reads the EDGE slot (which would otherwise silently retarget to the node after the remap — a
/// wrong answer with a plausible count), and it proves the remap is total. It is conservative in
/// the right direction, answering `false` for every expression shape it cannot classify, `Path`
/// included — and it also declines an expression that reads NO slot at all (a bare literal), which
/// is correct if unoptimized.
///
/// The caller's guards do the rest: a KEYLESS aggregate whose every agg is a bare non-DISTINCT
/// `count(*)` reads no slot, so nothing ABOVE needs remapping and this stays a local rewrite rather
/// than the whole-plan slot renumbering a general version would need.
fn clear_unread_bound_edge(plan: Plan) -> Plan {
    // Peel the endpoint-only Filter/Project nodes, innermost last.
    let mut peeled: Vec<Plan> = Vec::new();
    let mut cur = plan;
    loop {
        match cur {
            Plan::Expand {
                input: ex_in,
                from,
                dir,
                edge_label,
                double_loops,
                bind_edge: true,
            } => {
                // The bound edge sits at the input's width; the target is the slot after it.
                let Some(e) = plan_out_width(&ex_in) else {
                    return rebuild_peeled(
                        Plan::Expand {
                            input: ex_in,
                            from,
                            dir,
                            edge_label,
                            double_loops,
                            bind_edge: true,
                        },
                        peeled,
                    );
                };
                let target = e + 1;
                // Remap every peeled node, or put the whole thing back untouched.
                let mut remapped: Vec<Plan> = Vec::with_capacity(peeled.len());
                for node in &peeled {
                    let ok = match node {
                        Plan::Filter { pred, .. } => reads_only_slot(pred, target).then(|| {
                            Plan::Filter {
                                input: Box::new(Plan::Scan { label: None }), // placeholder
                                pred: crate::exec::fastpath::remap_slot(pred, target, e),
                            }
                        }),
                        Plan::Project { items, .. } => items
                            .iter()
                            .all(|(_, x)| reads_only_slot(x, target))
                            .then(|| Plan::Project {
                                input: Box::new(Plan::Scan { label: None }), // placeholder
                                items: items
                                    .iter()
                                    .map(|(n, x)| {
                                        (n.clone(), crate::exec::fastpath::remap_slot(x, target, e))
                                    })
                                    .collect(),
                            }),
                        _ => None,
                    };
                    match ok {
                        Some(r) => remapped.push(r),
                        None => {
                            return rebuild_peeled(
                                Plan::Expand {
                                    input: ex_in,
                                    from,
                                    dir,
                                    edge_label,
                                    double_loops,
                                    bind_edge: true,
                                },
                                peeled,
                            )
                        }
                    }
                }
                return rebuild_peeled(
                    Plan::Expand {
                        input: ex_in,
                        from,
                        dir,
                        edge_label,
                        double_loops,
                        bind_edge: false,
                    },
                    remapped,
                );
            }
            Plan::Filter { input, pred } => {
                peeled.push(Plan::Filter {
                    input: Box::new(Plan::Scan { label: None }),
                    pred,
                });
                cur = *input;
            }
            Plan::Project { input, items } => {
                peeled.push(Plan::Project {
                    input: Box::new(Plan::Scan { label: None }),
                    items,
                });
                cur = *input;
            }
            done => return rebuild_peeled(done, peeled),
        }
    }
}

/// Re-stack `peeled` (outermost first) back onto `base`.
fn rebuild_peeled(base: Plan, peeled: Vec<Plan>) -> Plan {
    let mut out = base;
    for node in peeled.into_iter().rev() {
        out = match node {
            Plan::Filter { pred, .. } => Plan::Filter {
                input: Box::new(out),
                pred,
            },
            Plan::Project { items, .. } => Plan::Project {
                input: Box::new(out),
                items,
            },
            other => other,
        };
    }
    out
}

fn map_slots(e: &Expr, f: &dyn Fn(usize) -> usize) -> Option<Expr> {
    let rec = |x: &Expr| map_slots(x, f);
    let pair = |x: &Expr, y: &Expr| Some((Box::new(rec(x)?), Box::new(rec(y)?)));

    Some(match e {
        Expr::Slot(n) => Expr::Slot(f(*n)),
        Expr::Prop { slot, key } => Expr::Prop {
            slot: f(*slot),
            key: key.clone(),
        },
        Expr::IsLabeled { slot, labels } => Expr::IsLabeled {
            slot: f(*slot),
            labels: labels.clone(),
        },
        Expr::PropertyExists { slot, key } => Expr::PropertyExists {
            slot: f(*slot),
            key: key.clone(),
        },
        Expr::Lit(_) | Expr::Param(_) => e.clone(),
        Expr::Not(x) => Expr::Not(Box::new(rec(x)?)),
        Expr::And(x, y) => {
            let (l, r) = pair(x, y)?;
            Expr::And(l, r)
        }
        Expr::Or(x, y) => {
            let (l, r) = pair(x, y)?;
            Expr::Or(l, r)
        }
        Expr::Xor(x, y) => {
            let (l, r) = pair(x, y)?;
            Expr::Xor(l, r)
        }
        Expr::In { needle, haystack } => {
            let (l, r) = pair(needle, haystack)?;
            Expr::In {
                needle: l,
                haystack: r,
            }
        }
        Expr::Arith { op, left, right } => {
            let (l, r) = pair(left, right)?;
            Expr::Arith {
                op: *op,
                left: l,
                right: r,
            }
        }
        Expr::Compare { op, left, right } => {
            let (l, r) = pair(left, right)?;
            Expr::Compare {
                op: *op,
                left: l,
                right: r,
            }
        }
        Expr::Call { name, args } => Expr::Call {
            name: name.clone(),
            args: args.iter().map(rec).collect::<Option<Vec<_>>>()?,
        },
        Expr::GraphPred { op, args, negated } => Expr::GraphPred {
            op: *op,
            args: args.iter().map(rec).collect::<Option<Vec<_>>>()?,
            negated: *negated,
        },
        Expr::List { items } => Expr::List {
            items: items.iter().map(rec).collect::<Option<Vec<_>>>()?,
        },
        Expr::Cast { target, expr } => Expr::Cast {
            target: *target,
            expr: Box::new(rec(expr)?),
        },
        Expr::IsNull { expr, negated } => Expr::IsNull {
            expr: Box::new(rec(expr)?),
            negated: *negated,
        },
        Expr::Field { base, key } => Expr::Field {
            base: Box::new(rec(base)?),
            key: key.clone(),
        },
        // Everything else — records, maps, CASE, index reads, the subquery family,
        // every path expression — is either structurally awkward to rename or
        // order-dependent. A pattern carrying one simply does not get oriented.
        _ => return None,
    })
}

/// One hop of a fixed-length chain, peeled out so it can be re-emitted reversed.
struct Hop {
    dir: crate::ir::Dir,
    edge_label: Vec<String>,
    /// A predicate sitting immediately ABOVE this hop, reading the slot it appends
    /// (the classic case: the `(b:M)` label in the middle of a two-hop pattern).
    above: Option<Expr>,
}

/// The node a chain starts from: its `Scan`'s label, and a filter directly over that `Scan`.
struct ChainSeed {
    label: Option<String>,
    /// Reads slot 0 only.
    pred: Option<Expr>,
}

/// Peel `Expand <- [Filter] <- Expand <- … <- [Filter] <- Scan` into the seed and the hops
/// in WRITTEN order (first hop first). `None` unless every level is a plain forward
/// hop over the current frontier with no bound edge.
fn peel_hops(plan: &Plan) -> Option<(ChainSeed, Vec<Hop>)> {
    match plan {
        Plan::Scan { label } => Some((
            ChainSeed {
                label: label.clone(),
                pred: None,
            },
            Vec::new(),
        )),
        // The start node's own filter. It is here, and not above the hops, because pushdown puts
        // it here; a filter that an index can serve is a seek by now and does not match (item 3772).
        Plan::Filter { input, pred } if matches!(**input, Plan::Scan { .. }) => {
            let (mut seed, hops) = peel_hops(input)?;
            if !reads_only_slot(pred, 0) {
                return None;
            }
            seed.pred = Some(pred.clone());
            Some((seed, hops))
        }
        Plan::Filter { input, pred } => {
            // An intermediate filter belongs to the hop below it, and may only read
            // that hop's endpoint — otherwise reversing moves it across a slot it
            // constrains.
            let (seed, mut hops) = peel_hops(input)?;
            let endpoint = hops.len();
            let last = hops.last_mut()?;
            if last.above.is_some() || !reads_only_slot(pred, endpoint) {
                return None;
            }
            last.above = Some(pred.clone());
            Some((seed, hops))
        }
        Plan::Expand {
            input,
            from,
            dir,
            edge_label,
            bind_edge: false,
            double_loops: false,
        } => {
            let (seed, mut hops) = peel_hops(input)?;
            // The hop must extend the CURRENT frontier: slot `hops.len()` is the last
            // one appended, and slot 0 is the seed.
            if *from != hops.len() {
                return None;
            }
            hops.push(Hop {
                dir: *dir,
                edge_label: edge_label.clone(),
                above: None,
            });
            Some((seed, hops))
        }
        _ => None,
    }
}

/// Exchange two slot indices, leaving the rest alone.
fn swap_slots(e: &Expr, a: usize, b: usize) -> Option<Expr> {
    map_slots(e, &move |s| {
        if s == a {
            b
        } else if s == b {
            a
        } else {
            s
        }
    })
}

/// Does `e` read slot `s` and NO OTHER slot?
///
/// `max_slot(e) == Some(s)` is NOT this, and the difference is a shipped bug: a
/// predicate reading slots {1, 4} has a maximum of 4, so a check for "belongs to hop
/// 4" accepted it and then renamed it as though slot 1 were not there. `reverse_chain`
/// documents the same trap for the FAR predicate, where a maximum of 0 happens to be
/// sufficient because 0 is also the minimum — the middle of a chain has no such luck.
///
/// Implemented by probing: map every slot that is not `s` to `usize::MAX` and ask for
/// the maximum. Anything other than `s` present, or a path expression (which already
/// claims `usize::MAX`), pushes the answer past `s`.
pub(crate) fn reads_only_slot(e: &Expr, s: usize) -> bool {
    map_slots(e, &move |x| if x == s { s } else { usize::MAX })
        .is_some_and(|probe| max_slot(&probe) == Some(s))
}

/// The rename a reversal performs: slot `i` of an `n`-hop pattern becomes slot
/// `n - i`. The ends trade places and, for an odd-length chain, the middle stays put.
///
/// This replaced a single `swap_slots(_, 0, n)`, which is the same permutation only
/// while n <= 2 and silently the WRONG one above that — at three hops it would leave
/// slots 1 and 2 crossed. Expressing the whole permutation is what lifts the hop
/// limit, and three hops is where the largest measured gap on this branch lives
/// (263,502us written forwards against 37.4us written backwards, at 50k nodes).
fn reverse_slots(e: &Expr, far: usize) -> Option<Expr> {
    map_slots(e, &move |s| if s <= far { far - s } else { s })
}

/// Re-seed a fixed-length chain at slot `at`, walking OUTWARD from there — the
/// generalization of [`reverse_chain`], which is the case `at == far`.
///
/// When the selective predicate sits in the MIDDLE of a pattern, reversing the whole
/// chain does not help: whichever end you start from, the predicate is still somewhere
/// in the interior. Splitting does. `MATCH (a:L)-[:T]->(b:M)-[:T]->(c:N) WHERE b.k > v`
/// seeds `b` from its index, walks BACKWARDS to `a`, then forwards to `c`. Measured on
/// 100k nodes x 5 edges with a range index on `age`, `count(*)` with the predicate on the
/// middle node:
///
/// ```text
///   written forwards                678.8us   Filter <- Expand <- Filter <- Expand <- Scan
///   hand-split at the middle        209.7us   Filter <- Expand <- Filter <- Expand <- RangeSeek
/// ```
///
/// The `at == far` case is plain ORIENTATION — reverse the whole chain so a far-side
/// predicate seeds it — and carries its own measured history, on 200k nodes x 8 edges with a
/// range index on `age`, `count(*)` with the predicate on the far node:
///
/// ```text
///   1 hop    written forwards    1652us   reversed                  499us
///   2 hops   written forwards  178357us   reversed                 2148us     83x
///   3 hops   written forwards  263502us   hand-written backwards     37us   7045x
///            (3 hops measured at 50k nodes, the others at 200k)
/// ```
///
/// THE PERMUTATION IS THE SAME ONE. New position of original slot `s` is `at - s` for
/// `s <= at` and `s` above it — which is exactly [`reverse_slots`] with `at` as its
/// pivot. So every consumer rename in `orient_scan`/`orient_apply` works unchanged, and
/// there is one definition of the rename rather than two that can drift.
///
/// The emission order is the new positions in order: `at` first, then leftward to the
/// original seed, then rightward to the far end. The left hops are flipped, the right
/// hops keep their direction. The right branch expands from the SEED slot again (`from:
/// 0` at a width of `at + 1`), which the executor supports.
///
/// Deliberately narrow, exactly as `reverse_chain` was: a chain of plain hops over a
/// `Scan`, no bound edge, no `double_loops`, every predicate reading ONE slot, and a
/// pivot predicate that survives being renamed onto slot 0. Anything else is left as
/// written — a wrong slot rename is a silently wrong answer.
fn split_chain(plan: Plan, at: usize) -> Option<(Plan, usize)> {
    let (top_pred, chain) = match plan {
        Plan::Filter { input, pred } => (Some(pred), *input),
        other => (None, other),
    };
    let (seed, hops) = peel_hops(&chain)?;
    let far = hops.len();
    if far == 0 || at == 0 || at > far {
        return None; // nothing to re-seed, or it is already the seed
    }

    // Every predicate the pattern carries, keyed by the ORIGINAL slot it reads. One slot
    // may carry at most one: two would need merging, and merging is not this rewrite's
    // job. (The seed slot is the exception, below.)
    let mut by_slot: Vec<Option<Expr>> = (0..=far).map(|_| None).collect();
    if let Some(p) = top_pred {
        // A residual filter above the pattern must read exactly one slot, or the rename
        // cannot place it. `reads_only_slot` and not `max_slot` — see its docstring for
        // the shipped bug that distinction cost.
        let s = (0..=far).find(|&s| reads_only_slot(&p, s))?;
        by_slot[s] = Some(p);
    }
    for (h, hop) in hops.iter().enumerate() {
        if let Some(p) = &hop.above {
            // `peel_hops` already checked this reads only slot `h + 1`.
            if by_slot[h + 1].replace(p.clone()).is_some() {
                return None;
            }
        }
    }
    // The original seed's label and its own filter are just predicates on slot 0; they travel with
    // that slot like any other. The label first: it is the cheaper test.
    let label = seed.label.map(|l| Expr::IsLabeled {
        slot: 0,
        labels: vec![l],
    });
    let on_seed = [label, seed.pred, by_slot[0].take()]
        .into_iter()
        .flatten()
        .reduce(|a, b| Expr::And(Box::new(a), Box::new(b)));
    by_slot[0] = on_seed;

    // The pivot's own predicate becomes the seed, renamed onto slot 0.
    let pivot = by_slot[at].take()?;
    let seed_pred = reverse_slots(&pivot, at)?;
    // Exact check that the pivot read ONLY its own slot: if it did, the renamed form
    // reads only slot 0. `max_slot` is sufficient here because 0 is also the minimum.
    if max_slot(&seed_pred) != Some(0) {
        return None;
    }
    // The pivot node's own label is lifted onto the seed `Scan` so the ordinary seeding
    // rule can emit a `RangeSeek`/`IndexSeek` over it.
    let (lifted, residual) = lift_seed_label(seed_pred);
    let mut out = match residual {
        Some(pred) => Plan::Filter {
            input: Box::new(Plan::Scan { label: lifted }),
            pred,
        },
        None => Plan::Scan { label: lifted },
    };

    // Everything else, renamed to the slot it will occupy. Placed by the slot it ENDS UP
    // reading, never by the hop it came from: deriving the position from a loop index is
    // what once put a two-hop pattern's middle label on its far end and silently dropped
    // rows.
    let new_pos = |s: usize| if s <= at { at - s } else { s };
    let mut placed: Vec<Option<Expr>> = (0..=far).map(|_| None).collect();
    for (s, p) in by_slot.into_iter().enumerate() {
        let Some(p) = p else { continue };
        let np = new_pos(s);
        let moved = shift_slot(&p, s, np)?;
        if placed[np].replace(moved).is_some() {
            return None;
        }
    }

    // LEFT: new slots 1..=at, walking the original hops from `at - 1` down to 0, flipped.
    for i in 0..at {
        let hop = &hops[at - 1 - i];
        out = Plan::Expand {
            input: Box::new(out),
            from: i,
            dir: flip_dir(hop.dir),
            edge_label: hop.edge_label.clone(),
            bind_edge: false,
            double_loops: false,
        };
        if let Some(p) = placed[i + 1].take() {
            out = Plan::Filter {
                input: Box::new(out),
                pred: p,
            };
        }
    }

    // RIGHT: new slots at+1..=far, walking the original hops from `at` up, unflipped.
    // The first of them expands from the seed slot, which the left branch left at 0.
    for j in 0..(far - at) {
        let hop = &hops[at + j];
        out = Plan::Expand {
            input: Box::new(out),
            from: new_pos(at + j),
            dir: hop.dir,
            edge_label: hop.edge_label.clone(),
            bind_edge: false,
            double_loops: false,
        };
        if let Some(p) = placed[at + j + 1].take() {
            out = Plan::Filter {
                input: Box::new(out),
                pred: p,
            };
        }
    }

    Some((out, at))
}

/// The slots of a fixed-length pattern that carry a predicate of their own, paired with
/// it — the pivots [`split_chain`] could re-seed at, FAR END FIRST.
///
/// Far-first is not arbitrary. Re-seeding at the far end leaves the chain linear, which
/// is the shape every count/degree fast path recognizes; an interior split gives the seed
/// two branches and some of those paths decline it. So a pattern that can orient the
/// classic way should, and a split is what happens when it cannot.
///
/// Slot 0 is never a candidate: it is already the seed, and the ordinary seeding rule has
/// had it since before orientation existed.
fn split_candidates(plan: &Plan) -> Vec<(usize, Expr)> {
    let (top_pred, chain) = match plan {
        Plan::Filter { input, pred } => (Some(pred.clone()), input.as_ref()),
        other => (None, other),
    };
    let Some((_, hops)) = peel_hops(chain) else {
        return Vec::new();
    };
    let far = hops.len();
    let mut out: Vec<(usize, Expr)> = Vec::new();
    if let Some(p) = top_pred {
        if let Some(s) = (1..=far).find(|&s| reads_only_slot(&p, s)) {
            out.push((s, p));
        }
    }
    for (h, hop) in hops.iter().enumerate() {
        if let Some(p) = &hop.above {
            out.push((h + 1, p.clone()));
        }
    }
    // Far end first, then inward. A slot appearing twice cannot happen: the top predicate
    // reads one slot and `peel_hops` gives each hop at most one `above`, and if both land
    // on the same slot `split_chain` declines anyway.
    out.sort_by_key(|(slot, _)| std::cmp::Reverse(*slot));
    out
}

/// Rewrite every reference to slot `from` as slot `to`, leaving all others alone.
/// Only valid when the expression reads NOTHING but `from`, which every caller checks.
fn shift_slot(e: &Expr, from: usize, to: usize) -> Option<Expr> {
    if !reads_only_slot(e, from) {
        return None;
    }
    // With only `from` present, exchanging `from` and `to` renames it and can touch
    // nothing else.
    swap_slots(e, from, to)
}

/// Split a single-label `IsLabeled(slot 0, [L])` out of a conjunction, returning the
/// label and whatever predicate remains. A multi-label check (`:A|B`) stays in the
/// predicate — `Scan` carries one label, not a set — and so does anything that is not
/// a top-level conjunct.
fn lift_seed_label(pred: Expr) -> (Option<String>, Option<Expr>) {
    match pred {
        Expr::IsLabeled { slot: 0, labels } if labels.len() == 1 => {
            (labels.into_iter().next(), None)
        }
        Expr::And(a, b) => {
            let (label, rest) = lift_seed_label(*a);

            if label.is_some() {
                return (
                    label,
                    Some(match rest {
                        Some(rest) => Expr::And(Box::new(rest), b),
                        None => *b,
                    }),
                );
            }

            // The left side kept its predicate whole (nothing was lifted), so it is
            // always `Some` here; try the right.
            let left = rest.expect("nothing lifted from the left, so it survives");
            let (label, rest) = lift_seed_label(*b);

            (
                label,
                Some(match rest {
                    Some(rest) => Expr::And(Box::new(left), Box::new(rest)),
                    None => left,
                }),
            )
        }
        other => (None, Some(other)),
    }
}

/// The other end of a hop.
fn flip_dir(d: crate::ir::Dir) -> crate::ir::Dir {
    match d {
        crate::ir::Dir::Out => crate::ir::Dir::In,
        crate::ir::Dir::In => crate::ir::Dir::Out,
        crate::ir::Dir::Both => crate::ir::Dir::Both,
    }
}

/// Is this predicate one the seeding rewrites can turn into an index seek? Mirrors
/// what the existing seed rules accept: a property compared against a constant, on a
/// key the oracle actually has an index for.
fn seedable(pred: &Expr, idx: &dyn IndexOracle) -> bool {
    match pred {
        Expr::Compare { op, left, right } => {
            let key = match (left.as_ref(), right.as_ref()) {
                (Expr::Prop { key, .. }, Expr::Lit(_) | Expr::Param(_))
                | (Expr::Lit(_) | Expr::Param(_), Expr::Prop { key, .. }) => key,
                _ => return false,
            };

            match op {
                crate::ir::CompareOp::Eq => idx.has_hash_index(key),
                crate::ir::CompareOp::Lt
                | crate::ir::CompareOp::Le
                | crate::ir::CompareOp::Gt
                | crate::ir::CompareOp::Ge => idx.has_range_index(key),
                crate::ir::CompareOp::Ne => false,
            }
        }
        // A conjunction seeds if either side does; the rest stays as a residual.
        Expr::And(a, b) => seedable(a, idx) || seedable(b, idx),
        _ => false,
    }
}

/// The estimated share of the graph selected by whichever conjunct would seed, or
/// `None` when nothing can be estimated — no index, a bound that is a PARAMETER rather
/// than a literal, or a count the oracle gave up on because it was large.
fn seed_fraction_of(pred: &Expr, idx: &dyn IndexOracle) -> Option<f64> {
    match pred {
        Expr::Compare { op, left, right } => {
            // The mirrored spelling (`98 < b.age`) means the same thing with the
            // operator flipped — the equivalent-spellings rule applies to the COST
            // model too, not just to which plan is chosen.
            let (key, value, op) = match (left.as_ref(), right.as_ref()) {
                (Expr::Prop { key, .. }, Expr::Lit(v)) => (key, v, *op),
                (Expr::Lit(v), Expr::Prop { key, .. }) => (key, v, flip_cmp(*op)),
                _ => return None,
            };
            idx.seed_fraction(key, op, value)
        }
        // Whichever side seeds; a conjunction only ever seeds from one of them.
        Expr::And(a, b) => seed_fraction_of(a, idx).or_else(|| seed_fraction_of(b, idx)),
        _ => None,
    }
}

/// Would a seek on `key <op> value` beat scanning?
///
/// `seed_fraction` measures the share of the graph the predicate selects, capped at
/// [`SEEK_MAX_FRACTION`] — so `Some(_)` already means "within the threshold" and `None`
/// means the probe gave up because the count ran past it. Parameters do not complicate
/// this: `bind_params` runs BEFORE the optimizer, so a `$name` bound is an ordinary
/// literal by the time this rule sees it.
///
/// A TINY graph always seeds, and that is not a fudge to keep plan-shape tests green.
/// Below a few thousand nodes neither choice is measurable — a full scan of 1,000 nodes
/// is 1.9us and the worst possible seek over them is ~6us — so the rule would be
/// deciding nothing while changing plans, and churning plans that nobody can measure is
/// how a planner acquires behaviour no one can explain.
fn seek_beats_scan(idx: &dyn IndexOracle, key: &str, op: CompareOp, value: &Value) -> bool {
    if idx.live_nodes().is_some_and(|n| n < SEEK_FLOOR_NODES) {
        return true;
    }
    // The threshold stands in for "how cheap is a scan of this column", and that depends on
    // the ENCODING: a dictionary-encoded column compares `u32` codes, so its scan is ~2.7x
    // cheaper per row and the break-even selectivity falls with it. Item 407 measured both
    // curves at 200,000 nodes; the numeric one breaks even at ~15%, which is exactly where
    // `SEEK_MAX_FRACTION` already sits, so that path is deliberately untouched.
    let cap = seek_cap(idx, key);

    idx.seed_fraction(key, op, value)
        .is_some_and(|frac| frac <= cap)
}

/// Should `key = value` seed an `IndexSeek`, or is a scan cheaper?
///
/// The two halves are NOT the same question, and only one of them needs the oracle:
///
///   * No hash index. Seed anyway, and not merely as the old behaviour: the seek
///     degrades to a typed column scan inside `index_seek_ids`, which is the FASTEST
///     of the three shapes here — 194.7us on a 20%-selectivity key, against 291.7us
///     for the `Filter(Scan)` the planner would otherwise leave (E75). So there is
///     nothing to decide, and declining would only give two spellings of one
///     predicate different plans.
///   * A hash index exists, on a key with few distinct values. Now it matters, and it
///     is the same cliff the range seed had: the bucket is 20% of the graph, so the
///     seek materializes 40k scattered ids and binary-searches each against the label
///     bucket, where a scan streams the column. Measured 194.7us unindexed against
///     526.5us seeded — declaring the index made the query 2.7x SLOWER, 2.9x under
///     GROUP BY (E75).
///
/// Declining leaves `Filter(Scan)` at 291.7us, so the seeded regression is gone but a
/// declared index still costs this query 1.5x. That residual is NOT an index problem:
/// `Filter(Scan)` materializes the whole 200k-row batch and then compacts a keep list,
/// where the seek's fallback filters as it walks the label bucket — about 0.5ns/row of
/// batch overhead. Closing it wants a scan that takes a pushed-down predicate (which
/// the scan-fallback seek effectively IS), not a different index decision; see E75.
fn eq_seek_worth_it(idx: &dyn IndexOracle, key: &str, value: &Value) -> bool {
    if idx.has_hash_index(key) {
        return seek_beats_scan(idx, key, CompareOp::Eq, value);
    }
    unindexed_eq_seek_worth_it(idx, key, value)
}

/// The no-index half, extracted so the ARITHMETIC has somewhere to be tested (item 988).
///
/// A route choice is answer-equivalent by construction, so every mutant of a threshold comparison
/// survives the differential and fuzz suites — the lesson of `perf-gate-needs-its-own-test`. As a
/// free function over the oracle trait it can be unit-tested against a stub that returns a chosen
/// fraction, which is what gives the `<=` and the constant teeth.
///
/// Seeding remains the DEFAULT: the gate only fires when the oracle can actually price the
/// predicate (today, a `Bool` column — see [`UNINDEXED_SEEK_MAX_FRACTION`] for the curve and
/// `Store::bool_eq_count_capped` for why the other types answer `None`). A tiny graph seeds
/// regardless, for the same reason [`seek_beats_scan`] has a floor: below a few thousand nodes
/// neither route is measurable, and churning plans nobody can measure is how a planner acquires
/// behaviour nobody can explain.
fn unindexed_eq_seek_worth_it(idx: &dyn IndexOracle, key: &str, value: &Value) -> bool {
    if idx.live_nodes().is_some_and(|n| n < SEEK_FLOOR_NODES) {
        return true;
    }
    idx.unindexed_eq_fraction(key, value)
        .is_none_or(|frac| frac <= UNINDEXED_SEEK_MAX_FRACTION)
}

/// How many `IndexSeek` arms a multi-value seed will build — a DEPTH SAFETY VALVE, deliberately
/// far above where the selectivity gate bites, and that distance is the point.
///
/// A plan is a tree, so each arm is a `Union` node and the depth is the arm count. A cap is also
/// a PLAN BOUNDARY, which is the class of defect this whole rewrite exists to remove — so it
/// must not be the binding constraint. At 256 it was: `IN` with 256 items measured 0.87ms and
/// with 257 measured 40.01ms, a **46x step between adjacent spellings**. (Not a regression — 257
/// is just the un-seeded cost — but a trap, and exactly the shape of the bug this fixed.)
///
/// The gate is what should decide, and it does: at `SEEK_MAX_FRACTION` of a 200,000-vertex graph
/// with ~40 rows a value, it admits roughly 770 values and declines past that on COST. 4096
/// leaves the gate binding in every measured case while still bounding the tree.
const MULTI_SEEK_MAX_ARMS: usize = 4096;

/// The one key and the DISTINCT literal values an `x IN [..]` or a same-key `=`-OR-chain selects,
/// or `None` for anything else.
///
/// Both spellings, because they are one question: `normalize_pred` rewrites `x IN [literals]` to
/// an OR-chain at 32 items or fewer and leaves it as `Expr::In` above that, so handling only one
/// of them would make the 32/33 boundary a plan boundary — which is this engine's named bug class.
///
/// DECLINES rather than drops on an unseekable value, because dropping one would return fewer
/// rows. The exception is NULL, which is dropped: `key = null` is UNKNOWN, a `Filter` keeps only
/// TRUE, so a null arm contributes no rows either way. Values are restricted to the kinds an
/// index bucket keys cleanly — `Bool`, `Str` and a FINITE `Num` — the same restriction `in_set`
/// applies, and for the same reason: `group_key` puts two NaNs in one bucket where `=` makes NaN
/// equal to nothing.
fn multi_eq_target(pred: &Expr) -> Option<(String, Vec<Value>)> {
    let seekable = |v: &Value| match v {
        Value::Bool(_) | Value::Str(_) => true,
        Value::Num(n) => n.is_finite(),
        _ => false,
    };

    let (key, raw): (String, Vec<Value>) = match pred {
        Expr::In { needle, haystack } => {
            let Expr::Lit(Value::List(items)) = haystack.as_ref() else {
                return None;
            };
            (prop_path(needle)?, items.clone())
        }
        Expr::Or(_, _) => {
            let mut disj = Vec::new();
            flatten_or(pred.clone(), &mut disj);
            let mut key: Option<String> = None;
            let mut vals = Vec::with_capacity(disj.len());

            for d in &disj {
                let (k, v) = seek_target(d)?;

                match &key {
                    Some(seen) if *seen != k => return None,
                    Some(_) => {}
                    None => key = Some(k),
                }

                vals.push(v);
            }

            (key?, vals)
        }
        _ => return None,
    };

    let mut values: Vec<Value> = Vec::with_capacity(raw.len());

    for v in raw {
        if matches!(v, Value::Null) {
            continue;
        }

        if !seekable(&v) {
            return None;
        }

        // DEDUP, or a vertex whose key appears twice in the list would be emitted twice — the
        // arms concatenate without a dedup pass (`all: true`).
        if !values.iter().any(|x| crate::value::equals(x, &v)) {
            values.push(v);
        }
    }

    Some((key, values))
}

/// `Filter(key IN [literals])` or `Filter(key = a OR key = b OR …)` over `Scan(label)` → a
/// `UNION ALL` of one `IndexSeek` per distinct value.
///
/// Same rows as `Scan + Filter` as a MULTISET: the values are distinct so the arms select disjoint
/// vertex sets, and `all: true` concatenates without deduping. Row ORDER changes, which is
/// unspecified without an `ORDER BY` and is already how the single-value `IndexSeek` behaves.
///
/// # Why this requires a real hash index where the single-value seed does not
///
/// `eq_seek_worth_it` seeds even with NO hash index, because `index_seek_ids` then degrades to a
/// typed column scan that beats the `Filter(Scan)` it replaces (E75). That argument does not
/// survive multiplication: N arms without an index are N column scans, strictly worse than the one
/// scan they replace. So an absent index declines here — which `seed_fraction` does for free, by
/// returning `None` when `index_bucket_len` has no bucket to measure.
///
/// The gate is the SUMMED selectivity against the same [`SEEK_MAX_FRACTION`] the single-value seed
/// uses, which is the right shape: 33 values each selecting 0.02% is a seek, 33 values each
/// selecting 2% is a scan, and summing is what tells them apart. For `Eq` the oracle's fraction is
/// an exact bucket length rather than a capped probe, so the sum is exact too.
fn multi_seek(pred: &Expr, label: Option<String>, idx: &dyn IndexOracle) -> Option<Plan> {
    let (key, values) = multi_eq_target(pred)?;

    // The cost question lives in `multi_seek_worth_it`, shared with the conjunct rung: an index is
    // required at EVERY size (N arms without one are N column scans — the one argument that does
    // not survive multiplication), a tiny graph always seeds as `seek_beats_scan` does, and the
    // gate is the SUMMED selectivity.
    //
    // Its `< 2` clause is DEFENSIVE and currently UNREACHABLE here, which mutation established
    // rather than my reading it off the code: accepting a single value survives the whole suite,
    // because `normalize_pred` turns a one-element `IN` into a plain `Compare { op: Eq }` and the
    // single-seek branch above takes it first.
    if !multi_seek_worth_it(&key, &values, idx) {
        return None;
    }

    union_of_seeks(label, &key, values)
}

/// A left-leaning `UNION ALL` of one `IndexSeek` per value. `None` for an empty value list.
///
/// `all: true` concatenates WITHOUT deduping, which is correct only because the callers hand over
/// DISTINCT values — the arms then select disjoint vertex sets. Row order differs from a scan,
/// which is unspecified without an `ORDER BY` and already true of a single `IndexSeek`.
fn union_of_seeks(label: Option<String>, key: &str, values: Vec<Value>) -> Option<Plan> {
    let mut arms = values.into_iter().map(|value| Plan::IndexSeek {
        label: label.clone(),
        key: key.to_owned(),
        value,
    });
    let first = arms.next()?;

    Some(arms.fold(first, |acc, arm| Plan::Union {
        left: Box::new(acc),
        right: Box::new(arm),
        all: true,
        op: crate::ir::CombineOp::Union,
    }))
}

/// Is a multi-value seed on `key` over `values` worth it — a real hash index, a sane arm count,
/// and a SUMMED selectivity inside [`SEEK_MAX_FRACTION`]? Shared by the whole-predicate rewrite
/// and the conjunct rung so the two cannot drift on the cost question.
fn multi_seek_worth_it(key: &str, values: &[Value], idx: &dyn IndexOracle) -> bool {
    // A RANGE index serves a point probe too (item 402), so it admits a multi-value seed on the
    // same terms as a hash one: each arm is a real O(log n) lookup rather than another typed
    // column scan. `eq_cand`, the SINGLE-value rung, is deliberately left on `has_hash_index` —
    // widening it would change which conjunct a multi-predicate filter seeds, which is plan
    // churn this item does not need: a lone `k = v` already reaches the probe through the
    // fallback rung.
    if values.len() < 2
        || values.len() > MULTI_SEEK_MAX_ARMS
        || !(idx.has_hash_index(key) || idx.has_range_index(key))
    {
        return false;
    }

    if idx.live_nodes().is_none_or(|n| n >= SEEK_FLOOR_NODES) {
        let cap = seek_cap(idx, key);
        let mut total = 0.0;

        for v in values {
            match idx.seed_fraction(key, CompareOp::Eq, v) {
                Some(f) => total += f,
                None => return false,
            }

            // The SAME encoding-aware ceiling the single-value rung uses: a union of arms over
            // a dict-encoded column is competing with a `u32` code compare, so it has to be
            // proportionally more selective to win (item 407). Without this the two rungs
            // disagree about one column's scan cost.
            if total > cap {
                return false;
            }
        }
    }

    true
}

/// Below this many live nodes the seek-vs-scan choice is unmeasurable, so the planner
/// keeps its existing behaviour rather than churning the plan.
const SEEK_FLOOR_NODES: usize = 4_096;

/// Is reversing this pattern worth it — does the far-side predicate actually shrink
/// the pool?
///
/// When the pool can be measured, [`SEEK_MAX_FRACTION`] decides, and that is the
/// whole answer. When it CANNOT — a parameterized bound, or an oracle that declined —
/// fall back to the older, blunter rule: reverse only if the far node carries a label
/// that lifts onto the seed. That rule was never really about selectivity, but it
/// correlates well enough, and keeping it means a parameterized query behaves exactly
/// as it did before rather than silently losing orientation altogether.
///
/// `start_filtered`: the pattern's own start node has a filter, so reversing gives that up. The far end
/// must then be measured, and far more selective ([`FILTERED_START_MAX_FRACTION`]); a graph too small for
/// the choice to be measurable keeps the ordinary limit.
fn orient_is_worth_it(
    pred: &Expr,
    far: usize,
    start_filtered: bool,
    idx: &dyn IndexOracle,
) -> bool {
    let small = idx.live_nodes().is_some_and(|n| n < SEEK_FLOOR_NODES);
    match seed_fraction_of(pred, idx) {
        Some(frac) if start_filtered && !small => frac <= FILTERED_START_MAX_FRACTION,
        Some(frac) => frac <= SEEK_MAX_FRACTION,
        None if start_filtered => false,
        None => reverse_slots(pred, far).is_some_and(|p| lift_seed_label(p).0.is_some()),
    }
}

/// Can this plan be oriented — pattern eligible AND every expression that reads the
/// pattern's slots renameable? Checked BEFORE anything is rewritten, because a
/// half-applied reversal leaves slot references pointing at the wrong node, and that
/// is a silently wrong answer rather than a failure.
///
/// The subtlety that matters: SLOT INDICES ARE NOT GLOBAL. They name the columns of
/// whatever operator produced them, so a `Project` or an `Aggregate` starts a fresh
/// namespace — `Slot(0)` above an `Aggregate` is its first OUTPUT column, nothing to
/// do with the pattern underneath. Only the operators between the pattern and the
/// nearest enclosing projection see the pattern's slots, and only their expressions
/// may be renamed. (Renaming past that boundary is how the first version of this
/// rewrite turned `count(*)` into a read of a column that does not exist.)
/// Returns the FAR SLOT to orient on, which is also the swap consumers are renamed
/// with, or `None` if the plan must be left alone.
fn orient_eligible(plan: &Plan, idx: &dyn IndexOracle) -> Option<usize> {
    // The namespace must be CLOSED by a projection before the root. If the pattern's
    // slots are still exposed at the top, they ARE the query's output columns —
    // reversing would hand the caller `(b, a)` where it asked for `(a, b)`. That
    // returns wrong rows rather than failing, which is the one outcome this rewrite
    // must never risk.
    match orient_scan(plan, idx)? {
        (false, far) => Some(far),
        (true, _) => None,
    }
}

/// Walk to the pattern, verifying as we go. The `bool` is whether the subtree still
/// exposes the pattern's slot namespace to its parent (`false` = already closed by a
/// projection); the `usize` is the pattern's far slot, which fixes the rename.
fn orient_scan(plan: &Plan, idx: &dyn IndexOracle) -> Option<(bool, usize)> {
    match plan {
        // A projection CLOSES the namespace: its own expressions read the pattern's
        // slots (so they must be renameable), but everything above reads its outputs.
        Plan::Project { input, items } => {
            let (open, far) = orient_scan(input, idx)?;

            if !open {
                return Some((false, far));
            }

            items
                .iter()
                .all(|(_, e)| reverse_slots(e, far).is_some())
                .then_some((false, far))
        }
        Plan::Aggregate { input, keys, aggs } => {
            let (open, far) = orient_scan(input, idx)?;

            if !open {
                return Some((false, far));
            }

            (keys.iter().all(|(_, e)| reverse_slots(e, far).is_some())
                && aggs.iter().all(|a| {
                    a.arg
                        .as_ref()
                        .is_none_or(|e| reverse_slots(e, far).is_some())
                }))
            .then_some((false, far))
        }
        // Pass-through operators keep the namespace open.
        Plan::Distinct { input } => orient_scan(input, idx),
        // A page keeps the namespace open (its slots are its input's) but its SORT KEYS
        // read them, so they have to be renameable like any other consumer. Without
        // this arm the whole plan declined, and a pattern under an `ORDER BY` never
        // oriented at all.
        //
        // Reversing changes the order rows reach the sort, which with TIED keys and a
        // stable sort changes their order out of it. That is already true of every
        // seeding rewrite on this page — a `RangeSeek` yields index order where a
        // `Scan` yields id order — so a tie's position was never a property of the
        // query, only of the chosen plan. What must not change is the row SET.
        Plan::OrderPage { input, keys, .. } => {
            let (open, far) = orient_scan(input, idx)?;

            if !open {
                return Some((false, far));
            }

            keys.iter()
                .all(|k| reverse_slots(&k.expr, far).is_some())
                .then_some((true, far))
        }
        // A page keeps the namespace open (its slots are its input's) but its SORT KEYS
        // read them, so they have to be renameable like any other consumer. Without
        // this arm the whole plan declined, and a pattern under an `ORDER BY` never
        // oriented at all.
        //
        // Reversing changes the order rows reach the sort, which with TIED keys and a
        // stable sort changes their order out of it. That is already true of every
        // seeding rewrite on this page — a `RangeSeek` yields index order where a
        // `Scan` yields id order — so a tie's position was never a property of the
        // plan, only of the chosen plan. What must not change is the row SET, and that
        // is what the fuzzer checks here.
        // The pattern itself, or a residual filter over it.
        Plan::Filter { input, pred } => {
            if let Some((open, far)) = orient_scan(input, idx) {
                // A filter ABOVE the pattern: renameable and keeps the namespace.
                return if open {
                    reverse_slots(pred, far).is_some().then_some((true, far))
                } else {
                    Some((false, far))
                };
            }

            // Otherwise this may BE the pattern — and the decision is a TRIAL REWRITE,
            // not a re-derivation of the rewrite's conditions. Those two drifted apart
            // once already (the decision said yes, the rewrite declined, and consumers
            // were renamed around a pattern that never reversed — a half-applied
            // rename, which is a silently wrong answer). Asking `reverse_chain` itself
            // cannot drift, at the cost of one clone per candidate at plan time.
            let pattern = Plan::Filter {
                input: input.clone(),
                pred: pred.clone(),
            };
            best_pivot(&pattern, idx).map(|slot| (true, slot))
        }
        // A pattern with NOTHING above its last hop is rooted here rather than at a
        // `Filter`. `MATCH (a:L)-[:T]->(b:M)-[:T]->(c) WHERE b.k > v` — far node written
        // without a label — is exactly that shape, and until this arm existed it was never
        // considered: 648.8us against the 203.0us the same query gets when `c` carries a
        // label (E81).
        Plan::Expand { .. } => best_pivot(plan, idx).map(|slot| (true, slot)),
        _ => None,
    }
}

/// The slot to re-seed this pattern at, or `None` to leave it as written.
///
/// Candidates come from [`split_candidates`], FAR END FIRST, and each is a TRIAL REWRITE
/// through [`split_chain`] rather than a re-derivation of its conditions. Those two were
/// once derived independently and drifted: the decision said yes, the rewrite declined,
/// and the consumers above were renamed around a pattern that never moved — a half-applied
/// rename, which is a silently wrong answer rather than a failure.
fn best_pivot(pattern: &Plan, idx: &dyn IndexOracle) -> Option<usize> {
    let chain = match pattern {
        Plan::Filter { input, .. } => input.as_ref(),
        other => other,
    };
    let start_filtered = peel_hops(chain).is_some_and(|(seed, _)| seed.pred.is_some());
    for (slot, p) in split_candidates(pattern) {
        if !seedable(&p, idx) || !orient_is_worth_it(&p, slot, start_filtered, idx) {
            continue;
        }
        if split_chain(pattern.clone(), slot).is_some() {
            return Some(slot);
        }
    }
    None
}

/// Apply the reversal, renaming only the expressions that read the pattern's slots.
/// Mirrors [`orient_scan`] exactly; `far` is the swap [`orient_eligible`] settled on,
/// and the returned bool is whether the rebuilt subtree still exposes the pattern's
/// namespace.
fn orient_apply(plan: Plan, far: usize) -> (Plan, bool) {
    match plan {
        Plan::Project { input, items } => {
            let (inner, open) = orient_apply(*input, far);
            let items = if open {
                items
                    .into_iter()
                    .map(|(n, e)| {
                        let e = reverse_slots(&e, far).expect("eligibility checked");
                        (n, e)
                    })
                    .collect()
            } else {
                items
            };

            (
                Plan::Project {
                    input: Box::new(inner),
                    items,
                },
                false,
            )
        }
        Plan::Aggregate { input, keys, aggs } => {
            let (inner, open) = orient_apply(*input, far);
            let (keys, aggs) = if open {
                (
                    keys.into_iter()
                        .map(|(n, e)| {
                            let e = reverse_slots(&e, far).expect("eligibility checked");
                            (n, e)
                        })
                        .collect(),
                    aggs.into_iter()
                        .map(|mut a| {
                            a.arg = a
                                .arg
                                .map(|e| reverse_slots(&e, far).expect("eligibility checked"));
                            a
                        })
                        .collect(),
                )
            } else {
                (keys, aggs)
            };

            (
                Plan::Aggregate {
                    input: Box::new(inner),
                    keys,
                    aggs,
                },
                false,
            )
        }
        Plan::Distinct { input } => {
            let (inner, open) = orient_apply(*input, far);

            (
                Plan::Distinct {
                    input: Box::new(inner),
                },
                open,
            )
        }
        Plan::OrderPage {
            input,
            keys,
            skip,
            limit,
            fault_on_element,
        } => {
            let (inner, open) = orient_apply(*input, far);
            let keys = if open {
                keys.into_iter()
                    .map(|mut k| {
                        k.expr = reverse_slots(&k.expr, far).expect("eligibility checked");
                        k
                    })
                    .collect()
            } else {
                keys
            };

            (
                Plan::OrderPage {
                    input: Box::new(inner),
                    keys,
                    skip,
                    limit,
                    fault_on_element,
                },
                open,
            )
        }
        Plan::Filter { input, pred } => {
            // The pattern is a Filter over the hop chain; anything else is a residual
            // filter sitting above it.
            // Re-seed at the pivot `orient_scan` settled on, rather than re-deriving one.
            // The two used to be derived independently and drifted apart once, which
            // renamed consumers around a pattern that never reversed.
            if let Some((reseeded, _)) = split_chain(
                Plan::Filter {
                    input: input.clone(),
                    pred: pred.clone(),
                },
                far,
            ) {
                return (reseeded, true);
            }

            let (inner, open) = orient_apply(*input, far);
            let pred = if open {
                reverse_slots(&pred, far).expect("eligibility checked")
            } else {
                pred
            };

            (
                Plan::Filter {
                    input: Box::new(inner),
                    pred,
                },
                open,
            )
        }
        // The `Expand`-rooted pattern, mirroring `orient_scan`'s arm for it.
        //
        // The boundary between "the pattern" and "a residual filter above it" is now
        // decided in opposite orders by the two functions — `orient_scan`'s `Filter` arm
        // recurses first and treats itself as the pattern only if that fails, while this
        // one tries the rewrite on itself first. That looked like a drift hazard worth
        // refusing the arm over, and it is not one: whichever side absorbs the filter, the
        // subtree comes back rebuilt with `open = true` and the parent renames only its OWN
        // expressions, so the two decompositions differ in where the residual predicate
        // sits and not in the rows or the rename. The fuzzer is the evidence, not this
        // paragraph — `optimizing_preserves_rows_with_indexes` is what would show a
        // mismatch, and a poisoned branch confirms it reaches here.
        plan @ Plan::Expand { .. } => match split_chain(plan.clone(), far) {
            Some((reseeded, _)) => (reseeded, true),
            None => (plan, false),
        },
        other => (other, false),
    }
}
