# Measurement and test technique

Findings about how a number or a test misleads **in this codebase**. Each note is one lesson, and
each exists because a wrong conclusion was drawn and acted on first.

These were kept in a private note store until 2026-11-29 and were unreachable there: the store's
index has a hard line cap, so 40 of its 188 notes had no index entry at all and were never recalled.
Facts about the code belong here instead — versioned, reviewable, and greppable without an index.

Read the relevant note **before** building an instrument or trusting a ratio. Related: `CLOSED.md`
for refuted levers and settled semantics, and the root `CLAUDE.md` for the benchmark rules that
apply repo-wide.

| Note                                                                          | What it says                                                                                                                                        |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [bench sampling traps](bench-sampling-traps.md)                               | Three ways this bench lied in one tick: a faster row stops warming its neighbour (looks like 2x regression), 3 non-overlapping samples on a…        |
| [bench screen needs the ab](bench-screen-needs-the-ab.md)                     | The whole-bench screen flagged non-overlapping 7.5% and 20% moves on rows the diff cannot reach; the in-process A/B refuted both, one inverting to… |
| [count shortcuts must seek](count-shortcuts-must-seek.md)                     | A count shortcut that WALKS a bucket must also be able to SEEK, or a filtered count ignores the index the general path uses. Fixed for nodes (149)… |
| [deferred work escapes the bench](deferred-work-escapes-the-bench.md)         | A cost queued in a microtask/timer lands outside the bench's timing window - measure the drain separately or the screen calls the change free both… |
| [distinct spelling family](distinct-spelling-family.md)                       | Five spellings of 'the distinct values of one property' were 9.1x apart; CLOSED by items 187+188 (now within 6%); `bun run spelling` fully clean…   |
| [drive the vertex side](drive-the-vertex-side.md)                             | Iterate VERTICES not edges for a hop walk (items 164/167); and the type-first adjacency index is REFUTED — it regresses get-by-id 1.4-4.8x          |
| [empty predicate bench trap](empty-predicate-bench-trap.md)                   | Why a cross-engine ratio can be ~10x too big - an always-false predicate measures empty-answer discovery, not traversal                             |
| [engine size audit](engine-size-audit.md)                                     | what was actually deletable on the ir-single-path branch and what only looks deletable — every column arm pays, there is no copy-paste bloat, and…  |
| [filter count row is not a screen](filter-count-row-is-not-a-screen.md)       | scale/sweep's filter_us moves ~8-10% for ANY native edit — proven by a null control that only lengthened an error string. The filtered-count…       |
| [floor met by wrong queries](floor-met-by-wrong-queries.md)                   | A coverage floor met by the WRONG queries reads exactly like a floor met: hopFilter's detector counted group queries as one-hop filtered counts,…   |
| [harness must resemble caller](harness-must-resemble-caller.md)               | two measured ways a real cost looks small: profiler self-time understates an ALLOCATION-heavy frame (16% -> 1.59x), and an isolated micro…          |
| [in param list seeds](in-param-list-seeds.md)                                 | IN-list perf: TS seeding FIXED (item 184, 60x); native's wide-IN broadcast FIXED (item 185, 324x). Native still never index-SEEDS from IN at all —… |
| [in process ab of two builds](in-process-ab-of-two-builds.md)                 | When a whole-bench row's band is wider than the effect, import BOTH built bundles into one process and alternate them on one graph — the only…      |
| [inline endpoint declines shortcut](inline-endpoint-declines-shortcut.md)     | DONE (item 125): the inline FAR-endpoint constraint is carried into the tally (4.1-5.8x); a START-side one deliberately still declines because it…  |
| [ir branch perf status](ir-branch-perf-status.md)                             | the IR branch measured head-to-head against main — Gremlin 10-290x faster, the GQL count-shortcut ladder re-derived (worst case 2028x -> 11.8x),…   |
| [ladder must use real call site](ladder-must-use-real-call-site.md)           | A ladder that calls a function DIRECTLY prices it in a context the engine never provides; item 241 attributed 64% of a gap to satisfies, made it…   |
| [multistep patch loses earlier edits](multistep-patch-loses-earlier-edits.md) | A python patch script that asserts midway and writes only at the end DISCARDS its successful earlier steps — it shipped the same half-applied bug…  |
| [mutants find fixture blindness](mutants-find-fixture-blindness.md)           | Every mutation survivor so far has been the same bug in the TEST: it reaches the code path but not the DISTINCTION. Three concrete generators to…   |
| [native simple close predicate bug](native-simple-close-predicate-bug.md)     | The SIMPLE closing hop was wrong in THREE places (items 242-244, all FIXED): varlen skipped the per-hop predicate, nested.rs dropped every close,…  |
| [order by subquery alias collision](order-by-subquery-alias-collision.md)     | FIXED (item 213) — an ORDER BY alias naming a subquery item sorted by nothing; and freePredicateVars does NOT descend into a subquery               |
| [orient ignores unindexed predicates](orient-ignores-unindexed-predicates.md) | estimateSeed only sees index seeks and label buckets, so orient reversed away from its own seed pre-filter - 20x, and the inline spelling is still… |
| [passing suite is not equivalence](passing-suite-is-not-equivalence.md)       | Relaxing a guard and passing all 1098 tests proved NOTHING — the relaxed guard returned a wrong answer. This retracts the technique item 184 used…  |
| [product of counts shortcut](product-of-counts-shortcut.md)                   | count(*) over INDEPENDENT patterns = product of their counts. DONE BOTH ENGINES (TS item 135 3100x, native item 136 1900x). No cross-pattern…       |
| [raw key the group index](raw-key-the-group-index.md)                         | A tally keyed groups by valueKey STRING: 200k strings to find 90 slots, 40ns of a 50ns/vertex walk. A raw-keyed Map is exactly valueKey's…          |
| [subpath group edge predicates](subpath-group-edge-predicates.md)             | Per-hop edge predicates on a subpath group: native refused them (items 248, now shipped) and TS silently DROPPED them inside a nested sub-unit…     |
| [subquery conjunct placement](subquery-conjunct-placement.md)                 | A conjunct carrying EXISTS/COUNT{}/VALUE{} must not be folded into a node predicate - the AND does not short-circuit, so it ran once per vertex…    |
| [test coverage expectations](test-coverage-expectations.md)                   | user expects the native cargo test count to climb visibly with each feature; add many focused unit tests, not one omnibus test                      |
| [ts edge insert is adjacency](ts-edge-insert-is-adjacency.md)                 | The real per-stage cost of a TS edge insert, by ablation — adjacency is 34% (not the recorded 71%) and per-write reactive bookkeeping is 17.6%      |
| [uncorrelated pattern rescan](uncorrelated-pattern-rescan.md)                 | DONE (item 122): the TS multi-pattern MATCH rescan is fixed (2.6-6.2x); residual = native rejects an INLINE pattern predicate reading another…      |
| [varlen walk residual is string hash](varlen-walk-residual-is-string-hash.md) | REFUTED (item 245): the TS var-length walk's per-frame {edge,node} allocation is not the cost (A/B 1.025x, control moved further). The residual…    |
| [vectorize the expression layer](vectorize-the-expression-layer.md)           | eval_vec covered 13 of 32 CExpr variants; the missing arms were 2.7-8.0x each, and enumerating them is the repeatable method                        |
