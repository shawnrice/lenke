//! Generative differential test for the optimizer: does rewriting change the answer?
//!
//! One invariant, and it is the optimizer's entire contract:
//!
//! ```text
//! for every plan p and store s:   run(optimize_indexed(p, s), s)  ≡  run(p, s)
//! ```
//!
//! `assert_rows_preserved` in `tests.rs` has always checked exactly this. The gap it
//! leaves is COVERAGE, and it is the expensive kind: the inputs are hand-written, so
//! they only ever cover bugs someone already thought of. Three wrong-answer bugs
//! shipped through that gap in one week (see below), and each was caught by the first
//! test written AFTER the fact. This generates the inputs instead.
//!
//! # Why the existing probes could not catch these
//!
//! It is tempting to say the integration probes measure speed and the unit tests check
//! answers. That is wrong, and believing it points at the wrong fix: `simd_index_probe`
//! E66/E69/E72 all DO assert answers, against an unindexed control, which is a sound
//! oracle. Those assertions ran and passed while the engine returned wrong rows.
//!
//! The oracle was fine. The FIXTURE could not express the error, for two independent
//! reasons, and every miss needed both:
//!
//! 1. **Interchangeable nodes.** `social_store` gives every node the label `Person` and
//!    every edge the type `KNOWS`. Orientation's whole job is permuting WHICH SLOT
//!    HOLDS WHICH NODE. On a graph where nodes are label-interchangeable, a permutation
//!    is close to unobservable by construction.
//! 2. **Permutation-invariant output.** E72 asks `count(*)`. No scramble of slots can
//!    change a count unless it changes which rows MATCH — which needs per-position
//!    predicates, which needs the fixture point 1 says we do not have.
//!
//! So the two things this module does differently are those two, inverted:
//!
//! - [`fixture`] makes every node distinguishable (a unique `name`) and every POSITION
//!   distinguishable (labels with deliberately different coverage, several edge types).
//!   If two slots hold different nodes, swapping them changes the output.
//! - [`gen_plan`] emits "project every slot, in order" as its most common shape. That
//!   projection is the canary. A generator that mostly emitted `count(*)` would inherit
//!   E72's blindness exactly.
//!
//! # The three it was built from
//!
//! - renaming slots across an `Aggregate`, which turned `count(*)` into a read of a
//!   column that does not exist, and with no projection at all returned the pattern's
//!   own slots reversed (`carol, carol` for `alice, bob`);
//! - a two-hop reversal that put the MIDDLE node's label check on the far end, dropping
//!   rows — invisible where every node carries the same label;
//! - a three-hop reversal renamed with a single end-swap, leaving slots 1 and 2 crossed
//!   — wrong only when the middle nodes are distinguishable.
//!
//! # It was validated by MUTATION TESTING, and that is the only reason to trust it
//!
//! This passed on the first run. So does a test that checks nothing, and the two look
//! identical from the outside — so each historical bug was re-introduced into `opt.rs`
//! and the fuzzer had to catch it:
//!
//! ```text
//!   rename with a single end-swap instead of the full permutation   seed 21
//!   an intermediate predicate placed on the far end                 seed 16
//!   orienting when the pattern's slots ARE the output columns       seed 0
//!   a residual filter above the pattern left un-renamed             seed 9
//! ```
//!
//! Two of those needed the GENERATOR widened before they were catchable, which is the
//! useful part — both were shapes a reasonable person forgets:
//!
//! - **no projection at all.** Every realistic query has a `RETURN`, so a generator
//!   naturally wraps every pattern in one. But that is precisely the shape where the
//!   pattern's slots are the result columns, and reversing them reorders the answer.
//! - **a `Distinct` between the pattern and its consumer.** Adjacent filters are merged
//!   by the fixpoint before orientation runs, so a residual filter can only survive
//!   above the pattern with something in between. Without that shape,
//!   `orient_apply`'s rename-the-filter-above branch is UNREACHABLE — confirmed by
//!   instrumenting it across 2,000 plans and never hitting it — and a mutation of that
//!   branch passed silently.
//!
//! # Widening it found a real bug, and four gaps in itself
//!
//! The first version chained one to three `Expand`s from a single scan. Widening it to
//! six hops, joins, var-length hops, mid-plan projections and disjunctions did two
//! things, and the second matters more than the first.
//!
//! It found a SHIPPED BUG, two days old, in `peel_hops`/`shift_slot`: both asked
//! `max_slot(pred) == Some(endpoint)` where they meant "reads that slot and no other".
//! A predicate over slots {1, 4} has a maximum of 4, so it was attributed to hop 4 and
//! renamed as though slot 1 were not there — emerging as a read of slot 4 at a point
//! where only slots 0 and 1 exist. `reverse_chain` documents this exact trap for the
//! FAR predicate, where a maximum of 0 is sufficient because 0 is also the minimum; the
//! middle of a chain has no such luck. See [`super::reads_only_slot`].
//!
//! And mutation testing found four holes in the GENERATOR, each invisible until a
//! mutation went uncaught:
//!
//! - **no projection at all** — every realistic query has a `RETURN`, so a generator
//!   wraps every pattern in one; but that is the shape whose slots ARE the result
//!   columns.
//! - **a `Distinct` between the pattern and its consumer** — without something in
//!   between, adjacent filters merge and `orient_apply`'s rename-the-filter-above
//!   branch is unreachable.
//! - **predicates reading more than one slot** — with single-slot predicates
//!   `split_pushable` never actually SPLITS, so the mixed-conjunction pushdown (the
//!   largest bug of the week) was generated exactly never.
//! - **disjunctions** — a mixed `And` is taken apart by that same split before
//!   orientation sees it, so only a mixed `Or` reaches `reverse_chain` still reading
//!   both ends. Adding them is what surfaced the shipped bug above.
//!
//! The pattern is consistent: the gaps were all shapes that are *rare in real queries*
//! and therefore absent from an unexamined generator, while being exactly where the
//! rewrites' assumptions are load-bearing.
//!
//! # A second widening, and what it cost
//!
//! Adding predicate variety — all four range operators, BOTH OPERAND ORDERS, equality
//! on a hash-indexed key, `IN`, `PropertyExists`, `Not`, two-sided ranges — plus absent
//! properties, deleted nodes and two more indexed keys, did three things worth knowing:
//!
//! - It made the repo's OWN documented bug class testable for the first time. "The
//!   planner recognized one spelling and scanned for another" is the shape behind every
//!   index-seeding bug in the old engine; a mutation that stops `range_seek_target`
//!   flipping the operator for `lit < prop` is caught at seed 22, and could not have
//!   been caught at all before, because only one operand order was ever generated.
//! - It DILUTED the rewrites under study, twice. Plans reaching an index fell 659 → 164
//!   (nine predicate forms, of which four seed), then recovered to 444 once the anchor
//!   position was restricted to seekable forms and the new keys were actually indexed.
//!   Only the coverage test noticed; every correctness test stayed green throughout.
//! - It made a shape stop being generated by ACCIDENT. The two-slot intermediate
//!   predicate that found yesterday's bug arose only when pushdown happened to relocate
//!   a top-level `Or` into the middle of a chain. Diluting the corpus broke that
//!   accident, and the mutation for a bug this fuzzer had found the day before stopped
//!   being caught. It is now generated deliberately. **A shape worth testing is worth
//!   generating on purpose** — relying on one rewrite to set up another's test case is
//!   a dependency nobody records and everybody breaks.
//!
//! # A third widening: bound edges, and an index that changed the answer
//!
//! Teaching the generator `bind_edge` hops — which append TWO slots, edge then node —
//! turned it red on the FIRST run, and on a shipped feature rather than this week's
//! work. An interval-index SEEK did not filter by edge type. The RI-tree is keyed on
//! the interval alone and knows nothing about types, and the seek path pushed every
//! overlapping edge without consulting `want`, while the SCAN path had always filtered
//! correctly via `for_each_nbr`.
//!
//! So `-[r:T]->` with an interval predicate returned edges of every type the moment an
//! interval index existed. **Creating an index changed the answer**, silently, on
//! exactly the bitemporal "as of" query the index exists to serve. Nothing had caught
//! it because every test covering interval overlap had either one edge type or no
//! index — the bug needs both an index AND a type filter, and no hand-written fixture
//! had ever combined them.
//!
//! Bound edges were picked deliberately rather than at random: every bug this fuzzer
//! has found is a slot index computed one way in one place and another way somewhere
//! else, and a hop appending two slots is where such an assumption breaks first.
//!
//! # A fourth widening: paging, ordering and real aggregates
//!
//! `ORDER BY` / `LIMIT` needed a change to the ORACLE, not just the generator, and the
//! reasoning is the interesting part. `OrderPage` sorts STABLY, so when sort keys tie,
//! which rows survive a `LIMIT` depends on the order rows arrived in — and the arrival
//! order is exactly what optimizing is allowed to change. Comparing sequences under
//! ties would report differences the engine is free to have.
//!
//! The way out is to make the key TOTAL: every page sorts on a tuple of all slots'
//! `name`, which is unique per node, so the only equal keys are identical rows. The
//! window is then the same whatever the arrival order, and `check` can compare ORDER
//! and not merely membership — strictly stronger, and it catches a top-k returning the
//! right rows in the wrong sequence. Edges have no `name`, so a chain carrying a bound
//! edge simply is not paged, rather than paged under a key that is only nearly total.
//!
//! This round found no engine bug. It found one in the FUZZER: the first version sorted
//! `Prop{slot,"name"}` above a projection, where the slots already hold names, so every
//! key was null, every key tied, and it reported a "failure" at seed 1461 that was the
//! oracle's fault. Worth stating plainly because a generative test that reports a
//! difference is persuasive, and the first question has to be whether the difference is
//! real.
//!
//! Also added: aggregates beyond `count` (`Sum`/`Min`/`Max`/`Avg`, optionally
//! `DISTINCT`, optionally grouped), each of which routes to a different fast path.
//!
//! # A fifth widening: set operations, and two more bugs
//!
//! `UNION` / `EXCEPT` / `INTERSECT` are the only place this generator nests one whole
//! query inside another, capped at one level. Adding them found a **user-facing panic
//! reachable from ordinary GQL**:
//!
//! ```text
//! MATCH (a:Person)-[:KNOWS]->(b) RETURN a.name AS x, b.name AS y
//! UNION ALL MATCH (n:Person) RETURN n.name AS x
//! ```
//!
//! The general path had always padded a short arm's rows with NULLs exactly as
//! `Plan::Union` documents. The bug was in the fast-path GUARD, which indexes the right
//! arm up to the LEFT arm's width and was computed EAGERLY — before the width check in
//! the `if` that guards it. So the out-of-range read happened while deciding whether
//! the fast path applied, in a case where it never did.
//!
//! Orientation also learned to see through `OrderPage`, which it previously declined
//! outright, so a pattern under an `ORDER BY` never oriented.
//!
//! # The oracle is the thing most likely to be wrong
//!
//! Twice now a reported failure has been this file's fault rather than the engine's,
//! and both times the mistake was the same shape: a claim about the SORT KEY that was
//! not checked.
//!
//! - Sorting `Prop{slot,"name"}` above a projection, where the slots already hold the
//!   names, so every key was null and every row tied (seed 1461).
//! - Treating `keys.len() >= width` as "total", which a one-key page over a one-column
//!   input satisfies while sorting on a property with seven values (seed 96445).
//!
//! Both produced confident, reproducible "differences". The first question about any
//! failure here is whether the difference is real, and the second is whether the oracle
//! earned the right to make the comparison it made.
//!
//! # A sixth widening: shortest paths and quantified groups
//!
//! Both were picked for the same reason bound edges were: SLOT ARITHMETIC. Every bug
//! this has found is an index computed one way in one place and another way somewhere
//! else, and these two are where there is most room to get that wrong.
//!
//! `RepeatGroup` is the extreme case — it appends the endpoint FIRST and then one LIST
//! column per `group_binds` entry, so a hop grows the row by `1 + binds` rather than by
//! one. `ShortestPath` is tamer but has its own predicate-pushdown arm, built on the
//! same `split_pushable` the `Expand` arm only learned to use this week.
//!
//! Both also carry a predicate over a MINI-SCOPE rather than the outer row —
//! `ShortestPath`'s `edge_pred` reads the edge at scalar slot 0, `RepeatGroup`'s
//! `per_rep_pred` reads source/edge/target at slots 0/1/2 — so anything renaming slots
//! while walking a plan has to leave them alone. A generator that never emitted one
//! could not tell whether that held.
//!
//! No engine bug this round, but not vacuous either: the `ShortestPath` pushdown arm is
//! reached over 23,000 times in a default sweep, and a mutation that drops its residual
//! is caught.
//!
//! One measurement fixed along the way: `multi_hop` counted only `Expand`s, so a chain
//! whose second hop was var-length or shortest-path read as single-hop. Adding these
//! operators looked like a 40% coverage LOSS that was entirely the metric's fault.
//!
//! # A seventh widening: optional hops, and a whole CLASS of panic
//!
//! `OptionalExpand` is the only operator here that puts a NULL NODE into a frontier: a
//! row with no matching neighbour lands the `u32::MAX` sentinel. Generating it turned
//! the fuzzer red immediately, and kept it red through six further sites, because the
//! bug was not one place — it was a CLASS.
//!
//! Every TYPED fast path in the filter and mask layers read its column by the frontier
//! id directly (`present[id as usize]`), while the general `eval_mask` path had always
//! treated the sentinel as UNKNOWN and dropped the row. So the panic appeared only when
//! the predicate was simple enough to take a fast path — which is the common case.
//! Eleven guards across eight functions now; `index_seek_ids` and `range_seek_ids` take
//! their ids from the store and cannot see a sentinel, so they are left alone.
//!
//! Reachable from ordinary GQL in two spellings (`WHERE` directly inside `OPTIONAL
//! MATCH` is rejected by the parser, which is why the obvious one was safe):
//!
//! ```text
//! MATCH (a:N) OPTIONAL MATCH (a)-[:T]->(x) FILTER x.age > 0 RETURN a.name AS n
//! MATCH (a:N) OPTIONAL MATCH (a)-[:T]->(x) MATCH (a) WHERE x.age > 0 RETURN a.name AS n
//! ```
//!
//! # Everything generated was renameable, so the rename guards were untested
//!
//! Mutation testing then found a SYSTEMATIC hole rather than a missing shape. Every
//! expression this generator emitted — `Prop`, `IsLabeled`, `Compare`, `And`/`Or`/`Not`,
//! `In`, `PropertyExists`, `Slot` — is one `map_slots` can rewrite. So every
//! `swap_slots(...).is_some()` check in `orient_scan`, over projection items, aggregate
//! keys, filter predicates and sort keys, was trivially TRUE, and deleting one changed
//! nothing.
//!
//! Those checks exist for what the rename REFUSES: records, maps, CASE, index reads, the
//! subquery family, every path expression. [`gen_unrenameable`] emits a `Case`, which is
//! the cheapest of those and the only one that still evaluates to an ordinary value, so
//! the plan runs and the comparison stays meaningful — the point being that orientation
//! must DECLINE rather than rewrite around it. Two guards that were no-ops against the
//! old corpus are now caught when removed.
//!
//! The lesson generalizes past this file: a generator built only from the shapes a
//! rewrite ACCEPTS cannot test the branch where it declines.
//!
//! # Reading an uncaught mutation
//!
//! It means one of two things, and they are opposite. Either the generator cannot reach
//! the shape (a real hole — widen it), or the mutated code is REDUNDANT with another
//! guard that catches the same error (defence in depth — nothing to fix). The
//! `max_slot`-versus-`reads_only_slot` pair is the second kind: reverting either guard
//! alone is masked by the other, and only reverting BOTH reproduces the bug. Check
//! which case you are in before widening anything.
//!
//! When adding a rewrite, mutate it and check this catches it. A generative test whose
//! teeth have never been verified is worse than no test, because it is believed.
//!
//! # Density falls as shapes are added, and that is fine
//!
//! Every widening spends probability that used to go somewhere else, so the fraction of
//! plans reaching any given rewrite drifts down — plans that seed an index went 33% to
//! 10% across five widenings. That is arithmetic, not decay: fixed probability mass
//! spread over more shapes, while the total reachable SURFACE grows every time. The
//! extra seeds are not buying back something lost; they are covering the shapes that
//! did not exist before.
//!
//! So the answer is just to run more seeds, and seeds are nearly free — 25k in 2.2s,
//! in parallel with the rest of the suite. The density floors in the coverage test
//! still get recalibrated as shapes are added; their job is to catch the generator
//! silently drifting to trivia, not to hold any particular mix. Lowering a floor while
//! SHRINKING the sweep would be the thing to avoid.
//!
//! If density ever fell far enough that covering one rewrite needed a genuinely slow
//! sweep, the answer would be weighted generation — bias the mix toward under-covered
//! shapes — not a smaller generator. Nowhere near that: every mutation is still caught
//! under seed 1,200.
//!
//! # Scope
//!
//! Deliberately narrow, and narrow in a way that keeps failures readable: 24 nodes,
//! degree 2-3, at most three hops. A failing seed is small enough to print and step
//! through, and even a fully unoriented three-hop cross product stays trivial. Seeds
//! are fixed so CI is deterministic; `LENKE_OPT_FUZZ_SEEDS` runs more locally.

use super::{optimize_indexed, IndexOracle};
use crate::exec::Rows;
use crate::ir::{Agg, AggFn, ArithOp, CompareOp, Dir, Expr, PathMode, Plan};
use crate::store::{Builder, Store};
use crate::value::Value;

/// A dep-free deterministic PRNG, so a failing seed replays exactly.
struct Lcg(u64);

impl Lcg {
    fn next(&mut self) -> u64 {
        // Numerical Recipes' LCG constants; adequate for choosing between a handful
        // of shapes, and the point here is reproducibility, not statistical quality.
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        self.0 >> 16
    }

    /// A value in `0..n`.
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    /// True with probability `num/den`.
    fn chance(&mut self, num: u64, den: u64) -> bool {
        self.next() % den < num
    }

    fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[self.below(xs.len())]
    }
}

/// Labels carried by fixture nodes, in DELIBERATELY different proportions — the point
/// is that `IsLabeled(slot i, L)` and `IsLabeled(slot j, L)` select different things,
/// so moving a label check between positions changes the answer.
const LABELS: [&str; 4] = ["Node", "Wide", "Half", "Rare"];
/// Edge types, so a hop's type is a distinguishing feature too.
const ETYPES: [&str; 3] = ["T1", "T2", "T3"];
/// A low-cardinality string property — what an equality seek is actually for.
const TAGS: [&str; 3] = ["red", "green", "blue"];
/// Numeric keys, one always present and one sometimes absent.
const NUM_KEYS: [&str; 2] = ["age", "score"];

const NODES: u32 = 24;

/// The STRUCTURAL shape of a fixture — every dimension that was previously a FIXED
/// function of the node index, and therefore identical in all sixteen "different" fixtures.
///
/// Measured before this existed: `fixture(0)`, `fixture(1)`, `fixture(7)` and `fixture(15)`
/// all had 22 live nodes, labels at 22/11/7/3, `age` present on 20, and 3 distinct tags.
/// Only the edge wiring differed (63/62/58/57 edges). So
/// `optimizing_preserves_rows_across_fixtures` claimed to vary "density or label
/// distribution" and varied neither.
///
/// Each field is here because a THRESHOLD in the engine turns on it, not for variety's sake:
///
///   * `nodes` — `SEEK_FLOOR_NODES` (4,096) switches the seek-vs-scan gate on. Below it every
///     seedable predicate seeds; above it about half are declined.
///   * `label_every` — label density, which is what the `IsLabeled` bitset-vs-probe estimate
///     weighs against the row count. (A period of 1 makes a label universal, but that alone
///     was never the gap: `Node` is on every node in every shape, so the tautology
///     short-circuits were always reachable.)
///   * `age_absent_every` — three-valued logic. 0 means always present, which is the only
///     shape where a seek and a scan cannot disagree about missing rows.
///   * `tag_distinct` — `dict_encode` keeps a column as `Str` unless its distinct values are
///     at most half the rows, and the `Dict` and `Str` arms are different code in `DISTINCT`,
///     in the filter fast paths, and in the dedup fold.
///   * `deg` / `hub` — degree drives every count and orientation decision, and a hub makes
///     one node's adjacency dominate.
///   * `delete_every` — 0 means no tombstones, so `live_node_count == node_count` and the
///     whole-graph sweep shortcuts fire. Non-zero is the only way a seek and a scan can
///     disagree about a deleted id.
///   * `etypes` — one type makes every hop's type filter trivially satisfied
///     (`want_covers_all_etypes`), which is a different branch from a partial want.
#[derive(Clone, Copy)]
struct Shape {
    name: &'static str,
    nodes: u32,
    /// Periods for `Half` / `Wide` / `Rare`. A period of 1 makes the label universal.
    label_every: [u32; 3],
    /// `age` is absent when `i % this == 0`; 0 means always present.
    age_absent_every: u32,
    /// How many distinct `tag` values to spread over the nodes.
    tag_distinct: u32,
    /// Out-degree range, inclusive of the low bound.
    deg: (u32, u32),
    /// Give node 0 an edge to everything, so one adjacency dominates.
    hub: bool,
    /// Delete when `i % this == 7`; 0 means no deletions.
    delete_every: u32,
    /// How many of `ETYPES` to use. 1 makes every hop's type filter trivial.
    etypes: usize,
    /// MEASURED cost of one plan on this shape, relative to the baseline. Used to give each
    /// shape an equal share of WALL CLOCK rather than an equal number of plans.
    ///
    /// Measured, not guessed, and the guess was badly wrong: edge count was tried as a proxy
    /// first and barely moved the total, because cost scales with how far a chain fans out
    /// per hop rather than with edges. `scratch_cost_by_shape` produced these; re-measure if
    /// a shape changes.
    cost: f64,
}

/// The shapes, each named for the threshold it is here to cross. Hand-picked rather than
/// randomized: a random shape lands in the middle of every range, and the middle is where
/// nothing switches over.
const SHAPES: [Shape; 8] = [
    // The historical fixture, kept first so its behaviour is still covered.
    Shape {
        name: "baseline",
        nodes: 24,
        label_every: [2, 3, 8],
        age_absent_every: 9,
        tag_distinct: 3,
        deg: (2, 3),
        hub: false,
        delete_every: 11,
        etypes: 3,
        cost: 1.0,
    },
    // Every node carries `Half`. NOT for the universal-label short-circuits — `Node` is on
    // every node in every shape, so those were already reachable, which is worth knowing
    // before adding a shape "for" them. What this changes is label DENSITY: `Half` at 100%
    // instead of 50% moves the bucket size the `IsLabeled` bitset-vs-probe estimate weighs
    // against the row count.
    Shape {
        name: "universal Half",
        nodes: 40,
        label_every: [1, 3, 8],
        age_absent_every: 9,
        tag_distinct: 3,
        deg: (2, 3),
        hub: false,
        delete_every: 11,
        etypes: 3,
        cost: 1.1,
    },
    // No tombstones: live == total, so the whole-graph sweep shortcuts fire.
    Shape {
        name: "no deletions",
        nodes: 40,
        label_every: [2, 3, 8],
        age_absent_every: 9,
        tag_distinct: 3,
        deg: (2, 3),
        hub: false,
        delete_every: 0,
        etypes: 3,
        cost: 1.3,
    },
    // `age` on every node: a seek and a scan cannot disagree about missing rows.
    Shape {
        name: "no absent props",
        nodes: 40,
        label_every: [2, 3, 8],
        age_absent_every: 0,
        tag_distinct: 3,
        deg: (2, 3),
        hub: false,
        delete_every: 11,
        etypes: 3,
        cost: 0.85,
    },
    // `tag` distinct on nearly every node, so `dict_encode` declines and the `Str` arms run.
    Shape {
        name: "high-card tag (no dict)",
        nodes: 40,
        label_every: [2, 3, 8],
        age_absent_every: 9,
        tag_distinct: 40,
        deg: (2, 3),
        hub: false,
        delete_every: 11,
        etypes: 3,
        cost: 1.0,
    },
    // One edge type, so every hop's type filter is trivially satisfied.
    Shape {
        name: "single etype",
        nodes: 40,
        label_every: [2, 3, 8],
        age_absent_every: 9,
        tag_distinct: 3,
        deg: (2, 3),
        hub: false,
        delete_every: 11,
        etypes: 1,
        cost: 0.8,
    },
    // A hub: one adjacency dominates. DELIBERATELY MODEST — the first version used degree
    // 4-8 plus a hub to every node, which measured 95.8ms/plan against 0.1-0.2 for every
    // other shape, because a 4-hop chain over degree 7 explodes. 600x the cost for one
    // property is not a trade worth making; degree 2-4 with a hub to every third node keeps
    // "one node's adjacency dominates" and costs ~1.5x the baseline.
    Shape {
        name: "hub",
        nodes: 40,
        label_every: [2, 3, 8],
        age_absent_every: 9,
        tag_distinct: 3,
        deg: (2, 4),
        hub: true,
        delete_every: 11,
        etypes: 3,
        cost: 16.0,
    },
    // Sparse: many nodes reach nothing, so a hop empties the frontier.
    Shape {
        name: "sparse",
        nodes: 40,
        label_every: [2, 3, 8],
        age_absent_every: 9,
        tag_distinct: 3,
        deg: (0, 1),
        hub: false,
        delete_every: 11,
        etypes: 3,
        cost: 0.65,
    },
];

/// A graph where every node and every POSITION is distinguishable.
///
/// Each node gets a unique `name`, so a projection of the pattern's slots is a
/// fingerprint of which node landed where. `age` spreads over 0..20 so a range
/// predicate can be genuinely selective — orientation is gated on the far predicate
/// selecting under ~15% of the graph, so without tight bounds the rewrite under test
/// would simply decline and the fuzzer would cover nothing.
fn zz_score(i: u32) -> f64 {
    match i % 11 {
        9 => f64::NAN,
        _ => f64::from(i % 7),
    }
}

fn fixture(seed: u64) -> Store {
    fixture_sized(seed, NODES)
}

/// The same fixture at an arbitrary node count, at the baseline shape.
fn fixture_sized(seed: u64, nodes: u32) -> Store {
    fixture_shaped(seed, Shape { nodes, ..SHAPES[0] })
}

/// Build a fixture to a [`Shape`]. One definition, so a dimension cannot be varied in one
/// test and quietly fixed in another.
fn fixture_shaped(seed: u64, shape: Shape) -> Store {
    let mut rng = Lcg(seed ^ 0x9E37_79B9_7F4A_7C15);
    let mut b = Builder::default();
    let nodes = shape.nodes;

    for i in 0..nodes {
        let mut labels: Vec<&str> = vec!["Node"];
        for (l, every) in ["Half", "Wide", "Rare"].iter().zip(shape.label_every) {
            if every > 0 && i % every == 0 {
                labels.push(l);
            }
        }
        // `name` is unique (the permutation fingerprint); `age` is numeric and sometimes
        // absent, so a predicate over it is three-valued and a seek has to agree with a scan
        // about the missing rows; `tag` is the string key an equality seek is for, at a
        // cardinality the shape chooses so `dict_encode` can be pushed either way.
        let tag = match i % 17 {
            0 => "\u{1F600}\u{1F600}".to_string(), // surrogate pairs: 4 UTF-16 units, 8 bytes
            1 => String::new(),
            2 => "z".repeat(300), // long enough to cross any short-string threshold
            _ => format!("t{}", i % shape.tag_distinct.max(1)),
        };
        let mut props: Vec<(&str, Value)> = vec![
            ("name", Value::Str(format!("n{i}").into())),
            ("score", Value::Num(zz_score(i))),
            ("tag", Value::Str(tag.as_str().into())),
        ];
        if shape.age_absent_every == 0 || i % shape.age_absent_every != 0 {
            props.push(("age", Value::Num(f64::from(i % 20))));
        }
        b.node(&labels, &props);
    }

    let (lo, hi) = shape.deg;
    let span = hi.saturating_sub(lo) + 1;
    let etypes = &ETYPES[..shape.etypes.clamp(1, ETYPES.len())];
    for i in 0..nodes {
        for _ in 0..(lo + rng.below(span as usize) as u32) {
            let dst = rng.below(nodes as usize) as u32;
            b.edge(i, dst, etypes[rng.below(etypes.len())]);
        }
    }
    if shape.hub {
        // Every third node, not every node: a full hub over a degree-4 graph is what made
        // this shape 600x the cost of the others.
        for dst in (0..nodes).step_by(3) {
            b.edge(0, dst, etypes[0]);
        }
    }

    let mut store = b.build();

    // EDGE PROPERTIES, so a BOUND edge variable has something to be predicated on.
    // `lo`/`hi` are a half-open interval per edge, which is what the interval-overlap
    // fusion rewrite exists for; `w` is an ordinary numeric for range predicates.
    for eid in 0..store.edge_count() as u32 {
        let elo = f64::from(eid % 10);
        store.set_edge_prop(eid, "lo", Value::Num(elo));
        store.set_edge_prop(eid, "hi", Value::Num(elo + f64::from(1 + eid % 5)));
        store.set_edge_prop(eid, "w", Value::Num(f64::from(eid % 6)));
    }

    // DELETED nodes. `range_seek_ids` filters them out explicitly and a plain scan must
    // agree — a seek that forgets the tombstone check returns rows the scan does not, which
    // is exactly the kind of divergence a hand-written fixture never has, because
    // hand-written fixtures are freshly built. A shape with `delete_every == 0` is the
    // control: there, `live_node_count == node_count` and the whole-graph shortcuts fire.
    if shape.delete_every > 0 {
        for i in 0..nodes {
            if i % shape.delete_every == 7 {
                store.delete_node(i);
            }
        }
    }

    store
}

/// Index every key the generator writes predicates against.
///
/// Indexing only some of them is a silent coverage hole rather than a conservative
/// choice: `seedable` asks the oracle, so a predicate on an UNINDEXED key makes
/// orientation decline, and widening the generator to `tag` and `score` without
/// indexing them dropped plans-that-reach-an-index from 659 per 2,000 to 169.
fn index_all(store: &mut Store) {
    store.create_index("name");
    store.create_index("tag");
    store.create_range_index("age");
    store.create_range_index("score");
    // The RI-tree over each edge's half-open [lo, hi). Without it the interval-overlap
    // rewrite still fires (`IntervalExpand` is seek-or-scan), but the seek half of it
    // is never exercised.
    store.create_interval_index("lo", "hi");
}

/// Put the store into one of the FOUR states `for_each_nbr` dispatches a single-type hop
/// on. Which one it takes is decided by store configuration, not by the plan, so a fixture
/// that is always in the same state tests one branch and silently skips three.
///
/// The fixture was in exactly that position: measured with a scratch probe, every fuzz run
/// had `has_multi_label_edges() == false`, `has_edge_type_index() == false`, and
/// `out_typed_csr(..) == None` — the overlay is dropped by `delete_node`, which the fixture
/// does, and nothing rebuilt it. So the only path ever exercised was the flat scan, and the
/// per-type CSR path — which is now the PRIMARY one — had no coverage at all.
///
/// The four states, in the order `for_each_nbr` tries them:
///
///   0. fresh CSR overlay          → the per-type CSR span
///   1. stale CSR + edge-type index → the index bucket fallback
///   2. stale CSR, no index         → the flat scan (what the fixture used to be, always)
///   3. a multi-label edge          → the flat scan WITH the secondary-label probe
///
/// State 3 draws its secondary labels from `ETYPES`, so a generated `-[:T2]->` really can
/// match an edge whose PRIMARY type is `T1`. Tagging them with a label no predicate asks
/// for would exercise the branch without testing what it decides.
fn configure_adjacency(store: &mut Store, state: u64) {
    match state % 4 {
        0 => store.rebuild_csr(),
        1 => store.create_edge_type_index(),
        2 => {}
        _ => {
            for eid in (0..store.edge_count() as u32).step_by(3) {
                let extra = ETYPES[(eid as usize + 1) % ETYPES.len()];
                store.set_edge_extra_labels(eid, &[extra]);
            }
            // Fresh overlay too, so the per-type structures are actually available to any
            // path that reads them without checking `has_multi_label_edges` first.
            store.rebuild_csr();

            // HONEST LIMIT OF THIS STATE, measured rather than assumed. It RUNS code the
            // fixture never ran before — the flat scan's secondary-label probe — but
            // raw-vs-optimized cannot JUDGE that code, and two poisons confirm it:
            // removing the secondary probe from `for_each_nbr`, and removing
            // `slice_degree`'s multi-label bail, both leave every seed passing. The reason
            // is structural: a bug in a primitive both plans share changes both answers
            // identically, and a bug in a fast path that both plans qualify for does too.
            // This oracle only sees a fast path disagreeing with ENUMERATION, which needs
            // the optimizer to change which of the two applies.
            //
            // The multi-label class therefore belongs to the TS-vs-native byte-identity
            // fuzzers, which is where the `algo.rs` primary-label bug was in fact found.
            // Kept here anyway because exercising the branch costs nothing and a future
            // fast path could well create the asymmetry this oracle can see.
        }
    }
}

thread_local! {
    /// The repetition cap for unbounded hops, as a thread-local so the generator stays a
    /// pure function of its `Lcg` for a given cap. Default 3 (the historical behaviour);
    /// `with_rep_cap` lowers it for large-graph tests.
    static REP_CAP: std::cell::Cell<u32> = const { std::cell::Cell::new(3) };
}

/// Run `f` with a lower repetition cap — for tests whose graphs are large enough that an
/// unbounded hop's fan-out, not the plan, dominates the runtime.
fn with_rep_cap<T>(cap: u32, f: impl FnOnce() -> T) -> T {
    let prev = REP_CAP.with(|c| c.replace(cap));
    let out = f();
    REP_CAP.with(|c| c.set(prev));
    out
}

/// A predicate reading exactly `slot`, in one of the forms the planner recognizes.
///
/// The variety here is the point, and it targets the bug class this repo has been bitten
/// by most: every index-seeding bug found in the old engine had the shape "the planner
/// recognized ONE SPELLING of a predicate and scanned for another that meant exactly the
/// same thing". The first version of this generator emitted `Gt`/`Ge` on one numeric key
/// in one operand order — so `IndexSeek` (equality, hash) was barely reached at all, and
/// the mirrored spelling `lit < prop` never once.
fn gen_pred(rng: &mut Lcg, slot: usize, selective: bool) -> Expr {
    let kind = rng.below(KIND_COUNT);
    gen_pred_kind(rng, slot, selective, kind)
}

/// The predicate that ANCHORS a pattern — the far-side one orientation seeds from.
///
/// Restricted to the forms a seek can actually serve, and that restriction is
/// load-bearing. Widening `gen_pred` from two forms to nine diluted the seekable ones
/// so far that plans reaching an index fell from 659 per 2,000 to 164. The coverage
/// test caught it, which is exactly why that test exists — the exotic forms still
/// appear in every other position, they just no longer crowd the rewrites under study
/// out of the one position that triggers them.
fn gen_anchor_pred(rng: &mut Lcg, slot: usize, selective: bool) -> Expr {
    let kind = *rng.pick(&SEEKABLE_KINDS);
    gen_pred_kind(rng, slot, selective, kind)
}

/// NOT ADDED: a PROPERTY-against-PROPERTY kind (`age <op> score`).
///
/// The typed prop-vs-prop masks (`typed_num_prop_mask` / `typed_str_prop_mask`, audit item 73) get
/// their coverage from the DIFFERENTIAL fuzzer instead, where a cross-slot arm and a sparse string
/// property catch all three of their mutants. Adding the kind here was tried and reverted, because
/// it reaches a pre-existing problem that is this generator's, not the engine's:
///
/// an extra kind reshuffles the whole RNG stream, and seed 523781 then produces
/// `Project{ Distinct{ Project{ VarLength … } } }` whose outer projection reads
/// `path_length(p)`. For one endpoint the hop has several paths of different lengths, `Distinct`
/// keeps one of them, and WHICH one depends on traversal order — which the optimized plan changes
/// by seeding from a `RangeSeek`. ISO makes that unspecified (`US001`, the sequence of records in
/// an unordered binding table), so the plan has no determined answer and the comparison is asking
/// the wrong question. Verified pre-existing: it fails with the engine change of item 73 reverted.
///
/// Fixing it means teaching the generator not to read a path accessor above a `Distinct`, or
/// teaching `ordered_output` that such a plan is undetermined. Until then the kind stays out
/// rather than leaving this red.
///
/// How many predicate forms [`gen_pred_kind`] knows.
const KIND_COUNT: usize = 11;
/// The forms a seek can serve: range compares (either operand order), string equality,
/// and a two-sided range.
const SEEKABLE_KINDS: [usize; 6] = [1, 2, 3, 4, 8, 10];

fn gen_pred_kind(rng: &mut Lcg, slot: usize, selective: bool, kind: usize) -> Expr {
    // A SELECTIVE bound is what makes orientation eligible (under ~15% of the graph).
    // Ages run 0..20 over 24 nodes, so `> 17` is about two; the loose bounds exist so
    // the "declines, correctly" path is covered too.
    let num_bound = |rng: &mut Lcg| {
        if selective {
            *rng.pick(&[17.0, 18.0, 16.0])
        } else {
            *rng.pick(&[-1.0, 0.0, 5.0])
        }
    };

    match kind {
        0 => Expr::IsLabeled {
            slot,
            labels: vec![(*rng.pick(&LABELS)).to_string()],
        },

        // A numeric comparison, EITHER OPERAND ORDER. `age > 17` and `17 < age` are
        // the same query and must optimize to the same plan; `range_seek_target`
        // flips the operator for the mirrored form, and nothing was testing that.
        1..=3 => {
            // `score` has only 7 distinct values, so a bound on it is never under the
            // ~15% orientation threshold; `age` spreads over 20 and can be. When the
            // caller wants SELECTIVE, it has to be a key capable of selectivity, or
            // the rewrite correctly declines and the plan covers nothing.
            let key = if selective {
                "age".to_string()
            } else {
                (*rng.pick(&NUM_KEYS)).to_string()
            };
            let op = *rng.pick(&[CompareOp::Gt, CompareOp::Ge, CompareOp::Lt, CompareOp::Le]);
            let bound = Expr::Lit(Value::Num(num_bound(rng)));
            let prop = Expr::Prop { slot, key };
            if rng.chance(1, 2) {
                Expr::Compare {
                    op,
                    left: Box::new(prop),
                    right: Box::new(bound),
                }
            } else {
                Expr::Compare {
                    op: flip_op(op),
                    left: Box::new(bound),
                    right: Box::new(prop),
                }
            }
        }

        // EQUALITY on a low-cardinality string — the shape a hash index exists for,
        // and the one that becomes an `IndexSeek`. Both operand orders again.
        4 => {
            // Equality on `tag` matches a third of the graph; equality on `name` (which
            // is unique) matches one node. Both are hash-indexed and both are worth
            // generating — but only the second is selective enough to orient, so the
            // caller's intent decides which.
            let (key, lit) = if selective {
                (
                    "name",
                    Expr::Lit(Value::Str(format!("n{}", rng.below(NODES as usize)).into())),
                )
            } else {
                ("tag", Expr::Lit(Value::Str((*rng.pick(&TAGS)).into())))
            };
            let prop = Expr::Prop {
                slot,
                key: key.into(),
            };
            let op = *rng.pick(&[CompareOp::Eq, CompareOp::Ne]);
            if rng.chance(1, 2) {
                Expr::Compare {
                    op,
                    left: Box::new(prop),
                    right: Box::new(lit),
                }
            } else {
                Expr::Compare {
                    op,
                    left: Box::new(lit),
                    right: Box::new(prop),
                }
            }
        }

        // `prop IN [a, b]`, which the planner treats as a disjunction of equalities
        // and has its own seeding path (`k = $a OR k = $b` vs `k IN [$a, $b]` is on
        // the repo's list of spellings that once differed by 100-300x).
        5 => Expr::In {
            needle: Box::new(Expr::Prop {
                slot,
                key: "tag".into(),
            }),
            haystack: Box::new(Expr::List {
                items: vec![
                    Expr::Lit(Value::Str((*rng.pick(&TAGS)).into())),
                    Expr::Lit(Value::Str((*rng.pick(&TAGS)).into())),
                ],
            }),
        },

        // PRESENCE, which is not a comparison and is three-valued in its own way —
        // `age` is deliberately absent on some nodes.
        6 => Expr::PropertyExists {
            slot,
            key: (*rng.pick(&NUM_KEYS)).to_string(),
        },

        // NEGATION. `Not` is not seedable, so this covers the planner correctly
        // DECLINING to seed something that looks close to a seekable compare.
        //
        // One in three negates a comparison whose left operand is NaN (`ln(-1)`), and that is
        // the case that matters rather than a flourish. `normalize_pred` used to rewrite
        // `NOT (l <op> r)` to `l <negated op> r` for EVERY operator; under IEEE unordered
        // comparison a NaN operand makes `<`, `<=`, `>` and `>=` all FALSE, so
        // `NOT (NaN < k)` is TRUE while `NaN >= k` is FALSE — optimizing changed the answer.
        // This arm already generated the SHAPE; what it never generated was a NaN VALUE, so the
        // two spellings always agreed and the fuzzer stayed green through the whole life of the
        // bug. The fixture's `score` is never NaN, hence the call rather than a property.
        7 => {
            let op = *rng.pick(&[
                CompareOp::Lt,
                CompareOp::Le,
                CompareOp::Gt,
                CompareOp::Ge,
                CompareOp::Eq,
                CompareOp::Ne,
            ]);
            let left: Expr = if rng.below(3) == 0 {
                Expr::Call {
                    name: "ln".into(),
                    args: vec![Expr::Lit(Value::Num(-1.0))],
                }
            } else {
                Expr::Prop {
                    slot,
                    key: "score".into(),
                }
            };

            Expr::Not(Box::new(Expr::Compare {
                op,
                left: Box::new(left),
                right: Box::new(Expr::Lit(Value::Num(f64::from(rng.below(7) as u32)))),
            }))
        }

        // A predicate that can RAISE. `score` is zero on some vertices, so `2 % score` divides
        // by zero, and `age` is absent on others, so an operand can be NULL.
        //
        // Every other kind here only ever COMPARES, so the whole raising class sat outside the
        // generator and the invariant held vacuously over it — which is how a pushdown that
        // turned an answer into an error shipped (audit item 69). The error arm of
        // `assert_rows_preserved` is scoped for exactly this, so a raise that the standard does
        // NOT excuse still fails.
        9 => {
            let key = (*rng.pick(&NUM_KEYS)).to_string();
            let arith = Expr::Arith {
                op: *rng.pick(&[ArithOp::Rem, ArithOp::Div]),
                left: Box::new(Expr::Lit(Value::Num(2.0))),
                right: Box::new(Expr::Prop { slot, key }),
            };
            Expr::Compare {
                op: *rng.pick(&[CompareOp::Ge, CompareOp::Lt, CompareOp::Ne]),
                left: Box::new(arith),
                right: Box::new(Expr::Lit(Value::Num(num_bound(rng)))),
            }
        }

        // `element_id(n) = '<id>'` — the GQL point-lookup-by-id shape, which item 617
        // rewrites into a `Plan::NodeSeed`.
        //
        // THE GENERATOR HAD NO `element_id` AT ALL (its only `Expr::Call` is `ln`), so the
        // fuzzer was structurally BLIND to that rewrite and a green run said nothing about
        // it. This is the "widen the generator first" case CLAUDE.md describes, and the
        // coverage floor below is what keeps it widened.
        //
        // Both operand orders, because the rewrite accepts both and a one-sided generator
        // would leave the mirrored spelling unfuzzed — the exact gap that left `IndexSeek`
        // barely reached (see `gen_anchor_pred`).
        //
        // The literal is usually a HIT, sometimes a MISS (an id past the fixture), and
        // sometimes a NUMBER or a non-id string. The number is the case the rewrite must
        // DECLINE on: an external id is a string, so a cross-type `=` matches nothing, and
        // a rewrite that seeded `"5"` from `= 5` would invent a row the scan never finds.
        // Item 2879: a third of the time, the `IN [ … ]` spelling `id_seek_target` also seeds. Its
        // elements are what the rewrite must get EXACTLY right: DUPLICATES (an id repeated — `IN` is
        // membership, a seed that kept both would emit the node twice), NUMBERS (match no external
        // id), a NULL (only turns a miss into UNKNOWN), MISSES, and an empty list.
        // Item 2880: the `OR`-chain spelling — also what GQL lowers a SHORT `IN` list to. A quarter of
        // the chains carry ONE non-id disjunct (`age = k`): the rewrite must DECLINE those, because
        // seeding from the id arms alone would lose the rows only the other arm keeps.
        10 if rng.below(4) == 0 => {
            let id_eq = |rng: &mut Lcg, prev: &[Value]| -> (Expr, Value) {
                let v = match rng.below(8) {
                    0 => Value::Num(f64::from(rng.below(NODES as usize) as u32)),
                    1 => Value::Null,
                    2 if !prev.is_empty() => prev[rng.below(prev.len())].clone(),
                    _ => Value::Str(rng.below(NODES as usize + 4).to_string().into()),
                };
                let call = Expr::Call {
                    name: "element_id".into(),
                    args: vec![Expr::Slot(slot)],
                };
                let (left, right) = if rng.below(2) == 0 {
                    (call, Expr::Lit(v.clone()))
                } else {
                    (Expr::Lit(v.clone()), call)
                };
                (
                    Expr::Compare {
                        op: CompareOp::Eq,
                        left: Box::new(left),
                        right: Box::new(right),
                    },
                    v,
                )
            };
            let mut seen: Vec<Value> = Vec::new();
            let (mut chain, v) = id_eq(rng, &seen);
            seen.push(v);
            let mixed = rng.below(4) == 0;
            let n = 1 + rng.below(4);
            for i in 0..n {
                let d = if mixed && i == n / 2 {
                    Expr::Compare {
                        op: CompareOp::Eq,
                        left: Box::new(Expr::Prop {
                            slot,
                            key: "age".into(),
                        }),
                        right: Box::new(Expr::Lit(Value::Num(f64::from(rng.below(10) as u32)))),
                    }
                } else {
                    let (d, v) = id_eq(rng, &seen);
                    seen.push(v);
                    d
                };
                chain = Expr::Or(Box::new(chain), Box::new(d));
            }
            chain
        }
        10 if rng.below(3) == 0 => {
            let mut items: Vec<Value> = Vec::new();
            for _ in 0..rng.below(6) {
                let v = match rng.below(8) {
                    0 => Value::Num(f64::from(rng.below(NODES as usize) as u32)),
                    1 => Value::Null,
                    2 if !items.is_empty() => items[rng.below(items.len())].clone(),
                    _ => Value::Str(rng.below(NODES as usize + 4).to_string().into()),
                };
                items.push(v);
            }
            Expr::In {
                needle: Box::new(Expr::Call {
                    name: "element_id".into(),
                    args: vec![Expr::Slot(slot)],
                }),
                haystack: Box::new(Expr::Lit(Value::List(items))),
            }
        }
        10 => {
            let lit = match rng.below(8) {
                0 => Expr::Lit(Value::Num(f64::from(rng.below(NODES as usize) as u32))),
                1 => Expr::Lit(Value::Str(format!("n{}", rng.below(4)).into())),
                _ => Expr::Lit(Value::Str(rng.below(NODES as usize + 4).to_string().into())),
            };
            let call = Expr::Call {
                name: "element_id".into(),
                args: vec![Expr::Slot(slot)],
            };
            let (left, right) = if rng.below(2) == 0 {
                (call, lit)
            } else {
                (lit, call)
            };
            Expr::Compare {
                op: CompareOp::Eq,
                left: Box::new(left),
                right: Box::new(right),
            }
        }

        // TWO BOUNDS ON ONE KEY, which the planner coalesces into a single two-sided
        // range seek. Written in both directions so the coalescing has to normalize.
        _ => {
            let key = if selective {
                "age".to_string()
            } else {
                (*rng.pick(&NUM_KEYS)).to_string()
            };
            let lo = Expr::Compare {
                op: CompareOp::Ge,
                left: Box::new(Expr::Prop {
                    slot,
                    key: key.clone(),
                }),
                right: Box::new(Expr::Lit(Value::Num(num_bound(rng) - 4.0))),
            };
            let hi = Expr::Compare {
                op: CompareOp::Lt,
                left: Box::new(Expr::Prop { slot, key }),
                right: Box::new(Expr::Lit(Value::Num(num_bound(rng) + 4.0))),
            };
            if rng.chance(1, 2) {
                Expr::And(Box::new(lo), Box::new(hi))
            } else {
                Expr::And(Box::new(hi), Box::new(lo))
            }
        }
    }
}

/// `a OP b` means the same as `b flip(OP) a`.
fn flip_op(op: CompareOp) -> CompareOp {
    match op {
        CompareOp::Lt => CompareOp::Gt,
        CompareOp::Le => CompareOp::Ge,
        CompareOp::Gt => CompareOp::Lt,
        CompareOp::Ge => CompareOp::Le,
        other => other,
    }
}

/// Edge property keys, for predicates on a BOUND edge variable.
const EDGE_KEYS: [&str; 3] = ["w", "lo", "hi"];

/// A predicate on a bound EDGE slot.
///
/// Edges are a separate namespace from nodes in every way that matters here: their
/// properties are stored apart, `IsLabeled` on an edge compares the TYPE name rather
/// than a label bucket, and a `bind_edge` hop appends the edge and the node as two
/// slots, so any arithmetic that assumes one slot per hop is wrong by one and keeps
/// being wrong further up the chain.
fn gen_edge_pred(rng: &mut Lcg, slot: usize) -> Expr {
    match rng.below(5) {
        // The INTERVAL-OVERLAP shape: `r.lo <= qhi AND r.hi >= qlo`, which the planner
        // fuses into an `IntervalExpand`. The operators are not interchangeable — `lo`
        // takes the `<=` side and `hi` the `>=` side — so this is also a check that the
        // fusion refuses the other spellings rather than quietly mixing up the axes.
        0 | 1 => {
            let qlo = f64::from(rng.below(8) as u32);
            Expr::And(
                Box::new(Expr::Compare {
                    op: CompareOp::Le,
                    left: Box::new(Expr::Prop {
                        slot,
                        key: "lo".into(),
                    }),
                    right: Box::new(Expr::Lit(Value::Num(qlo + 3.0))),
                }),
                Box::new(Expr::Compare {
                    op: CompareOp::Ge,
                    left: Box::new(Expr::Prop {
                        slot,
                        key: "hi".into(),
                    }),
                    right: Box::new(Expr::Lit(Value::Num(qlo))),
                }),
            )
        }
        // An ordinary range on an edge property — must NOT fuse, and must not be
        // mistaken for a node predicate by anything that pushes filters around.
        2 => Expr::Compare {
            op: *rng.pick(&[CompareOp::Gt, CompareOp::Le]),
            left: Box::new(Expr::Prop {
                slot,
                key: (*rng.pick(&EDGE_KEYS)).to_string(),
            }),
            right: Box::new(Expr::Lit(Value::Num(f64::from(rng.below(6) as u32)))),
        },
        // `IsLabeled` on an EDGE tests its type, not a node label.
        3 => Expr::IsLabeled {
            slot,
            labels: vec![(*rng.pick(&ETYPES)).to_string()],
        },
        // `element_id(r) = '<edge id>'` — the pin item 620 seeds a single source node from.
        //
        // The generator emitted NO `element_id` on an edge slot, so that rewrite was reached
        // by **0 of 2,000** plans and a green `rewrite_fuzz` said nothing whatever about it —
        // the same blindness item 617 found one slot over, which is why its lesson is a rule
        // and not an anecdote.
        //
        // Both operand orders, because the rewrite accepts both. The literal is usually a
        // real `e<k>` (the Builder's edge-id scheme, so the seed HITS and the rewritten plan
        // has rows to compare), sometimes an id past the fixture (a MISS, which still
        // exercises the seed and must answer zero rows), and sometimes a NODE-shaped id, so
        // the "resolves to no edge" path is generated too.
        _ => {
            let lit = match rng.below(6) {
                0 => Expr::Lit(Value::Str(format!("e{}", rng.below(4000) + 4000).into())),
                1 => Expr::Lit(Value::Str(rng.below(NODES as usize).to_string().into())),
                _ => Expr::Lit(Value::Str(
                    format!("e{}", rng.below(NODES as usize * 3)).into(),
                )),
            };
            let call = Expr::Call {
                name: "element_id".into(),
                args: vec![Expr::Slot(slot)],
            };
            let (left, right) = if rng.below(2) == 0 {
                (call, lit)
            } else {
                (lit, call)
            };
            Expr::Compare {
                op: CompareOp::Eq,
                left: Box::new(left),
                right: Box::new(right),
            }
        }
    }
}

/// A generated subplan and the width (slot count) it produces. Width has to be
/// tracked explicitly: `Expand`/`VarLength` append one slot, a `Join` concatenates
/// both sides' slots, and a mid-plan `Project` replaces the namespace entirely.
struct Gen {
    plan: Plan,
    width: usize,
    /// Whether any slot holds an EDGE rather than a node. Sorting needs to know: the
    /// only property that is unique per element here is `name`, and edges do not have
    /// one, so a chain with a bound edge cannot be given a TOTAL sort key.
    bound_edge: bool,
    /// Whether the plan contains an operator that PRODUCES a path (`VarLength`,
    /// `ShortestPath`, `RepeatGroup`) — what makes `path_length(p)` projectable. Without
    /// it the generator emitted no path projection at all, so nothing generative ever
    /// compared lineage. See the terminal projection.
    tracks_path: bool,
}

/// How many hops to chain. Weighted hard toward the short patterns real queries are
/// made of, with the deep ones RARE rather than absent: a six-hop walk over this
/// fixture is a few tens of thousands of rows, which is fine occasionally and far too
/// slow as the common case.
fn gen_hop_count(rng: &mut Lcg) -> usize {
    match rng.below(100) {
        0..=44 => 1,
        45..=74 => 2,
        75..=89 => 3,
        90..=95 => 4,
        96..=98 => 5,
        _ => 6,
    }
}

/// A seed: a labelled or unlabelled scan. Both matter — the seeks' label became
/// optional, so an unlabelled scan now reaches an index too, and the two take
/// different paths through the seeding rules.
fn gen_seed(rng: &mut Lcg) -> Gen {
    let label = if rng.chance(3, 4) {
        Some((*rng.pick(&LABELS)).to_string())
    } else {
        None
    };
    Gen {
        plan: Plan::Scan { label },
        width: 1,
        bound_edge: false,
        tracks_path: false,
    }
}

/// A chain: a seed, then `hops` hops, each an `Expand` or (rarely) a `VarLength`, with
/// intermediate filters between them.
///
/// `deep` chains are steered toward `Dir::Out` and a single edge type. Not for
/// realism — to bound the fan-out, since a six-hop `Both` walk over a degree-3 graph
/// is millions of paths and would make this test a benchmark.
fn gen_chain(rng: &mut Lcg, hops: usize) -> Gen {
    let mut g = gen_seed(rng);
    // A predicate on the START node, DIRECTLY over the `Scan`.
    //
    // The generator never emitted one. `gen_seed` returns a bare `Scan`, and every filter
    // is attached at the LANDING slot or above, so a slot-0 predicate only ever reached the
    // scan by PUSHDOWN — which meant the `Plan::Scan` arm of `apply`, where EVERY seed
    // rewrite lives (`IndexSeek`, `RangeSeek`, the multi-seek union, `seed_from_conjuncts`
    // and item 617's `NodeSeed`), was reached only indirectly. `MATCH (n:L) WHERE <pred on
    // n>` is also the commonest real shape there is, and it was the one shape absent.
    //
    // Measured: item 617's id seed reached **1 plan in 2,000** before this, and 134 after.
    // Seekable kinds, for the same reason `gen_anchor_pred` is restricted — this is the
    // position that triggers those rewrites, and diluting it is how coverage was lost once
    // before (see that function).
    if rng.chance(1, 3) {
        let selective = rng.chance(3, 4);
        g.plan = g.plan.filter(gen_anchor_pred(rng, 0, selective));
    }
    let deep = hops >= 4;
    // How many repetitions an unbounded hop may take. `deep` already suppresses those hops
    // entirely for long chains; this is the same reasoning applied to graph SIZE, which the
    // chain length cannot see. A `VarLength`/`ShortestPath`/`RepeatGroup` hop over 25,000
    // nodes explodes whatever the chain length: measured, a single
    // `ShortestPath <- OptionalExpand <- OptionalExpand <- Scan` plan took 4.4 SECONDS at 25k
    // nodes, and a handful like it were the entire reason a large-size sweep cost 31s where
    // the same shape cost 2.3s at 12k. Capping the reps keeps the operators COVERED at scale
    // instead of excluding them, which is the point of testing at scale at all.
    let reps = REP_CAP.with(|c| c.get());

    for h in 0..hops {
        let etypes: Vec<String> = if deep || rng.chance(3, 4) {
            vec![(*rng.pick(&ETYPES)).to_string()]
        } else {
            Vec::new() // any type
        };
        let dir = if deep {
            Dir::Out
        } else {
            *rng.pick(&[Dir::Out, Dir::In, Dir::Both])
        };

        // A VARIABLE-LENGTH hop now and then. This is not decoration: the pushdown
        // arm for `VarLength` is the one that has always SPLIT its predicate (the
        // `Expand` arm only learned to this week), and `max_slot` claims `usize::MAX`
        // for path expressions specifically to stop them being pushed below one.
        if !deep && rng.chance(1, 8) {
            let min = rng.below(2) as u32;
            g.tracks_path = true;
            g.plan = Plan::VarLength {
                // RAW always materializes; `optimize_indexed` is what may mark it
                // `CountOnly`, so the raw-vs-optimized comparison runs one side through each
                // representation and demands the same rows.
                path_need: crate::ir::PathNeed::Full,
                input: Box::new(g.plan),
                from: g.width - 1,
                dir,
                edge_label: etypes,
                min,
                max: min + 1 + rng.below(2).min(reps as usize) as u32,
                mode: *rng.pick(&[
                    PathMode::Walk,
                    PathMode::Trail,
                    PathMode::Simple,
                    PathMode::Acyclic,
                ]),
                until: None,
                body_filter: None,
                double_loops: false,
            };
        } else if !deep && rng.chance(1, 9) {
            // A SHORTEST-PATH hop: BFS emitting each reachable target once, appending
            // it as one slot. It has its own predicate-pushdown arm in `opt`, built on
            // the same `split_pushable` that the `Expand` arm only learned this week —
            // and it is one of two operators that orientation must refuse, since
            // `peel_hops` accepts nothing but plain hops.
            //
            // `edge_pred` is the interesting part: it reads the EDGE at scalar slot 0
            // of a MINI-SCOPE, not the outer slot 0. Anything that renames slots while
            // walking the plan has to leave it alone, and a generator that never emits
            // one would never notice.
            let edge_pred = rng.chance(1, 2).then(|| {
                Box::new(Expr::Compare {
                    op: CompareOp::Ge,
                    left: Box::new(Expr::Prop {
                        slot: 0,
                        key: "w".into(),
                    }),
                    right: Box::new(Expr::Lit(Value::Num(f64::from(rng.below(4) as u32)))),
                })
            });
            g.tracks_path = true;
            g.plan = Plan::ShortestPath {
                // The RAW plan always materializes; `optimize_indexed` is what may mark it
                // `CountOnly`. That asymmetry is the point: the raw-vs-optimized comparison
                // then runs one side through each representation and demands the same rows.
                path_need: crate::ir::PathNeed::Full,
                input: Box::new(g.plan),
                from: g.width - 1,
                dir,
                edge_label: etypes,
                min: rng.below(2) as u32,
                // Bounded: an unbounded BFS over this fixture reaches everything, which
                // is slow and says little.
                max: Some(1 + rng.below(3).min(reps as usize) as u32),
                selector: *rng.pick(&[
                    crate::ir::ShortestSelector::Any,
                    crate::ir::ShortestSelector::All,
                    crate::ir::ShortestSelector::ShortestK { k: 2, group: false },
                    crate::ir::ShortestSelector::ShortestK { k: 2, group: true },
                ]),
                edge_pred,
            };
            g.width += 1;
            continue;
        } else if !deep && rng.chance(1, 9) {
            // A quantified subpath GROUP: like a var-length hop, but it also binds the
            // repetition's variables as LIST columns.
            //
            // This is the most intricate slot arithmetic in the IR — the endpoint is
            // appended FIRST, then one list column per `group_binds` entry, so the hop
            // grows the row by `1 + group_binds.len()` rather than by one. Every bug
            // this fuzzer has found is a slot index computed one way in one place and
            // another way somewhere else, and this is the operator with the most ways
            // to get that wrong.
            //
            // `per_rep_pred` reads a MINI-SCOPE (source=0, edge=1, target=2), not the
            // outer row, which is the same trap as `ShortestPath`'s `edge_pred`.
            let endpoint_slot = g.width;
            let all_binds = [
                crate::ir::GroupPos::NodeAt(0),
                crate::ir::GroupPos::EdgeAt(0),
                crate::ir::GroupPos::NodeAt(1),
            ];
            let nbinds = 1 + rng.below(3);
            let group_binds: Vec<(crate::ir::GroupPos, usize)> = all_binds
                .iter()
                .take(nbinds)
                .enumerate()
                .map(|(i, pos)| (*pos, endpoint_slot + 1 + i))
                .collect();
            let per_rep_pred = rng.chance(1, 3).then(|| {
                Box::new(Expr::Compare {
                    op: CompareOp::Ge,
                    left: Box::new(Expr::Prop {
                        slot: 2,
                        key: "score".into(),
                    }),
                    right: Box::new(Expr::Lit(Value::Num(f64::from(rng.below(4) as u32)))),
                })
            });
            g.width += 1 + group_binds.len();
            g.tracks_path = true;
            g.plan = Plan::RepeatGroup {
                input: Box::new(g.plan),
                from: endpoint_slot - 1,
                dir,
                edge_label: etypes,
                min: 1,
                max: 1 + rng.below(3).min(reps as usize) as u32,
                mode: *rng.pick(&[PathMode::Walk, PathMode::Trail, PathMode::Simple]),
                endpoint_slot,
                // FULL, deliberately: `opt::mark` is what sets `CountOnly`, so generating the
                // unmarked form is what makes the raw-vs-optimized comparison able to see the
                // marking at all. A generator that emitted `CountOnly` here would compare a
                // marked plan against a marked plan and pass without testing the rewrite.
                path_need: crate::ir::PathNeed::Full,
                group_binds,
                // Single-hop unit only; multi-hop bodies lower elsewhere.
                k: 1,
                per_rep_pred,
            };
            // A group column is a LIST, so it is not a node and the chain must not try
            // to sort on it as if it were unique.
            g.bound_edge = true;
            continue;
        } else if !deep && rng.chance(1, 7) {
            // An OPTIONAL hop, which is the only operator here that puts a NULL NODE
            // into a frontier: a row with no matching neighbour lands the `u32::MAX`
            // sentinel (GQL `OPTIONAL MATCH`) or the source element itself (Gremlin
            // `optional(...)`, `keep_source`). Everything downstream then has to cope
            // with a slot that holds a node-shaped nothing — `IsLabeled` must not
            // match it, a property read off it is null, and a sort has to place it.
            //
            // It also appends TWO slots under `bind_edge`, edge before node, which is
            // the arithmetic that has produced every bug this fuzzer has found.
            let keep_source = rng.chance(1, 2);
            let bind = rng.chance(1, 3);
            // The LANDING predicate reads the appended node slot, which is one further
            // along when an edge is bound — a candidate neighbour failing it makes the
            // source null-fill rather than drop, so it is applied before the "any
            // match?" decision rather than after. Exactly the kind of slot that is easy
            // to compute one way here and another way in the executor.
            let landing_slot = g.width + usize::from(bind);
            let landing_pred = rng
                .chance(1, 3)
                .then(|| Box::new(gen_pred(rng, landing_slot, false)));
            g.plan = Plan::OptionalExpand {
                input: Box::new(g.plan),
                from: g.width - 1,
                dir,
                edge_label: etypes,
                keep_source,
                bind_edge: bind,
                landing_pred,
            };
            g.width += if bind { 2 } else { 1 };
            if bind {
                // A bound edge means a slot that is not a node, so the chain can no
                // longer be given a total sort key.
                g.bound_edge = true;
            }
            continue;
        } else if !deep && rng.chance(1, 5) {
            // A BOUND EDGE, which appends TWO slots (edge then node) instead of one.
            //
            // Worth generating for the arithmetic alone: every bug this fuzzer has
            // found has been a slot index computed one way in one place and another
            // way somewhere else, and a hop that appends two slots is where such an
            // assumption breaks first. It also gates the interval-overlap fusion, and
            // orientation refuses it outright — so these plans exercise the decline.
            g.plan = g.plan.expand_edge(g.width - 1, dir, &etypes);
            g.bound_edge = true;
            let edge_slot = g.width;
            g.width += 2;
            if rng.chance(2, 3) {
                g.plan = g.plan.filter(gen_edge_pred(rng, edge_slot));
            }
            continue;
        } else {
            g.plan = g.plan.expand(g.width - 1, dir, &etypes);
        }
        g.width += 1;

        // An INTERMEDIATE filter on the hop's endpoint — the one that has to travel
        // with its own hop through a reversal, and whose misplacement was the two-hop
        // bug. Deep chains always get one, to keep the frontier from exploding.
        //
        //
        // REJECTED (2026-09-27): also making this predicate SEEKABLE sometimes, to create
        // an interior pivot for the mid-pattern split on purpose. It is not needed and it
        // does not help — the shape already arrives via pushdown, which relocates a
        // seekable conjunct of a mixed `And` onto an interior slot. Measured density of
        // optimized plans containing a split, 58/2000 with the change against 54/2000
        // without, and the poison that matters (crossing the split's right branch) is
        // caught by this fuzzer either way.
        if h + 1 < hops && (deep || rng.chance(1, 2)) {
            g.plan = g.plan.filter(gen_pred(rng, g.width - 1, deep));
        }

        // An intermediate filter reading this hop's endpoint AND an earlier slot, as a
        // DISJUNCTION so nothing can split it apart on the way down.
        //
        // This is the exact trigger for the `max_slot == endpoint` bug, and generating
        // it directly matters: the shape used to arise only by accident, when pushdown
        // happened to relocate a two-slot `Or` from the top of the chain into the
        // middle. Widening the generator diluted that accident until the mutation for
        // that bug — a bug found by this very fuzzer the day before — stopped being
        // caught at all. A shape worth testing is worth generating on purpose.
        if h + 1 < hops && g.width >= 3 && rng.chance(1, 4) {
            let earlier = rng.below(g.width - 2);
            let a = gen_pred(rng, earlier, false);
            let b = gen_pred(rng, g.width - 1, false);
            g.plan = g.plan.filter(Expr::Or(Box::new(a), Box::new(b)));
        }
    }

    // The far-side predicate: what orientation seeds from, when it fires. The last
    // slot is always a NODE — a bound-edge hop appends the edge first and the node
    // second — so a node predicate is right here regardless of how the hop was made.
    //
    // SOMETIMES OMITTED, and this one is load-bearing rather than tidying. With a far-side
    // predicate always present, every generated pattern is rooted at a `Filter`, and the
    // planner's `Expand`-rooted arm — which is what re-seeds
    // `(a:L)-[:T]->(b:M)-[:T]->(c)`, the far node written with no label — had NO fuzz
    // coverage at all. Verified both ways: poisoning that arm's pivot left every seed
    // passing before this change and fails after it.
    if rng.chance(3, 4) {
        let selective = rng.chance(3, 4);
        g.plan = g.plan.filter(gen_anchor_pred(rng, g.width - 1, selective));
    }

    // A MIXED conjunction over the whole chain, which has to be split per conjunct on
    // the way down — each hop keeping the part that reads the slot it appends and
    // pushing the rest below. This is the shape `(a:L)-[:T]->(b:M) WHERE a.k > v`
    // lowers to once the filters merge.
    if g.width >= 2 && rng.chance(1, 3) {
        let pred = gen_cross_pred(rng, g.width);
        g.plan = g.plan.filter(pred);
    }

    g
}

/// A conjunction reading TWO DIFFERENT slots — `a.age > 1 AND b:L`.
///
/// Every other generated predicate reads exactly one slot, and that turned out to be a
/// hole big enough to drive the week's largest bug through: with single-slot
/// predicates, `split_pushable` never actually SPLITS. It puts the whole predicate
/// either below the hop or above it, so the mixed-conjunction path — the one where a
/// slot-1 label check used to pin a slot-0 range predicate above the hop and cost 300x
/// — was generated exactly never. Two mutations of that code went uncaught until this
/// existed.
///
/// It also covers the opposite branch on purpose: orientation must DECLINE a far-side
/// predicate that reads both ends, because the reversed seed cannot evaluate the half
/// that names the other node.
fn gen_cross_pred(rng: &mut Lcg, width: usize) -> Expr {
    debug_assert!(width >= 2);
    let i = rng.below(width);
    let j = {
        let k = rng.below(width);
        if k == i {
            (i + 1) % width
        } else {
            k
        }
    };
    let selective = rng.chance(1, 2);
    let a = gen_pred(rng, i, selective);
    let b = gen_pred(rng, j, false);

    // A DISJUNCTION sometimes, and it reaches somewhere `And` cannot. `split_pushable`
    // flattens conjunctions only, so a mixed `And` is taken apart — the slot-0 half is
    // pushed below the hop and the far half stays above, and by the time orientation
    // runs the predicate reads one end. A mixed `Or` cannot be split, so it arrives at
    // `reverse_chain` still reading BOTH ends, which is the only way to reach that
    // function's both-ends guard. Without disjunctions that guard is dead code, and a
    // mutation deleting it was caught by nothing in the entire test suite.
    if rng.chance(1, 3) {
        Expr::Or(Box::new(a), Box::new(b))
    } else {
        Expr::And(Box::new(a), Box::new(b))
    }
}

/// An expression that the slot rename REFUSES, reading `slot`.
///
/// Every other expression this generator emits is renameable, which made every
/// `swap_slots(...).is_some()` guard in `orient_scan` — over projection items,
/// aggregate keys, filter predicates and sort keys — trivially true. A mutation that
/// deleted one of those checks changed nothing, because the corpus contained nothing
/// it could refuse. The guards exist for the expressions `map_slots` will not rewrite:
/// records, maps, CASE, index reads, the subquery family, and every path expression.
///
/// `Case` is the cheapest of those to build and the only one that evaluates to an
/// ordinary value, so a plan carrying it still runs and the comparison stays
/// meaningful — the point is that orientation must DECLINE rather than rename around
/// it.
fn gen_unrenameable(rng: &mut Lcg, slot: usize) -> Expr {
    Expr::Case {
        branches: vec![(
            Expr::Compare {
                op: CompareOp::Gt,
                left: Box::new(Expr::Prop {
                    slot,
                    key: "score".into(),
                }),
                right: Box::new(Expr::Lit(Value::Num(f64::from(rng.below(5) as u32)))),
            },
            Expr::Prop {
                slot,
                key: "name".into(),
            },
        )],
        otherwise: Some(Box::new(Expr::Lit(Value::Str("other".into())))),
    }
}

/// A total sort key over `width` slots, plus a skip/limit window.
///
/// Totality is the whole point. `OrderPage` sorts STABLY, so under a LIMIT the
/// surviving rows depend on the order rows arrived in — which is precisely what
/// optimizing is allowed to change. A key that is total removes the ambiguity: the only
/// equal keys are identical rows, so the window is the same whatever the arrival order
/// and raw and optimized must agree exactly. `name` is unique per node, so a tuple of
/// every slot's `name` is total; edges have no `name`, which is why a chain carrying a
/// bound edge is not given a page at all.
/// `projected` says what the slots hold. BELOW a projection they are elements, so each
/// key reads `name` off one; ABOVE a projection they are already the names, and reading
/// `name` off a string yields null — which makes every key tie, turns the window into a
/// prefix of an unspecified order, and reports a difference that is the generator's
/// fault rather than the optimizer's. The first version did exactly that and "found" a
/// bug at seed 1461 that was not one.
fn gen_page(
    rng: &mut Lcg,
    width: usize,
    projected: bool,
) -> (Vec<crate::ir::SortKey>, Option<usize>, Option<usize>) {
    let keys = (0..width)
        .map(|i| crate::ir::SortKey {
            expr: if projected {
                Expr::Slot(i)
            } else {
                Expr::Prop {
                    slot: i,
                    key: "name".into(),
                }
            },
            // (totality is preserved: `name` and `Slot` are both unique per node)
            descending: rng.chance(1, 3),
            nulls_first: rng.chance(1, 2),
        })
        .collect();
    // A bare page (no keys) would be a prefix of an unspecified order, so keys are
    // always present. `limit` reaches 0 deliberately — the LIMIT-0 rule is its own
    // documented edge case — and `skip` can run past the end.
    let skip = if rng.chance(1, 3) {
        Some(rng.below(4))
    } else {
        None
    };
    let limit = if rng.chance(3, 4) {
        Some(rng.below(6))
    } else {
        None
    };
    (keys, skip, limit)
}

/// A random plan, sometimes two combined with `UNION` / `EXCEPT` / `INTERSECT`.
///
/// The arms are whole queries, so this is the only place the generator nests one plan
/// inside another, and it is capped at one level — a tree of unions would multiply
/// cost without reaching anything new.
///
/// Arm WIDTHS deliberately differ some of the time. A shorter arm's rows are padded
/// with NULLs to the left arm's width, and the result's columns come from the left, so
/// the padding path is only reached when the right arm is narrower. `EXCEPT` and
/// `INTERSECT` always deduplicate (only `UNION` honours `all`), which makes them a
/// different comparison again.
fn gen_plan(rng: &mut Lcg) -> Plan {
    if !rng.chance(1, 7) {
        return gen_plan_one(rng);
    }

    let left = gen_plan_one(rng);
    let lw = super::width(&left);
    let right = gen_plan_one(rng);
    let rw = super::width(&right);

    // Arm widths are equal MOST of the time and deliberately unequal some of it. A
    // shorter right arm has its rows padded with NULLs to the left arm's width, which
    // is a separate code path — and was a panic until this generator first reached it.
    let common = lw.min(rw);
    let narrow = if common > 1 && rng.chance(1, 3) {
        1 + rng.below(common - 1)
    } else {
        common
    };
    let arm = |p: Plan, tag: &str, k: usize| Plan::Project {
        input: Box::new(p),
        items: (0..k)
            .map(|i| (format!("{tag}{i}"), Expr::Slot(i)))
            .collect(),
    };
    let (left, right) = (arm(left, "l", common), arm(right, "r", narrow));

    Plan::Union {
        left: Box::new(left),
        right: Box::new(right),
        all: rng.chance(1, 2),
        op: *rng.pick(&[
            crate::ir::CombineOp::Union,
            crate::ir::CombineOp::Except,
            crate::ir::CombineOp::Intersect,
        ]),
    }
}

fn gen_plan_one(rng: &mut Lcg) -> Plan {
    // A JOIN of two chains, sometimes. Both sides are kept SHALLOW: the join's output
    // is bounded by matching pairs, but two deep chains multiply before that bound
    // applies. Output slots are all of the left's then all of the right's, so the
    // right side's predicates and the join key have to be renumbered by `left.width`.
    let mut g = if rng.chance(1, 6) {
        let (lh, rh) = (1 + rng.below(2), 1 + rng.below(2));
        let left = gen_chain(rng, lh);
        let right_raw = gen_chain(rng, rh);
        let (lw, rw) = (left.width, right_raw.width);
        let on = vec![(rng.below(lw), rng.below(rw))];
        let mut j = Gen {
            plan: Plan::join(left.plan, right_raw.plan, on),
            width: lw + rw,
            bound_edge: left.bound_edge || right_raw.bound_edge,
            // A join PRESERVES the lineage now (`hash_join` gathers it by the same row
            // indices as the slot columns), so a path projected above one is meaningful. It was
            // not before: `Batch::of` set `lineage: None` and every path accessor above a join
            // read NULL, which is the bug this flag's old comment was quietly standing on.
            // A batch holds ONE lineage, so the LEFT side's is what survives a two-sided join.
            tracks_path: left.tracks_path || right_raw.tracks_path,
        };
        // DIRECTLY above the join, with nothing in between. The pushdown arm matches
        // `Filter` over `Join`, so a filter separated from it by a `Distinct` or a
        // `Project` never reaches it — which is why a mutation removing the arm's
        // left-slots-only guard went uncaught. Half of these read both sides, which
        // is precisely what the guard exists to refuse.
        if rng.chance(2, 3) {
            let pred = if rng.chance(1, 2) {
                gen_cross_pred(rng, j.width)
            } else {
                let slot = rng.below(j.width);
                gen_pred(rng, slot, false)
            };
            j.plan = j.plan.filter(pred);
        }
        j
    } else {
        let hops = gen_hop_count(rng);
        gen_chain(rng, hops)
    };

    // A MID-PLAN projection that keeps a subset of slots as elements, then carries on
    // hopping and filtering above it. This is the namespace boundary with a pattern
    // still underneath — `Slot(0)` above it is the projection's first output column,
    // nothing to do with the pattern, and renaming through it is how `count(*)` once
    // became a read of a column that does not exist.
    if g.width >= 2 && rng.chance(1, 6) {
        let keep: Vec<usize> = (0..g.width).filter(|_| rng.chance(2, 3)).collect();
        let keep = if keep.is_empty() { vec![0] } else { keep };
        g = Gen {
            width: keep.len(),
            bound_edge: g.bound_edge,
            // A projection drops SLOTS, not the lineage beneath them.
            tracks_path: g.tracks_path,
            plan: Plan::Project {
                input: Box::new(g.plan),
                items: keep
                    .iter()
                    .map(|&i| (format!("p{i}"), Expr::Slot(i)))
                    .collect(),
            },
        };
        // Keep going ABOVE the boundary — an expand and/or a filter that reads the
        // projection's columns, not the pattern's slots.
        if rng.chance(1, 2) {
            g.plan = g.plan.expand(
                g.width - 1,
                *rng.pick(&[Dir::Out, Dir::In]),
                &[(*rng.pick(&ETYPES)).to_string()],
            );
            g.width += 1;
        }
        if rng.chance(1, 2) {
            let slot = rng.below(g.width);
            g.plan = g.plan.filter(gen_pred(rng, slot, false));
        }
    }

    // A `Distinct` between the pattern and whatever reads it, sometimes with a further
    // filter above that. This is the only way a residual filter can SURVIVE above the
    // pattern: adjacent filters are merged by the fixpoint before orientation runs, so
    // without something in between, `orient_apply`'s rename-the-filter-above branch is
    // unreachable — verified by instrumenting it, and a mutation of that branch went
    // uncaught until this shape existed.
    if rng.chance(1, 5) {
        // REJECTED (2026-09-27): also generating `Plan::DistinctBy`, Gremlin's
        // `dedup('a','b')`, which the generator has never emitted. Two reasons, both
        // measured:
        //
        //   * With a PARTIAL key it is order-sensitive — it keeps the first row per key, and
        //     the optimizer may legitimately change arrival order — so the result is
        //     genuinely unspecified and raw-vs-optimized reports FALSE failures. It did
        //     immediately (seed 7220 returned group `n4` raw against `n3` optimized).
        //     Confirmed as order-sensitivity and not a pushdown bug: with the key covering
        //     every slot, which makes it content-stable, all seeds pass.
        //   * With a FULL key it is oracle-invisible. `DistinctBy` is a node the optimizer
        //     does not rewrite, so it appears identically on both sides and any bug in it
        //     changes both answers equally — poisoning `distinct_by_keep` to dedup nothing
        //     leaves every seed passing.
        //
        // The shape belongs to a differential (TS-vs-native) oracle, not to this one.
        g.plan = Plan::Distinct {
            input: Box::new(g.plan),
        };
        if rng.chance(1, 2) {
            let slot = rng.below(g.width);
            g.plan = g.plan.filter(gen_pred(rng, slot, false));
        }
    }

    // ORDER BY / LIMIT, which is the top-k fast path and was entirely unfuzzed.
    //
    // THE SORT KEY IS EVERY SLOT, and that is what makes the comparison sound rather
    // than flaky. `OrderPage` sorts STABLY, so with ties the surviving rows under a
    // LIMIT depend on the order the rows arrived in — which is exactly what optimizing
    // is allowed to change. Sorting on a key that is TOTAL removes the ambiguity: the
    // only equal keys are identical rows, so the window is the same whatever the
    // arrival order, and raw and optimized must agree exactly.
    //
    // `name` is unique per node, so a tuple of every slot's `name` is total. Edges have
    // no `name`, so a chain carrying a bound edge is skipped rather than compared under
    // a key that is only nearly total.
    // Placed BELOW the projection, this also happens to cover a real limitation:
    // `orient_scan` has no arm for `OrderPage`, so a pattern under an `ORDER BY`
    // declines to orient — safe (the sort keys reference pattern slots and would need
    // renaming too) but a missed optimization. Kept rare for that reason, with the
    // above-the-projection placement generated separately below, where it does not
    // block the rewrite.
    if !g.bound_edge && rng.chance(1, 8) {
        let (keys, skip, limit) = gen_page(rng, g.width, false);
        g.plan = g.plan.order_page(keys, skip, limit);
    } else if rng.chance(1, 10) {
        // A page whose key is NOT total — one key, over a property with many ties.
        //
        // This is the shape that orientation under an `ORDER BY` can legitimately
        // change: reversing alters the order rows reach a STABLE sort, so tied rows
        // come out in a different order, and with a LIMIT a different subset survives.
        // Neither is a property of the query. So: no limit and no skip, and
        // `ordered_output` sends it to the multiset comparison — which still asserts
        // the thing that must hold, that the ROW SET is unchanged.
        let slot = rng.below(g.width);
        let keys = vec![crate::ir::SortKey {
            // Sometimes an expression the slot rename REFUSES, which is the only way
            // to exercise `orient_scan`'s check that a page's keys are renameable —
            // deleting that check was otherwise a no-op against this corpus. It is
            // safe here precisely because this page has no limit: the key is not
            // total, so `ordered_output` already sends it to the multiset comparison.
            expr: if rng.chance(1, 3) {
                gen_unrenameable(rng, slot)
            } else {
                Expr::Prop {
                    slot,
                    key: "score".into(),
                }
            },
            descending: rng.chance(1, 2),
            nulls_first: false,
        }];
        g.plan = g.plan.order_page(keys, None, None);
    }

    let far = g.width - 1;
    let all_slots: Vec<(String, Expr)> = (0..g.width)
        .map(|i| {
            (
                format!("s{i}"),
                Expr::Prop {
                    slot: i,
                    key: "name".into(),
                },
            )
        })
        .collect();

    // THE PATTERN ITSELF, with no projection over it. Its slots ARE the query's output
    // columns, so reversing them reorders the result — which is how the first version
    // of this rewrite returned `carol, carol` where the answer was `alice, bob`. It is
    // also the shape a generator forgets, because every realistic query has a RETURN;
    // leaving it out meant a faithful mutation of that bug went uncaught.
    if rng.chance(1, 8) {
        return g.plan;
    }

    let count = |name: &str| Agg {
        func: AggFn::Count,
        arg: None,
        distinct: false,
        name: name.into(),
        frac: None,
        null_on_empty: false,
        numeric_only: false,
        empty_no_row: false,
    };

    // Aggregates beyond `count`, each of which has its own fast path in `exec`
    // (`try_scan_num_agg`, `try_frontier_prop_agg`, …). `Sum` and `Avg` are also where
    // float summation ORDER shows up: they are only equal across two plans if the rows
    // are folded in the same sequence or the sum is order-independent, so a rewrite
    // that reorders rows under one is worth knowing about.
    // `Count` is in the pick list because `count(<prop>)` has its own fast path
    // (`try_scan_count_prop`) and NOTHING generated it: `count` was only ever built with
    // `arg: None` here, and the property-argument aggregates were Sum/Min/Max/Avg. A count
    // does not read the values, so unlike its siblings it is well-defined over a key of ANY
    // type — but the generator only has numeric keys to hand, and a count over a numeric key
    // still exercises the presence scan, which is the whole of that path.
    let numeric_agg = |rng: &mut Lcg, slot: usize| Agg {
        func: *rng.pick(&[AggFn::Sum, AggFn::Min, AggFn::Max, AggFn::Avg, AggFn::Count]),
        arg: Some(Expr::Prop {
            slot,
            key: (*rng.pick(&NUM_KEYS)).to_string(),
        }),
        distinct: rng.chance(1, 4),
        name: "a".into(),
        frac: None,
        null_on_empty: false,
        numeric_only: false,
        empty_no_row: false,
    };

    match rng.below(11) {
        // THE CANARY, and deliberately the most common shape: every slot projected in
        // order, by a property unique per node. Any permutation of the pattern's slots
        // shows up here as a row mismatch. A generator weighted toward `count(*)`
        // instead would reproduce E72's blindness.
        0..=3 => {
            let mut items = all_slots;
            // Occasionally project something the rename refuses, so orientation has to
            // decline rather than rewrite around it.
            if rng.chance(1, 6) {
                let slot = rng.below(g.width);
                items.push(("case".into(), gen_unrenameable(rng, slot)));
            }
            // Project the PATH's size when the plan produces one. This rides the canary
            // rather than taking an arm of its own, so the slot-permutation sensitivity
            // above stays in the same rows. Length and Cardinality only: both are plain
            // numbers, so comparing them as a multiset cannot report a false difference
            // the way comparing rendered element maps might.
            if g.tracks_path && rng.chance(1, 3) {
                // Item 42 generated only the SIZE accessors, on the worry that comparing
                // rendered element maps might report a false difference from map ordering. It
                // cannot: `node_result_value` sorts the labels and keys the properties in
                // `prop_keys()` order, which is already sorted, and the outer map is a fixed
                // entry list — so an element map is byte-deterministic for a given element.
                // With that settled, the ELEMENT accessors are generated too, which is what
                // exercises the lineage's stored ids rather than just its lengths.
                let part = *rng.pick(&[
                    crate::ir::PathPart::Length,
                    crate::ir::PathPart::Cardinality,
                    crate::ir::PathPart::Nodes,
                    crate::ir::PathPart::Relationships,
                    crate::ir::PathPart::Elements,
                ]);
                items.push(("plen".into(), Expr::PathAccess { part }));
            }
            Plan::Project {
                input: Box::new(g.plan),
                items,
            }
        }
        // The ends only — still permutation-sensitive, and the shape most real queries
        // have.
        4 => Plan::Project {
            input: Box::new(g.plan),
            items: vec![all_slots[0].clone(), all_slots[far].clone()],
        },
        // A page ABOVE the projection, sorting on the projected columns. Structurally
        // different from the other placement and, unlike it, does not stop the pattern
        // beneath from being oriented — so this is the shape that exercises top-k and
        // orientation at the same time.
        9 if !g.bound_edge => {
            let projected = Plan::Project {
                input: Box::new(g.plan),
                items: all_slots,
            };
            let (keys, skip, limit) = gen_page(rng, g.width, true);
            projected.order_page(keys, skip, limit)
        }
        // A projection with DISTINCT over it: dedup happens on the projected columns,
        // so a permutation that survives the projection can still change the count.
        5 => Plan::Distinct {
            input: Box::new(Plan::Project {
                input: Box::new(g.plan),
                items: all_slots,
            }),
        },
        // `count(*)` directly over the pattern. Permutation-INVARIANT by itself, but it
        // is the shape that exposed the `Aggregate` namespace boundary — the rename
        // must stop there, and a count that reads a column past the boundary faults.
        6 | 7 => Plan::Aggregate {
            input: Box::new(g.plan),
            keys: Vec::new(),
            aggs: vec![count("c")],
        },
        // GROUP BY a pattern slot: an aggregate whose KEY reads the pattern, so the
        // rename has to reach the key and stop above it.
        8 => {
            let key = all_slots[rng.below(g.width)].clone();
            Plan::Aggregate {
                input: Box::new(g.plan),
                keys: vec![key],
                aggs: vec![count("c")],
            }
        }
        // A NUMERIC aggregate, optionally grouped and optionally DISTINCT — every one
        // of which routes to a different fast path than `count(*)`.
        _ => {
            let slot = rng.below(g.width);
            let agg = numeric_agg(rng, slot);
            let keys = if rng.chance(1, 2) {
                vec![all_slots[rng.below(g.width)].clone()]
            } else {
                Vec::new()
            };
            Plan::Aggregate {
                input: Box::new(g.plan),
                keys,
                aggs: vec![agg, count("c")],
            }
        }
    }
}

/// Is this plan's ROW ORDER part of its answer?
///
/// Only when a page sits at the root, seen through operators that preserve order.
/// Everything else is unordered, and [[order-is-unspecified]] applies: comparing
/// sequences there would flag differences the engine is free to have.
///
/// This is only sound because the generator gives every page a TOTAL sort key (see
/// `gen_page`). With ties, a stable sort makes the output depend on the arrival order,
/// which optimizing is allowed to change.
fn ordered_output(plan: &Plan) -> bool {
    match plan {
        // A page is TOTAL when it has a key per slot AND every key reads something
        // unique per node. Both halves are needed, and the count alone is not enough:
        // a one-key page over a one-column input passes a count test while sorting on
        // `score`, which has seven values and ties constantly. That misread a
        // deliberately non-total page as total and reported an "order changed" failure
        // at seed 96445 that was the oracle's fault, not the optimizer's.
        //
        // The unique-valued expressions are exactly the two `gen_page` emits: `name`
        // off an element, or a `Slot` already holding one of those names.
        Plan::OrderPage { input, keys, .. } => {
            let unique = |k: &crate::ir::SortKey| {
                matches!(&k.expr, Expr::Prop { key, .. } if key == "name")
                    || matches!(k.expr, Expr::Slot(_))
            };
            keys.len() >= super::width(input) && keys.iter().all(unique)
        }
        // Both preserve row order; an `Aggregate` does not, and anything else is not
        // worth assuming about.
        Plan::Project { input, .. } | Plan::Distinct { input } => ordered_output(input),
        _ => false,
    }
}

/// Do the page's sort keys ACTUALLY order every row apart, on this store? — item 1151.
///
/// [`ordered_output`] decides from the PLAN, and cannot: it requires a key per slot, each reading
/// something unique per node, which is necessary and not sufficient. The rows arriving at the page
/// can already hold DUPLICATE key tuples — a chain that reaches the same endpoint pair by several
/// paths emits one row per path, and the pair is what the keys read. The rows are then
/// distinguishable in the OUTPUT (seed 1889763 separates them by a `PathAccess { Length }` column)
/// while being tied on every sort key, so a stable sort leaves their relative order up to the
/// arrival order, which optimizing is free to change.
///
/// That is the same class of oracle fault the seed-96445 note in `ordered_output` records, with a
/// different cause: there the key EXPRESSION was not unique, here the key TUPLES are not distinct.
/// A static check cannot see the second one, so this one runs the keys and looks.
///
/// Returns `false` — i.e. fall back to the bag comparison — when the keys cannot be evaluated or
/// when any tuple repeats. Conservative in the right direction: a page whose keys really are total
/// still gets the strictly stronger ordered assertion.
fn sort_keys_are_total(plan: &Plan, store: &Store) -> bool {
    fn page(p: &Plan) -> Option<(&Plan, &[crate::ir::SortKey])> {
        match p {
            Plan::OrderPage { input, keys, .. } => Some((input.as_ref(), keys)),
            Plan::Project { input, .. } | Plan::Distinct { input } => page(input),
            _ => None,
        }
    }
    let Some((input, keys)) = page(plan) else {
        return false;
    };
    let probe = Plan::Project {
        input: Box::new(input.clone()),
        items: keys
            .iter()
            .enumerate()
            .map(|(i, k)| (format!("k{i}"), k.expr.clone()))
            .collect(),
    };
    let Ok(rows) = crate::exec::try_run(&probe, store) else {
        return false;
    };
    let mut seen = std::collections::HashSet::new();
    rows.rows
        .iter()
        .all(|r| seen.insert(r.iter().map(|v| format!("{v:?};")).collect::<String>()))
}

/// Rows in order, for a plan whose order is part of its answer.
fn seq(rows: &Rows) -> Vec<String> {
    rows.rows
        .iter()
        .map(|r| r.iter().map(|v| format!("{v:?};")).collect::<String>())
        .collect()
}

/// Rows as a sorted multiset. Order is unspecified for an unordered query, so the
/// comparison must not depend on it — but MULTIPLICITY must be preserved, which is why
/// this is a sorted bag and not a set (a reversal that double-counts a path is a real
/// bug, and a set would hide it).
fn bag(rows: &Rows) -> Vec<String> {
    let mut out: Vec<String> = rows
        .rows
        .iter()
        .map(|r| r.iter().map(|v| format!("{v:?};")).collect::<String>())
        .collect();
    out.sort();
    out
}

/// Check the invariant for one seed against one store, and report richly on failure —
/// the seed alone has to be enough to reproduce and read.
///
/// Returns true when the seed hit the one divergence the standard permits and we therefore
/// forgive — see the `(Ok, Err)` arm. Callers SUM those and cap the total: the usual coverage
/// floors are lower bounds on a shape being generated, and this is the mirror image, an UPPER
/// bound on how much the fuzzer is letting through. If a guard in `opt.rs` silently stops firing
/// the count climbs and the cap fails, which no lower bound would catch.
#[must_use]
fn check(seed: u64, store: &Store, indexed: bool) -> bool {
    let mut rng = Lcg(seed);
    let plan = gen_plan(&mut rng);

    // `try_run`, not `run`, because a deep generated chain can legitimately trip the
    // intermediate-frontier guard — and the ERROR is part of the invariant rather than
    // a reason to crash the test:
    //
    //   raw ok, opt ok    the bags must match (the invariant proper)
    //   raw ok, opt ERR   FAIL — optimizing broke a query that worked
    //   raw ERR, opt ok   fine, and rather the point: the rewrite made it feasible.
    //                     A deep walk that blows the frontier unoriented can seed
    //                     from the far end and finish.
    //   raw ERR, opt ERR  nothing to compare
    let before = crate::exec::try_run(&plan, store);
    let opt = optimize_indexed(plan.clone(), store as &dyn IndexOracle);
    let after = crate::exec::try_run(&opt, store);

    match (&before, &after) {
        // An ORDERED comparison where the order is specified, a multiset comparison
        // everywhere else. The ordered one is strictly stronger and catches a top-k
        // that returns the right rows in the wrong sequence, which a bag cannot.
        (Ok(b), Ok(a)) if ordered_output(&plan) && sort_keys_are_total(&plan, store) => assert_eq!(
            seq(b),
            seq(a),
            "\noptimizing changed the ORDER (seed {seed}, indexed {indexed})\
             \n  raw:       {plan:?}\
             \n  optimized: {opt:?}\n"
        ),
        (Ok(b), Ok(a)) => assert_eq!(
            bag(b),
            bag(a),
            "\noptimizing changed the answer (seed {seed}, indexed {indexed})\
             \n  raw:       {plan:?}\
             \n  optimized: {opt:?}\n"
        ),
        // Raw answered, optimized raised. Normally this is the arm that catches a broken
        // rewrite, and it stays that way — with ONE exception that the standard requires us to
        // allow. ISO/IEC 39075 makes both of these implementation-dependent (its free
        // `-implementation-dependent.xml`; see `research/iso-39075/`):
        //
        //   US008  "The actual order of expression evaluation."
        //   UA004  "Whether or not that exception condition is actually raised when the
        //           evaluation of an INESSENTIAL part of an expression or search condition
        //           would cause an exception to be raised."
        //
        // A rewrite that relocates a predicate — pushdown, filter-merge, join pushdown, pattern
        // REVERSAL — changes which rows reach it, so a predicate that can fault may fault after
        // optimizing and not before. That is conformant, and `opt.rs` declines it where declining
        // is free while reversal pays nothing for it (audit item 69).
        //
        // The exception is kept as narrow as it can be made:
        //   * the error must be a DATA EXCEPTION — a resource limit, an internal error or
        //     anything else is still a broken rewrite;
        //   * the RAW plan must actually contain a predicate that can raise. Without this a slot
        //     mis-mapping that makes some predicate read the wrong column and fault would be
        //     waved through, which is precisely the class this fuzzer exists for.
        (Ok(_), Err(e)) if is_data_exception(e) && plan_can_raise(&plan) => return true,
        (Ok(_), Err(e)) => panic!(
            "\noptimizing BROKE a working plan (seed {seed}, indexed {indexed}): {e}\
             \n  raw:       {plan:?}\
             \n  optimized: {opt:?}\n"
        ),
        _ => {}
    }
    false
}

/// The cap on forgiven seeds. Measured at 44-50 per 200,000 (about 1 in 4,500) with the three
/// `can_raise` guards in place; the residue is pattern REVERSAL, which is deliberately unguarded
/// because guarding it would decline the rewrite for any pattern containing one raising conjunct.
///
/// 1 in 500 is an order of magnitude of headroom over what was measured, so ordinary generator
/// drift will not trip it while a guard that stops firing will.
fn assert_forgiveness_bounded(forgiven: u64, seeds: u64, who: &str) {
    let cap = (seeds / 500).max(4);
    assert!(
        forgiven <= cap,
        "{who}: {forgiven} of {seeds} seeds were forgiven for raising only after optimizing, over \
         a cap of {cap}. Measured at 44-50 per 200,000 when this cap was set. A jump means a \
         `can_raise` guard in opt.rs stopped firing — the rewrite is still CONFORMANT (US008 / \
         UA004), so nothing else here will fail, which is why this cap exists."
    );
}

/// Is this a GQL DATA EXCEPTION (ISO class 22) rather than a resource limit or an internal fault?
///
/// Matched on the message because that is what `exec` returns. Listed explicitly rather than by a
/// prefix test so that adding a new error kind does not silently widen what the fuzzer forgives.
fn is_data_exception(e: &str) -> bool {
    const FAULTS: [&str; 4] = [
        "division by zero",             // 22012
        "arithmetic requires a number", // 22G03 / 22G12, invalid value type
        "requires a number",            // the scalar-function numeric guards
        "not comparable",               // 22G04
    ];
    FAULTS.iter().any(|f| e.contains(f))
}

/// Does any predicate anywhere in this plan contain an expression that can raise?
///
/// Mirrors `opt::can_raise`'s shape deliberately: if that function is widened and this is not, the
/// exception above narrows rather than widens, which is the safe direction.
fn plan_can_raise(p: &Plan) -> bool {
    fn expr_raises(e: &Expr) -> bool {
        match e {
            Expr::Arith { .. } | Expr::Call { .. } | Expr::Cast { .. } => true,
            Expr::And(a, b) | Expr::Or(a, b) => expr_raises(a) || expr_raises(b),
            Expr::Not(a) => expr_raises(a),
            Expr::Compare { left, right, .. } => expr_raises(left) || expr_raises(right),
            Expr::In { needle, haystack } => expr_raises(needle) || expr_raises(haystack),
            _ => false,
        }
    }
    let mut found = false;
    walk_plan(p, &mut |q| {
        if let Plan::Filter { pred, .. } = q {
            found = found || expr_raises(pred);
        }
    });
    found
}

/// Visit every plan node, parents before children.
fn walk_plan(p: &Plan, f: &mut dyn FnMut(&Plan)) {
    f(p);
    match p {
        Plan::Filter { input, .. }
        | Plan::Project { input, .. }
        | Plan::Aggregate { input, .. }
        | Plan::Expand { input, .. }
        | Plan::OptionalExpand { input, .. }
        | Plan::VarLength { input, .. }
        | Plan::ShortestPath { input, .. }
        | Plan::RepeatGroup { input, .. }
        | Plan::NestedGroup { input, .. }
        | Plan::Distinct { input }
        | Plan::DistinctBy { input, .. }
        | Plan::OrderPage { input, .. } => walk_plan(input, f),
        Plan::Join { left, right, .. } | Plan::Union { left, right, .. } => {
            walk_plan(left, f);
            walk_plan(right, f);
        }
        _ => {}
    }
}

/// How many seeds to sweep. Fixed, so CI is deterministic; raise it with
/// `LENKE_OPT_FUZZ_SEEDS` when changing a rewrite.
///
/// Sized by what iterations actually cost, which is almost nothing: 6k seeds run in
/// 0.56s, 25k in 2.2s, 100k in 8.8s, against a whole-engine suite of 2.75s. 25k is
/// four times the coverage for about two seconds, and noise in a CI job measured in
/// minutes.
///
/// Per-shape DENSITY falls as the generator learns new shapes — plans reaching an index
/// went 33% to 10% over five widenings — but that is arithmetic, not decay: fixed
/// probability mass spread over more shapes, with the total reachable surface strictly
/// growing each time. The answer is simply to run more seeds.
fn seed_count() -> u64 {
    std::env::var("LENKE_OPT_FUZZ_SEEDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(25_000)
}

/// The invariant, over an INDEXED store — where the seeding rules, the pushdown split
/// and orientation all actually fire.
#[test]
fn optimizing_preserves_rows_with_indexes() {
    let mut store = fixture(1);
    index_all(&mut store);

    let mut forgiven = 0u64;
    for seed in 0..seed_count() {
        forgiven += u64::from(check(seed, &store, true));
    }
    assert_forgiveness_bounded(forgiven, seed_count(), "with_indexes");
}

/// The same invariant with NO indexes. Most index-driven rewrites decline here, which
/// makes this the control: it covers the "correctly does nothing" path, and any
/// difference between the two sweeps is itself informative.
#[test]
fn optimizing_preserves_rows_without_indexes() {
    let store = fixture(1);

    let mut forgiven = 0u64;
    for seed in 0..seed_count() {
        forgiven += u64::from(check(seed, &store, false));
    }
    assert_forgiveness_bounded(forgiven, seed_count(), "without_indexes");
}

/// Vary the GRAPH'S SHAPE as well as the plan, over [`SHAPES`].
///
/// This test used to sweep `fixture(0..16)` and call that varying the graph. It was not:
/// measured, every one of those sixteen had 22 live nodes, labels at 22/11/7/3, `age` on 20
/// of them and 3 distinct tags — identical in every structural dimension, differing only in
/// which node each edge happened to point at. Label density, property presence, cardinality,
/// degree and the deletion rate were all fixed functions of the node index.
///
/// Now each shape crosses a named threshold: a universal label, no tombstones, no absent
/// properties, a tag column too high-cardinality to dict-encode, a single edge type, a hub,
/// and a sparse graph where hops empty the frontier. `assert_shapes_differ` below pins that
/// they really do differ, so this cannot silently regress to sixteen copies again.
#[test]
fn optimizing_preserves_rows_across_shapes() {
    // EQUAL TIME per shape, not equal plans. A plan's cost scales with how far a chain can
    // fan out, so the hub-and-high-degree shape is ~20x the baseline per plan: splitting the
    // seed count evenly put this test at 39.7s where the old 24-node sweep was ~2s. Edge
    // count is the proxy, and dividing the budget by it holds each shape to roughly the same
    // wall-clock share. The expensive shapes get fewer plans, which is the honest trade —
    // their value is the shape, not the count.
    let built: Vec<Store> = SHAPES
        .iter()
        .enumerate()
        .map(|(i, shape)| {
            let mut store = fixture_shaped(i as u64, *shape);
            index_all(&mut store);
            configure_adjacency(&mut store, i as u64);
            store
        })
        .collect();
    let inv_total: f64 = SHAPES.iter().map(|s| 1.0 / s.cost).sum();

    let mut forgiven = 0u64;
    let mut seeds = 0u64;
    for (i, store) in built.iter().enumerate() {
        let share = (1.0 / SHAPES[i].cost) / inv_total;
        let plans = ((seed_count() as f64 * share).round() as u64).max(20);
        seeds += plans;
        for seed in 0..plans {
            forgiven += u64::from(check(
                seed.wrapping_mul(31).wrapping_add(i as u64),
                store,
                true,
            ));
        }
    }
    assert_forgiveness_bounded(forgiven, seeds, "across_shapes");
}

/// The shapes must actually DIFFER, and in the dimensions they claim to. Without this the
/// list can decay back into copies of one another — which is exactly what the sixteen
/// `fixture(n)` calls had silently become.
#[test]
fn the_shapes_differ_in_the_dimensions_they_name() {
    use std::collections::BTreeSet;

    let mut live = BTreeSet::new();
    let mut label_fracs = BTreeSet::new();
    let mut age_present = BTreeSet::new();
    let mut tag_kinds = BTreeSet::new();
    let mut degrees = BTreeSet::new();
    let (mut universal, mut no_delete, mut all_present, mut str_tag, mut dict_tag) =
        (0, 0, 0, 0, 0);

    for (i, shape) in SHAPES.iter().enumerate() {
        let store = fixture_shaped(i as u64, *shape);
        let n = store.live_node_count();
        live.insert(n);
        label_fracs.insert(store.nodes_with_label("Half").len() * 100 / n.max(1));
        age_present.insert(
            (0..store.node_count() as u32)
                .filter(|&x| store.is_alive(x) && !store.prop(x, "age").is_null())
                .count()
                * 100
                / n.max(1),
        );
        degrees.insert(store.edge_count() * 10 / n.max(1));

        if store.nodes_with_label("Half").len() == n {
            universal += 1;
        }
        if store.live_node_count() == store.node_count() {
            no_delete += 1;
        }
        if shape.age_absent_every == 0 {
            all_present += 1;
        }
        match store.column("tag") {
            Some(crate::store::Column::Dict { .. }) => {
                dict_tag += 1;
                tag_kinds.insert("dict");
            }
            Some(crate::store::Column::Str { .. }) => {
                str_tag += 1;
                tag_kinds.insert("str");
            }
            other => panic!("shape {} tag column is {other:?}", shape.name),
        }
    }

    // Each of these is a threshold that only one side of exercises.
    assert!(universal >= 1, "no shape gives a label to every live node");
    assert!(no_delete >= 1, "no shape is free of tombstones");
    assert!(all_present >= 1, "no shape has `age` on every node");
    assert!(
        dict_tag >= 1 && str_tag >= 1,
        "`tag` must be dict-encoded in some shapes and not others, got \
         {dict_tag} dict / {str_tag} str — `dict_encode` keeps a column as `Str` unless its \
         distinct values are at most half the rows, and the two arms are different code"
    );
    // And the continuous dimensions must genuinely spread.
    assert!(
        live.len() >= 2,
        "every shape has the same live node count: {live:?}"
    );
    assert!(
        label_fracs.len() >= 2,
        "every shape has the same label density: {label_fracs:?}"
    );
    assert!(
        age_present.len() >= 2,
        "every shape has the same property presence: {age_present:?}"
    );
    assert!(degrees.len() >= 3, "degree barely varies: {degrees:?}");
}

#[test]
fn optimizing_preserves_rows_across_sizes() {
    // (raw nodes, plans at the default seed count). 4,400 -> 4,000 live, just BELOW the
    // 4,096 floor; 5,000 -> 4,546, just above; 9,000 -> 8,182, well above. Straddling it
    // closely is the point: an off-by-one in the floor check shows up between the first two
    // and nowhere else.
    // A fourth size, affordable because of the repetition cap below: an unbounded hop's
    // fan-out, not the plan, is what costs at these sizes.
    let sizes: [(u32, u64); 4] = [(4_400, 110), (5_000, 110), (9_000, 55), (20_000, 25)];
    let scale = (seed_count() as f64 / 25_000.0).max(0.02);

    let mut below = 0;
    let mut above = 0;
    for (nodes, base_plans) in sizes {
        let mut store = fixture_sized(1, nodes);
        index_all(&mut store);
        store.rebuild_csr();

        let live = store.live_node_count();
        if live < super::SEEK_FLOOR_NODES {
            below += 1;
        } else {
            above += 1;
        }

        let plans = ((base_plans as f64 * scale).round() as u64).max(10);
        // CAP the repetitions. At these sizes a `VarLength` / `ShortestPath` / `RepeatGroup`
        // hop explodes regardless of chain length — one
        // `ShortestPath <- OptionalExpand <- OptionalExpand <- Scan` plan measured 4.4
        // SECONDS at 25k nodes, and a handful like it made a 50k sweep cost 31s against 2.3s
        // at 12k. Capping keeps those operators covered at scale rather than excluding them,
        // and buys the fourth size above (measured 89.3s to 53.0s across a 12k/25k/50k hunt).
        with_rep_cap(1, || {
            for seed in 0..plans {
                // The across-SIZES sweep does not cap forgiveness: its point is the seek
                // cutover, its plan mix is reshaped by `with_rep_cap`, and the other three
                // tests already bound the rate on a stable mix.
                let _ = check(
                    seed.wrapping_mul(31).wrapping_add(u64::from(nodes)),
                    &store,
                    true,
                );
            }
        });
    }

    // The straddle, asserted so a future tweak to the sizes or the deletion rate cannot
    // quietly move every fixture to one side of the cutover.
    assert!(
        below >= 1 && above >= 2,
        "the sizes must straddle SEEK_FLOOR_NODES: {below} below, {above} above"
    );
}

/// COVERAGE, not correctness: a generative test that never triggers the rewrite it was
/// built for passes vacuously, and looks exactly like a test that works. This asserts
/// the generated corpus actually reaches the interesting shapes.
#[test]
fn the_generator_actually_reaches_the_rewrites() {
    let mut store = fixture(1);
    index_all(&mut store);

    fn plan_has<F: Fn(&Plan) -> bool + Copy>(p: &Plan, f: F) -> bool {
        if f(p) {
            return true;
        }
        match p {
            Plan::Project { input, .. }
            | Plan::Aggregate { input, .. }
            | Plan::Filter { input, .. }
            | Plan::Expand { input, .. }
            | Plan::VarLength { input, .. }
            | Plan::ShortestPath { input, .. }
            | Plan::OptionalExpand { input, .. }
            | Plan::RepeatGroup { input, .. }
            | Plan::OrderPage { input, .. }
            | Plan::Distinct { input } => plan_has(input, f),
            Plan::Join { left, right, .. } | Plan::Union { left, right, .. } => {
                plan_has(left, f) || plan_has(right, f)
            }
            _ => false,
        }
    }

    fn has<F: Fn(&Plan) -> bool + Copy>(p: &Plan, f: F) -> bool {
        if f(p) {
            return true;
        }
        match p {
            Plan::Project { input, .. }
            | Plan::Aggregate { input, .. }
            | Plan::Filter { input, .. }
            | Plan::Expand { input, .. }
            | Plan::Distinct { input } => has(input, f),
            _ => false,
        }
    }

    let (mut seeks, mut oriented, mut multi_hop, mut nonempty) = (0, 0, 0, 0);
    let (mut joins, mut varlen, mut deep, mut faults) = (0, 0, 0, 0);
    let mut id_seeds = 0;
    let mut edge_endpoint_seeds = 0;
    let (mut bound_edge, mut interval) = (0, 0);
    let (mut paged, mut num_agg, mut unions) = (0, 0, 0);
    let (mut shortest, mut repeat_group, mut optional) = (0, 0, 0);
    let mut path_proj = 0;
    let mut path_elem_proj = 0;
    let mut split = 0;
    let mut expand_rooted = 0;
    let n = 2_000;

    for seed in 0..n {
        let mut rng = Lcg(seed);
        let plan = gen_plan(&mut rng);
        let opt = optimize_indexed(plan.clone(), &store as &dyn IndexOracle);

        if has(&opt, |p| {
            matches!(p, Plan::RangeSeek { .. } | Plan::IndexSeek { .. })
        }) {
            seeks += 1;
        }
        if has(&opt, |p| matches!(p, Plan::NodeSeed { .. })) {
            id_seeds += 1;
        }
        if has(&opt, |p| matches!(p, Plan::EdgeEndpointSeed { .. })) {
            edge_endpoint_seeds += 1;
        }
        // Orientation is observable as the hop DIRECTIONS changing.
        // Every HOP kind, not just `Expand` — a chain whose second hop is a
        // var-length or shortest-path hop is still multi-hop, and counting only
        // `Expand` made adding those look like a coverage loss when it was not.
        // Orientation is still detectable here: it flips the hops it reverses, so the
        // sequence changes either way.
        fn dirs(p: &Plan, out: &mut Vec<Dir>) {
            match p {
                Plan::Expand { dir, .. }
                | Plan::VarLength { dir, .. }
                | Plan::ShortestPath { dir, .. } => out.push(*dir),
                _ => {}
            }
            match p {
                Plan::Project { input, .. }
                | Plan::Aggregate { input, .. }
                | Plan::Filter { input, .. }
                | Plan::Expand { input, .. }
                | Plan::VarLength { input, .. }
                | Plan::ShortestPath { input, .. }
                | Plan::OrderPage { input, .. }
                | Plan::Distinct { input } => dirs(input, out),
                _ => {}
            }
        }
        let (mut a, mut b) = (Vec::new(), Vec::new());
        dirs(&plan, &mut a);
        dirs(&opt, &mut b);
        if a != b {
            oriented += 1;
        }
        // A MID-PATTERN SPLIT, distinguishable from a plain reversal: re-seeding in the
        // middle expands the seed slot TWICE (once leftward, once rightward), so two hops
        // share a `from`. A linear chain never repeats one — each hop extends the frontier
        // the one below it appended.
        //
        // Counted because the split's coverage is INCIDENTAL: nothing in the generator
        // asks for an interior seekable predicate, and the shape arrives only because
        // pushdown relocates a seekable conjunct of a mixed `And` onto a middle slot.
        // That is worth 54/2000 plans today, and it is what catches a crossed branch —
        // but it could be diluted away by an unrelated generator change without anyone
        // noticing, which is precisely how a mutation for an earlier bug stopped being
        // caught once. Hence a floor rather than trust.
        //
        // Note what this canNOT catch: DISABLING the split entirely preserves rows, so a
        // row-comparing fuzzer is blind to it. The unit tests in `opt/tests.rs` are what
        // hold that end.
        fn from_slots(p: &Plan, out: &mut Vec<usize>) {
            if let Plan::Expand { from, .. } = p {
                out.push(*from);
            }
            match p {
                Plan::Project { input, .. }
                | Plan::Aggregate { input, .. }
                | Plan::Filter { input, .. }
                | Plan::Expand { input, .. }
                | Plan::OrderPage { input, .. }
                | Plan::Distinct { input } => from_slots(input, out),
                _ => {}
            }
        }
        // An EXPAND-ROOTED pattern: nothing above the last hop, so the planner reaches it
        // through its `Expand` arm rather than a `Filter`. That arm had no coverage until
        // `gen_chain` started sometimes omitting the far-side predicate — poisoning its
        // pivot left every seed passing before that and fails after, which is the only
        // reason to believe this counter matters.
        fn pattern_root_is_expand(p: &Plan) -> bool {
            match p {
                Plan::Expand { .. } => true,
                Plan::Project { input, .. }
                | Plan::Aggregate { input, .. }
                | Plan::OrderPage { input, .. }
                | Plan::Distinct { input } => pattern_root_is_expand(input),
                _ => false,
            }
        }
        // Counted as the INTERSECTION that actually guards the arm — Expand-rooted AND
        // re-seeded — not merely the shape. 69/2000 plans were already Expand-rooted before
        // `gen_chain` started omitting the far predicate, and the poison still passed,
        // because none of those 69 also had a seedable interior pivot that cleared the
        // selectivity gate. A floor on the shape alone would have been satisfied by plans
        // that exercise nothing.
        if pattern_root_is_expand(&plan)
            && has(&opt, |p| {
                matches!(p, Plan::RangeSeek { .. } | Plan::IndexSeek { .. })
            })
        {
            expand_rooted += 1;
        }

        let mut froms = Vec::new();
        from_slots(&opt, &mut froms);
        let mut seen = froms.clone();
        seen.sort_unstable();
        seen.dedup();
        if seen.len() < froms.len() {
            split += 1;
        }
        if a.len() >= 2 {
            multi_hop += 1;
        }
        if a.len() >= 4 {
            deep += 1;
        }
        if plan_has(&plan, |p| matches!(p, Plan::Join { .. })) {
            joins += 1;
        }
        if plan_has(&plan, |p| matches!(p, Plan::VarLength { .. })) {
            varlen += 1;
        }
        if plan_has(&plan, |p| {
            matches!(
                p,
                Plan::Expand {
                    bind_edge: true,
                    ..
                }
            )
        }) {
            bound_edge += 1;
        }
        if plan_has(&opt, |p| matches!(p, Plan::IntervalExpand { .. })) {
            interval += 1;
        }
        if plan_has(&plan, |p| matches!(p, Plan::OrderPage { .. })) {
            paged += 1;
        }
        if plan_has(&plan, |p| matches!(p, Plan::Union { .. })) {
            unions += 1;
        }
        if plan_has(&plan, |p| matches!(p, Plan::ShortestPath { .. })) {
            shortest += 1;
        }
        if plan_has(&plan, |p| matches!(p, Plan::RepeatGroup { .. })) {
            repeat_group += 1;
        }
        // A projection that reads the PATH's size. Counted because the whole point of
        // generating it is that nothing generative compared lineage before, and a
        // generator change that stopped emitting it would restore that blindness
        // invisibly — every test would stay green over plans that no longer project a
        // path at all.
        if plan_has(&plan, |p| {
            matches!(p, Plan::Project { items, .. }
                if items.iter().any(|(_, e)| matches!(e, Expr::PathAccess { .. })))
        }) {
            path_proj += 1;
        }
        // The ELEMENT accessors specifically, counted apart from the size ones. A size accessor
        // reads a LENGTH and an element accessor reads the stored ids and renders them, so a
        // generator that drifted back to sizes only would lose the half that exercises the
        // lineage's contents while `path_proj` stayed healthy.
        if plan_has(&plan, |p| {
            matches!(p, Plan::Project { items, .. }
            if items.iter().any(|(_, e)| matches!(
                e,
                Expr::PathAccess {
                    part: crate::ir::PathPart::Nodes
                        | crate::ir::PathPart::Relationships
                        | crate::ir::PathPart::Elements
                }
            )))
        }) {
            path_elem_proj += 1;
        }
        if plan_has(&plan, |p| matches!(p, Plan::OptionalExpand { .. })) {
            optional += 1;
        }
        if plan_has(
            &plan,
            |p| matches!(p, Plan::Aggregate { aggs, .. } if aggs.iter().any(|a| a.func != AggFn::Count)),
        ) {
            num_agg += 1;
        }
        match crate::exec::try_run(&plan, &store) {
            Ok(r) if !r.rows.is_empty() => nonempty += 1,
            Ok(_) => {}
            Err(_) => faults += 1,
        }
    }

    println!(
        "seeks {seeks}/{n}  oriented {oriented}/{n}  multi-hop {multi_hop}/{n}  \
         deep {deep}/{n}  joins {joins}/{n}  varlen {varlen}/{n}  \
         bound-edge {bound_edge}/{n}  interval {interval}/{n}  \
         paged {paged}/{n}  num-agg {num_agg}/{n}  unions {unions}/{n}  \
         shortest {shortest}/{n}  repeat-group {repeat_group}/{n}  \
         optional {optional}/{n}  path-proj {path_proj}/{n}  \
         path-elem {path_elem_proj}/{n}  \
         non-empty {nonempty}/{n}  faulted {faults}/{n}"
    );

    // FLOORS on DENSITY, calibrated against what the generator actually produces (the
    // line above prints it) with room to spare — not aspirations.
    //
    // They drift down as shapes are added, and that is fine and expected: probability
    // spent on joins and pages is probability not spent on seeds. What must not drift
    // is ABSOLUTE coverage, so `seed_count` rises to compensate (4,000 by default; the
    // whole sweep still runs in well under a second). Lowering a floor and leaving the
    // sweep the same size would be trading coverage for a green test. They guard one thing: the
    // generator silently drifting to trivia, which is invisible from the outside
    // because a vacuous generative test looks exactly like a working one.
    //
    // They earn their keep. Widening `gen_pred` from two predicate forms to nine
    // dropped plans-reaching-an-index from 659 to 164 in one commit, because the
    // seekable forms were diluted and two new keys had no index at all. Nothing else
    // would have noticed: every correctness test stayed green, on a corpus that had
    // quietly stopped exercising the rewrites it exists to test.
    assert!(seeks > n / 25, "too few plans seed an index: {seeks}/{n}");
    // Item 617's `element_id(n) = '<id>'` → `Plan::NodeSeed` rewrite. The generator could
    // not produce an `element_id` predicate at all before that item, so this counter
    // started at a measured ZERO — the floor is what stops it going back there, and
    // `Plan::NodeSeed` cannot reach an optimized plan any other way (the Gremlin parser is
    // the only other producer, and this corpus is GQL-shaped plans).
    // MEASURED 17/2000 once the start-node predicate existed (1/2000 before it), and the
    // floor is set at half of that, the convention the rows above use. 17 is thin, so it is
    // NOT taken as proof the rewrite is fuzzed — a count is not teeth. What establishes that
    // is mutation: a broken `id_seek_target` (accepting a NUMERIC literal, ignoring the
    // label, ignoring the slot) is caught by `optimizing_preserves_rows_*` at this coverage,
    // verified in item 617. The floor's job is only to stop the reach returning to ~0,
    // which is where it was before the generator was widened.
    assert!(
        id_seeds > n / 250,
        "too few plans seed by element id: {id_seeds}/{n}"
    );
    // Item 620's `EdgeEndpointSeed`. MEASURED at **0/2000** before `gen_edge_pred` learned an
    // `element_id` pin, and **6/2000** after — so this floor is the only thing standing
    // between that rewrite and being unfuzzed again. Set at half the measurement, the
    // convention the rows above use.
    //
    // SIX IS THIN, and deliberately not treated as coverage: the rewrite only fires when the
    // bound-edge hop is the FIRST one (its `from` must be 0 over the `Scan` this replaces),
    // which most generated chains are not. **A count is not teeth** — what establishes these
    // are mutants, and item 620 records four of them caught by the row oracles here.
    assert!(
        edge_endpoint_seeds >= 3,
        "too few plans seed from a pinned edge id: {edge_endpoint_seeds}/{n}"
    );
    // Measured 80/2000 when this was added; the floor is set at half that. Before it, the
    // generator emitted NO path projection of any kind, so the raw-vs-optimized oracle had
    // never once compared lineage — a gap invisible from the outside, since a suite that
    // never projects a path passes exactly like one that does.
    assert!(
        path_proj > n / 50,
        "too few plans project the path's size: {path_proj}/{n}"
    );
    // Measured 56/2000 when the element accessors were added (3 of the 5 parts are element
    // ones), floor at half. Kept apart from `path_proj` because a drift back to size-only
    // accessors would leave that one healthy while losing every comparison that reads the
    // lineage's stored ids.
    assert!(
        path_elem_proj > n / 80,
        "too few plans project the path's ELEMENTS: {path_elem_proj}/{n}"
    );
    assert!(oriented > n / 20, "too few plans orient: {oriented}/{n}");
    // Deliberately `> 0` and not a fraction. This intersection is THIN — exactly 5 of
    // these 2,000 deterministic seeds, against 3 before `gen_chain` began omitting the
    // far-side predicate — so a proportional floor would be a number picked to pass rather
    // than a measurement.
    //
    // REJECTED (2026-09-27): raising that density by making an intermediate predicate
    // SEEKABLE half the time, which is what creates an interior pivot. Measured 8/2000
    // against 5/2000 — three more plans, for a generator change that widens every chain in
    // the suite. The shape is already poison-verified by two unit tests in `opt/tests.rs`
    // (`an_expand_rooted_pattern_re_seeds_at_its_middle` and its three-hop sibling), so what
    // extra fuzz plans would buy is combinations those two do not have, and three of them is
    // not that. The same change was measured and rejected once before against a different
    // metric (58/2000 against 54/2000 for splits generally); it is the same answer. What is worth catching is the coverage going to ZERO, which is a
    // generator change quietly removing the only plans that exercise the planner's
    // `Expand`-rooted arm. The counts are here so the next reader knows how thin it is.
    assert!(
        expand_rooted > 0,
        "NO Expand-rooted pattern re-seeds: {expand_rooted}/{n} — the planner's Expand arm \
         is then completely unexercised by this fuzzer"
    );
    assert!(
        split > n / 200,
        "too few plans re-seed at a MIDDLE slot (two hops sharing a `from`): {split}/{n} — \
         without these the mid-pattern split rewrite has no fuzz coverage at all"
    );
    assert!(
        multi_hop > n / 4,
        "too few multi-hop plans: {multi_hop}/{n}"
    );
    assert!(deep > n / 20, "too few deep (4+ hop) chains: {deep}/{n}");
    assert!(joins > n / 10, "too few joins: {joins}/{n}");
    assert!(varlen > n / 10, "too few var-length hops: {varlen}/{n}");
    assert!(
        bound_edge > n / 20,
        "too few bound-edge hops: {bound_edge}/{n}"
    );
    assert!(
        interval > n / 50,
        "too few interval fusions: {interval}/{n}"
    );
    assert!(
        paged > n / 20,
        "too few ORDER BY / LIMIT plans: {paged}/{n}"
    );
    assert!(
        num_agg > n / 50,
        "too few numeric aggregates: {num_agg}/{n}"
    );
    assert!(
        nonempty > n / 3,
        "too many plans return NO ROWS — a fuzzer over empty results proves nothing: \
         {nonempty}/{n}"
    );
    // Deep chains are ALLOWED to trip the frontier guard — that is why the oracle is
    // three-valued — but if most plans fault the sweep is measuring the guard, not the
    // optimizer.
    assert!(
        faults < n / 10,
        "too many plans fault; the sweep is testing the frontier guard, not the \
         optimizer: {faults}/{n}"
    );
}

/// Print the raw and optimized plan for one seed. Not a check — a debugging aid for
/// reading a failure the sweep reports.
#[test]
#[ignore = "debugging aid: LENKE_OPT_FUZZ_SEED=<n> cargo test -- --ignored dump_seed"]
fn dump_seed() {
    let seed: u64 = std::env::var("LENKE_OPT_FUZZ_SEED")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut store = fixture(1);
    index_all(&mut store);

    let mut rng = Lcg(seed);
    let plan = gen_plan(&mut rng);
    let opt = optimize_indexed(plan.clone(), &store as &dyn IndexOracle);
    println!("seed {seed}\n\nRAW:\n{plan:?}\n\nOPTIMIZED:\n{opt:?}");
}

/// A SECOND ORACLE, and the only one here that can judge a PERFORMANCE decision.
///
/// `optimizing_preserves_rows_*` compares a plan against its optimized self, so it is blind
/// to any choice where both branches are correct — and the seek-vs-scan gate is exactly
/// that. Seeding an index and leaving a `Filter(Scan)` return the same rows, so the rewrite
/// that added the gate (audit item 18) shipped with NO generative coverage at all: making
/// `seek_beats_scan` return `true` unconditionally passes every seed.
///
/// This asserts the DECISION instead of the rows: a selective predicate must reach the
/// index, an unselective one must not.
///
/// WHY IT IS NOT A TAUTOLOGY. The obvious way to write the expectation is to ask
/// `seed_fraction` what the selectivity is — which is the planner's own estimator, so the
/// test would only assert that the planner agrees with itself, and a miscounting
/// `range_count_capped` would satisfy both sides. Instead the true selectivity is MEASURED
/// BY EXECUTION: run the UNOPTIMIZED `Filter(Scan)` and count the rows it returns. That is
/// ground truth by definition, it uses none of `seed_fraction` /
/// `range_count_capped` / `index_bucket_len`, and it does not require reimplementing
/// three-valued comparison here (where a mistake in the reimplementation would look like an
/// engine bug).
///
/// The threshold constant itself is shared, deliberately: `SEEK_MAX_FRACTION` is a policy
/// number, not a computation. What has to be independent is the measurement, and it is.
#[test]
fn a_seek_is_chosen_exactly_when_the_predicate_is_selective() {
    let mut store = fixture_sized(1, 9_000);
    index_all(&mut store);
    let live = store.live_node_count();
    // Below the floor `seek_beats_scan` returns `true` unconditionally and there is no
    // decision to check — which is why the 24-node fixtures cannot host this test.
    assert!(
        live >= super::SEEK_FLOOR_NODES,
        "the fixture must clear SEEK_FLOOR_NODES or the gate is bypassed: {live}"
    );

    // `(key, op, literal)` triples over the INDEXED keys, spanning selectivities from one
    // row in 9,000 to nearly everything, so both sides of the threshold are hit repeatedly.
    let num = |x: f64| Expr::Lit(Value::Num(x));
    let str_lit = |s: &str| Expr::Lit(Value::Str(s.into()));
    let mut cases: Vec<(&str, CompareOp, Expr)> = Vec::new();
    for b in [0.0, 2.0, 5.0, 10.0, 15.0, 19.0] {
        cases.push(("age", CompareOp::Gt, num(b)));
        cases.push(("age", CompareOp::Lt, num(b)));
        cases.push(("age", CompareOp::Ge, num(b)));
    }
    for b in [0.0, 1.0, 3.0, 5.0, 6.0] {
        cases.push(("score", CompareOp::Gt, num(b)));
        cases.push(("score", CompareOp::Le, num(b)));
    }
    for t in TAGS {
        cases.push(("tag", CompareOp::Eq, str_lit(t)));
    }
    cases.push(("name", CompareOp::Eq, str_lit("n17")));
    cases.push(("name", CompareOp::Eq, str_lit("nope")));

    let mut checked = 0;
    let mut near_threshold = 0;
    for (key, op, lit) in cases {
        let pred = Expr::Compare {
            op,
            left: Box::new(Expr::Prop {
                slot: 0,
                key: key.to_string(),
            }),
            right: Box::new(lit),
        };
        let plan = Plan::Scan {
            label: Some("Node".into()),
        }
        .filter(pred)
        .project(vec![(
            "x".into(),
            Expr::Prop {
                slot: 0,
                key: "name".into(),
            },
        )]);

        // GROUND TRUTH: how many rows the predicate actually keeps, by running the plan
        // the optimizer has not touched.
        let kept = crate::exec::try_run(&plan, &store)
            .expect("a plain Filter(Scan) cannot trip a guard")
            .rows
            .len();
        let frac = kept as f64 / live as f64;

        // The cap is a `ceil`, so a fraction sitting on the threshold can round either way.
        // Skip that band rather than encode an off-by-one as the expectation.
        if (frac - super::SEEK_MAX_FRACTION).abs() < 0.02 {
            near_threshold += 1;
            continue;
        }

        let opt = optimize_indexed(plan, &store as &dyn IndexOracle);
        let dbg = format!("{opt:?}");
        let seeks = dbg.contains("RangeSeek") || dbg.contains("IndexSeek");
        let want = frac <= super::SEEK_MAX_FRACTION;
        assert_eq!(
            seeks, want,
            "{key} {op:?} kept {kept}/{live} = {frac:.4}; expected seek={want}, got {seeks}\n  {dbg}"
        );
        checked += 1;
    }

    // Both verdicts must actually occur, or the assertion above is only ever checking one.
    assert!(checked >= 20, "too few decisions checked: {checked}");
    assert!(
        near_threshold <= 4,
        "too many cases landed in the skipped band: {near_threshold}"
    );
}

/// The sparse and dense count frontiers must agree, on the same plan and the same store.
///
/// `Counts` switches representation at `max(n/16, 1024)` active nodes and its own doc claims
/// the switch is byte-identical: "counts are exact integers (< 2^53), so the f64 sums are
/// order-independent and the representation switch is byte-identical". That claim had NO
/// coverage. All three dense entry points — the `Scan` arm's `seed.len() > dense_cut`, the
/// `Expand` arm's `est_next > dense_cut`, and `dense_from` for an unlabelled scan — were
/// verified unreached by generated plans, at 24 nodes and at 20,000.
///
/// And the reason is an interaction worth writing down: a dense frontier needs a LARGE active
/// set, but since the selectivity gate landed a seek is by construction selective, so the
/// only remaining source of a large frontier is a bare `Scan` with no seedable predicate —
/// which optimization almost always turns into a seek. The gate made the dense path nearly
/// unreachable as a side effect.
///
/// So this drives the switch directly rather than hoping a plan lands on it: run each plan
/// with the cut forced to 0 (always dense) and to `usize::MAX` (always sparse), and compare.
#[test]
fn the_sparse_and_dense_count_frontiers_agree() {
    let mut store = fixture_shaped(
        3,
        Shape {
            nodes: 3_000,
            ..SHAPES[0]
        },
    );
    index_all(&mut store);

    let mut compared = 0;
    for seed in 0..600u64 {
        let mut rng = Lcg(seed.wrapping_mul(7919).wrapping_add(3));
        let plan = gen_plan(&mut rng);
        let opt = optimize_indexed(plan, &store as &dyn IndexOracle);

        // Only the count/aggregate fast paths consult a count frontier at all, and they are
        // the shapes where a wrong representation shows up as a wrong number.
        let dense = crate::exec::with_dense_cut(0, || crate::exec::try_run(&opt, &store));
        let sparse = crate::exec::with_dense_cut(usize::MAX, || crate::exec::try_run(&opt, &store));

        match (dense, sparse) {
            (Ok(d), Ok(s)) => {
                assert_eq!(
                    bag(&d),
                    bag(&s),
                    "the dense and sparse count frontiers disagree (seed {seed})\n  {opt:?}"
                );
                compared += 1;
            }
            // A guard that fires is fine, as long as it fires the same way for both.
            (Err(_), Err(_)) => {}
            (d, s) => panic!(
                "one representation failed and the other did not (seed {seed}): \
                 dense={:?} sparse={:?}\n  {opt:?}",
                d.as_ref().err(),
                s.as_ref().err()
            ),
        }
    }
    assert!(compared > 100, "too few plans compared: {compared}");

    // The generated plans reach the `Expand` arm's dense branch and the seek arm's, but NOT
    // the bare-`Scan` arm or `dense_from`: after optimization a chain's base is almost always
    // a seek, so `frontier_counts` reaches its `Scan` arm only when the seed carries no
    // seedable predicate at all. Verified by assertion injection — poisoning the `Scan` dense
    // branch left every test above passing. These two plans are that shape, written out.
    let counted = |label: Option<&str>| {
        Plan::Scan {
            label: label.map(str::to_string),
        }
        .expand(0, Dir::Out, &["T1".to_string()])
        // The frontier LABEL FILTER is what routes this to `try_frontier_count`, which is the
        // only count path that builds a `Counts` at all. Without it the plan takes the
        // degree-sum shortcut, never touches `frontier_counts`, and the first version of this
        // check compared two runs of code that was not under test — which the `Scan`-arm
        // poison exposed by surviving.
        .filter(Expr::IsLabeled {
            slot: 1,
            labels: vec!["Node".into()],
        })
        .aggregate(
            vec![],
            vec![Agg {
                func: AggFn::Count,
                arg: None,
                distinct: false,
                name: "c".into(),
                frac: None,
                null_on_empty: false,
                numeric_only: false,
                empty_no_row: false,
            }],
        )
    };
    for label in [Some("Node"), None] {
        let plan = counted(label);
        let dense = crate::exec::with_dense_cut(0, || crate::exec::try_run(&plan, &store))
            .expect("a plain counted hop runs");
        let sparse =
            crate::exec::with_dense_cut(usize::MAX, || crate::exec::try_run(&plan, &store))
                .expect("a plain counted hop runs");
        assert_eq!(
            bag(&dense),
            bag(&sparse),
            "dense and sparse disagree on a bare-Scan counted hop (label {label:?})"
        );
        // And the answer must be non-trivial, or this is comparing two zeroes.
        assert!(
            !bag(&dense).is_empty() && bag(&dense)[0] != "Num(0.0);",
            "the counted hop returned nothing: {:?}",
            bag(&dense)
        );
    }
}

/// The three `IsLabeled` implementations must agree, on the same plan and store.
///
/// A node-column `hasLabel` is served by a tautology short-circuit (a label every live node
/// carries), a membership bitset, or a per-row bucket probe — and which one runs is a COST
/// decision, made from `rows * 190` against `node_count / 4 + bucket * 3`. Both the bitset
/// and the probe are reached by the fuzz suite (verified by assertion injection: 6 tests hit
/// the bitset, 2 the probe), but nothing ever forced them to be COMPARED. The suite ran
/// whichever the estimate picked, so a divergence between them would surface only on the
/// graphs and frontier sizes that happen to select the broken one.
///
/// The crossover also MOVES with graph size — the allocation term is `node_count / 4` — so a
/// size that looks safe is not evidence about another. Forcing each path removes the
/// question.
///
/// `exec/tests.rs` already compares both against `store.is_labeled` per row on a 2,000-node
/// fixture at two frontier sizes. This is the generative counterpart: many plan shapes,
/// including the frontier sentinels and multi-label nodes the hand-written cases do not have.
#[test]
fn the_three_is_labeled_implementations_agree() {
    use crate::exec::evaluator::LabelMode;

    let mut store = fixture_shaped(
        5,
        Shape {
            nodes: 6_000,
            ..SHAPES[0]
        },
    );
    index_all(&mut store);

    let mut compared = 0;
    for seed in 0..400u64 {
        let mut rng = Lcg(seed.wrapping_mul(104_729).wrapping_add(5));
        let plan = gen_plan(&mut rng);
        let opt = optimize_indexed(plan, &store as &dyn IndexOracle);

        let run = |mode: LabelMode| {
            crate::exec::evaluator::with_label_mode(mode, || crate::exec::try_run(&opt, &store))
        };
        let auto = run(LabelMode::Auto);
        let bitset = run(LabelMode::Bitset);
        let probe = run(LabelMode::Probe);

        match (auto, bitset, probe) {
            (Ok(a), Ok(b), Ok(p)) => {
                let (a, b, p) = (bag(&a), bag(&b), bag(&p));
                assert_eq!(
                    a, b,
                    "auto and forced-bitset disagree (seed {seed})\n  {opt:?}"
                );
                assert_eq!(b, p, "bitset and probe disagree (seed {seed})\n  {opt:?}");
                compared += 1;
            }
            // A guard firing is fine, as long as it fires for all three.
            (Err(_), Err(_), Err(_)) => {}
            (a, b, p) => panic!(
                "the implementations disagree about FAILING (seed {seed}): \
                 auto={:?} bitset={:?} probe={:?}\n  {opt:?}",
                a.is_ok(),
                b.is_ok(),
                p.is_ok()
            ),
        }
    }
    assert!(compared > 80, "too few plans compared: {compared}");
}

/// The streamed and materialized top projections must agree.
///
/// `pull_top_output_streamed` projects in 8,192-row blocks and concatenates, instead of
/// materializing the whole result — a win only once the fan-out is huge, so its gate is an
/// estimate of a MILLION rows. Generated plans never clear that: verified by assertion
/// injection at 20,000 nodes, where the path is never entered.
///
/// So the streamed projection, the block loop and `concat_batches` had no coverage at all,
/// and they must produce exactly what the materialized path produces. Forcing the threshold
/// both ways is the only way to check that without million-row fixtures.
///
/// The fixture is large ENOUGH to matter: at 20,000 nodes a scan seeds ~18,000 ids, so the
/// block loop runs three times and `concat_batches` really concatenates. A small fixture
/// would take the streamed path in one block and never test the concatenation.
#[test]
fn the_streamed_and_materialized_projections_agree() {
    let mut store = fixture_shaped(
        7,
        Shape {
            nodes: 20_000,
            ..SHAPES[0]
        },
    );
    index_all(&mut store);

    let mut compared = 0;
    let mut multi_block = 0;
    with_rep_cap(1, || {
        for seed in 0..250u64 {
            let mut rng = Lcg(seed.wrapping_mul(31_337).wrapping_add(7));
            let plan = gen_plan(&mut rng);
            let opt = optimize_indexed(plan, &store as &dyn IndexOracle);

            // 0.0 forces streaming for every projection; f64::INFINITY forbids it.
            let streamed =
                crate::exec::with_stream_threshold(0.0, || crate::exec::try_run(&opt, &store));
            let materialized = crate::exec::with_stream_threshold(f64::INFINITY, || {
                crate::exec::try_run(&opt, &store)
            });

            match (streamed, materialized) {
                (Ok(s), Ok(m)) => {
                    let (sb, mb) = (bag(&s), bag(&m));
                    if sb.len() > 8_192 {
                        multi_block += 1;
                    }
                    assert_eq!(
                        sb, mb,
                        "the streamed and materialized projections disagree (seed {seed})\n  {opt:?}"
                    );
                    compared += 1;
                }
                // A guard firing is fine, as long as it fires both ways.
                (Err(_), Err(_)) => {}
                (s, m) => panic!(
                    "one projection failed and the other did not (seed {seed}): \
                     streamed={:?} materialized={:?}\n  {opt:?}",
                    s.as_ref().err(),
                    m.as_ref().err()
                ),
            }
        }
    });
    assert!(compared > 40, "too few plans compared: {compared}");
    // And the BLOCK loop must actually loop, or `concat_batches` is never exercised.
    assert!(
        multi_block >= 1,
        "no result exceeded one 8,192-row block, so the concatenation is untested"
    );
}

/// THE STREAMED FOLD MUST ANSWER WHAT THE MATERIALIZED AGGREGATE ANSWERS (item 2639).
///
/// `try_streamed_fold` folds a keyless or GROUPED `count`/`sum`/`avg` one block of source ids at a
/// time so a multi-hop aggregate's peak does not grow with the path count. It claims to be
/// BYTE-identical — same rows, same order, the same `SumAcc` left fold — so this compares the
/// rendered values (`{:?}` of an `f64` is its shortest round-trip form, so one differing bit
/// differs), not within a float tolerance.
///
/// Forced to a block of 7 sources so every generated plan over the 600-node fixture runs ~85
/// blocks, against the arm disabled (`usize::MAX`). And it counts the queries the arm actually
/// SERVED: without that, a gate that declines everything would make both sides the
/// materialized path and the test would pass comparing a path with itself.
#[test]
fn the_streamed_fold_and_the_materialized_aggregate_agree() {
    let mut store = fixture_shaped(
        11,
        Shape {
            nodes: 600,
            ..SHAPES[0]
        },
    );
    index_all(&mut store);

    let (mut compared, mut errs) = (0, 0);
    let served_before = crate::exec::FOLD_SERVED.with(|c| c.get());
    with_rep_cap(1, || {
        for seed in 0..3000u64 {
            let mut rng = Lcg(seed.wrapping_mul(7_919).wrapping_add(3));
            let plan = gen_plan(&mut rng);
            if !matches!(&plan, Plan::Aggregate { .. }) {
                continue;
            }
            let opt = optimize_indexed(plan, &store as &dyn IndexOracle);
            let streamed = crate::exec::with_fold_block(7, || crate::exec::try_run(&opt, &store));
            let materialized =
                crate::exec::with_fold_block(usize::MAX, || crate::exec::try_run(&opt, &store));
            match (streamed, materialized) {
                (Ok(s), Ok(m)) => {
                    assert_eq!(
                        bag(&s),
                        bag(&m),
                        "the streamed fold and the materialized aggregate disagree (seed {seed})\n  {opt:?}"
                    );
                    compared += 1;
                }
                // The arm declines on ANY error so the materialized path raises it: the two
                // messages must be the SAME message, not merely both errors.
                (Err(s), Err(m)) => {
                    assert_eq!(s, m, "different errors (seed {seed})\n  {opt:?}");
                    errs += 1;
                }
                (s, m) => panic!(
                    "one side failed and the other did not (seed {seed}): \
                     streamed={:?} materialized={:?}\n  {opt:?}",
                    s.as_ref().err(),
                    m.as_ref().err()
                ),
            }
        }
    });
    let served = crate::exec::FOLD_SERVED.with(|c| c.get()) - served_before;
    eprintln!("streamed fold: compared {compared}, errors {errs}, SERVED {served}");
    assert!(compared > 100, "too few aggregates compared: {compared}");
    assert!(
        served > 50,
        "the streamed fold served only {served} plans, so the comparison is mostly materialized \
         against itself"
    );
}
