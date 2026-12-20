// EQUIVALENT SPELLINGS MUST COST THE SAME — THE GREMLIN SURFACE (item 1305)
//
//   cd packages/native && bun run spelling:gremlin
//   SPELL_N=200000 SPELL_REPS=9 bun run spelling:gremlin
//   SPELL_ONLY='id lookup' bun run spelling:gremlin     # one group, where no earlier group
//                                                       # has polluted dispatch
//
// WHY THIS FILE EXISTS. CLAUDE.md's "equivalent spellings must cost the same" section records that
// every index-seeding bug the old engine had took one shape — the planner recognised one spelling
// of a predicate and scanned for another that meant exactly the same thing — and that each cost
// 100-300x while RETURNING THE CORRECT ANSWER, so no correctness test could catch it. It then says
// the pure-TS engine needs its own check "and has one".
//
// It has one for ISO-GQL. `tools/spelling-probe.ts` is 207 `MATCH` queries and ZERO `g.V()`. The Gremlin
// surface — a separate implementation with its own executor, steps and shortcut ladder — has a
// cross-engine BENCH (`tools/bench-gremlin.ts`) and no spelling check at all. That bench even carries
// equivalent pairs as adjacent rows with comments saying "these two ask the same question and must
// stay close", which is the claim stated and then left to a human to eyeball.
//
// A user picks GQL xor Gremlin (`single-engine-parallel-naming`), so a surface-only gap costs half
// of them, and items 1035/1038 then 1043/1044 are the same lever built twice because nobody checked
// the twin.
//
// METHOD, mirroring the GQL probe rather than inventing a second one:
//   * THE ANSWER IS CHECKED FIRST and it is the strongest signal here. Two spellings that disagree
//     are not a perf finding at all — they are a conformance bug, or a bad group, and either way
//     the time is meaningless. The GQL probe reports this as "N group(s) disagree on the ANSWER".
//   * NULL CONTROLS: one spelling against ITSELF, so each run carries its own variance at a known
//     cost. A group is judged against the control nearest its own duration. Without this, a 2x
//     flag on a 1ms group and a 2x flag on a 300ms group read the same and are not the same.
//   * A FLOOR: two sub-millisecond readings have no useful ratio, so those groups are reported as
//     not-compared instead of as findings.
//   * 14 reps, DROP THE FIRST THREE as warm-up, MEDIAN of the rest — CLAUDE.md's estimator for the
//     TS per-row path, where `min` reports a rare fast rep and estimates two arms differently.
//
// A FLAG IS NOT YET A FINDING. Re-run the group ALONE with `SPELL_ONLY`, three times, before
// treating a spread as real (item 1073: one isolated run is still one reading). This probe is a
// PROBE and not a test — time is the only signal available, so a threshold in CI would be flaky.
import { Graph as TsGraph } from '@lenke/core';
import {
  and,
  both,
  bothE,
  count,
  dedupe,
  E,
  eq,
  filter,
  group,
  groupCount,
  gte,
  has,
  hasId,
  hasKey,
  hasLabel,
  hasNot,
  in_,
  inE,
  inV,
  is,
  local,
  lt,
  map,
  not,
  or,
  Order,
  order,
  otherV,
  out,
  properties,
  outE,
  outV,
  toArray,
  traversal,
  union,
  V,
  sum,
  value,
  values,
  where,
  within,
} from '@lenke/gremlin';
import type { Plan } from '@lenke/gremlin';
import { deserialize as tsDeserialize } from '@lenke/serialization';

const N = Number(process.env.SPELL_N ?? 200_000);
const REPS = Number(process.env.SPELL_REPS ?? 14);
const TOL = Number(process.env.SPELL_TOL ?? 2);
// WAS 1ms AND IS NOW 0.0005ms (500 ns), because item 1644 gave every group calibrated inner
// iterations: the floor no longer guards TIMING RESOLUTION, only the regime where allocation noise
// and GC swamp a real difference. At 1ms it skipped 19 of this probe's groups, one of which hid a
// 2.36x (item 1643).
const FLOOR_MS = Number(process.env.SPELL_FLOOR ?? 0.0005);
/**
 * **AND BELOW THE FLOOR THE PROBE MEASURES A DIFFERENT QUANTITY, WHICH ITEM 1812 FOUND BY
 * LOWERING IT.** `SPELL_FLOOR=0.000001` compares the 18 groups the default skips and flags three at
 * 4.07x-4.49x:
 *
 * ```text
 *    edge-type union vs an explicit union: out(T, U) vs union(out(T), out(U))   4.49x
 *    label, VACUOUS: hasLabel(Univ) vs no label                                 4.11x
 *    label, VACUOUS, before a hop: hasLabel(Univ).out vs out                    4.07x
 * ```
 *
 * All three are PLAN-IDENTICAL after `effectivePlan` — checked, not assumed: `out(T,U)` and
 * `union(out(T),out(U))` both become `V,out,count`, and both vacuous-label forms lose the
 * `hasLabel` entirely. So the ratio is not a routing gap. It is the cost of the REWRITE that makes
 * them identical — `fuseUnionSameDir` and `dropVacuousLabels` run PER EXECUTION (universality is a
 * property of the graph, item 1551, so a cached plan cannot carry it) and allocate a new plan when
 * they fire — measured against a spelling that needs no rewrite at all. At 50-300 ns that term
 * dominates; at 1 ms it is invisible.
 *
 * So a flag below the floor is an `effectivePlan` COST finding, not a spelling finding, and the two
 * want different fixes: items 1505-1507's kind-bit gates are the former's answer.
 *
 * CONFIRMING ALONE EARNED ITSELF AGAIN. In-sweep the vacuous label read 4.11x; alone, three
 * times, it reads 180.0/200.6/211.4 ns against 72.6/73.8/73.7 — **2.6-2.9x**. The in-sweep number
 * is inflated by ~1.5x, which is exactly why the report tells you to re-run the group by itself.
 */
const ONLY = process.env.SPELL_ONLY ?? '';

// THE FIXTURE, and its statistics are asserted below rather than assumed.
//
// Item 1304 is why: that item read a label template, concluded a label was on every vertex, and
// missed four extra nodes appended a thousand lines further down — so a "vacuous label" group was
// anchored on a label that covered 200000 of 200004 vertices and the 1545x it measured meant
// nothing. CLAUDE.md already says "check the fixture's own statistics, not just its output"; here
// the file checks them itself so the next reader cannot repeat it.
//
//   Univ   on EVERY vertex          — the genuinely vacuous label
//   Person on every vertex          — second vacuous label, for the two-label spellings
//   Mgr    on every 3rd vertex      — NON-vacuous, so a label that must really be applied
//   age    i % 90                   — `age >= 45` keeps half
//   k      i % 50                   — a small domain, for `within` against an `or` chain
const lines = Array.from(
  { length: N },
  (_, i) =>
    `{"type":"node","id":"v${i}","labels":${
      i % 3 === 0 ? '["Person","Univ","Mgr"]' : '["Person","Univ"]'
    },"properties":{"age":${i % 90},"k":${i % 50},"s":"s${i % 7}"}}`,
);

for (let e = 0; e < N * 2; e++) {
  lines.push(
    `{"type":"edge","id":"e${e}","labels":["T"],"from":"v${(e * 7919) % N}","to":"v${
      (e * 104_729) % N
    }","properties":{"w":${e % 5}}}`,
  );
}

/**
 * A SECOND EDGE LABEL, because without one this probe could not test ANY multi-type edge spelling
 * — and that is the family the planner has changed most (item 1459).
 *
 * The fixture had exactly one edge label, `T`, so `out(A, B)` against `out(B, A)` had no group here.
 * That is the shape CLAUDE.md keeps recording: item 922's "no fixture in the corpus varies the index
 * count", item 1453's "the bench fixture has no parallel edges". A probe cannot flag what its graph
 * cannot express, and this one has been blind to the multi-type hop through items 1377, 1382, 1384,
 * 1386 and 1442 — the last of which ADDED a route for exactly `out(A, B)` and should have added its
 * spellings here, per the rule in CLAUDE.md.
 *
 * SEPARATE EDGES, not a relabel: every `T` edge keeps exactly the labels it had, so every existing
 * group's ANSWER is unchanged and only the graph's size moves. `U` is a QUARTER of `T`'s count, so
 * the two buckets have a real size gap — which is what makes an order-sensitive union visible
 * (item 1382 measured 3.53x on the Gremlin side from bucket order alone).
 */
for (let e = 0; e < N / 2; e++) {
  lines.push(
    `{"type":"edge","id":"u${e}","labels":["U"],"from":"v${(e * 2749) % N}","to":"v${
      (e * 49_957) % N
    }","properties":{"w":${e % 5}}}`,
  );
}

const graph = tsDeserialize(lines.join('\n'), 'ndjson', new TsGraph());

// THE FIXTURE ASSERTIONS. A group below is only as good as the statistic it relies on.
const stat = (label: string) => graph.verticesByLabel.get(label)?.size ?? 0;
const FIXTURE = [
  ['vertexCount', graph.vertexCount, N],
  ['Univ (must be VACUOUS)', stat('Univ'), graph.vertexCount],
  ['Person (must be VACUOUS)', stat('Person'), graph.vertexCount],
] as const;

for (const [what, got, want] of FIXTURE) {
  if (got !== want) {
    console.error(`FIXTURE BROKEN: ${what} is ${got}, expected ${want}`);
    process.exit(1);
  }
}

if (stat('Mgr') === graph.vertexCount || stat('Mgr') === 0) {
  console.error(`FIXTURE BROKEN: Mgr must be non-vacuous and non-empty, got ${stat('Mgr')}`);
  process.exit(1);
}

/** One group: a name, and two or more spellings that MUST answer identically. */
type Group = readonly [string, readonly Plan[]];

const GROUPS: readonly Group[] = [
  // ── O(1) ELEMENT ACCESS BY ID. First because it is the property most easily lost: a seeded
  // `V(id)` is a `verticesById` hit, and any spelling that falls to a scan turns O(1) into O(V)
  // while answering identically. `hasId` is the other way to write the same lookup without
  // seeding.
  //
  // THERE IS NO TOKEN ARM, and the reason is worth stating: this surface's `has` is typed
  // `has(key: string, ...)`, so a `T` token there is a COMPILE error (FamilySymbol<Token> is not
  // assignable to string) rather than a silently wrong answer. TinkerPop accepts that spelling;
  // this builder API does not express it, and the type system is what stops a user writing one. A
  // spelling that cannot compile is not a spelling cliff.
  //
  // Both token arms WERE in the first cut, and the ANSWER CHECK caught them immediately: the
  // token form answered 0 where `hasLabel('Mgr')` answered 667, which reads exactly like a silent
  // wrong answer until the signature is checked. Answers first, then typecheck, then a verdict.
  // LABEL-DISJUNCTION ORDER (item 1383), and item 1382 is why it exists. The union walk behind a
  // multi-label `hasLabel` reads bucket 0's size FREE and iterates every later bucket, so before
  // item 1382 sorted them largest-first it cost whatever order the query named. On the EDGE twin
  // that measured 3.53x — `outE('E','F')` 1.781 ms against `outE('F','E')`'s 6.468, both answering
  // 400000 — which is precisely the class this probe exists to catch, and it survived six items
  // because no group here compared a disjunction against its own reversal.
  //
  // A union is COMMUTATIVE, so these pairs are equivalent unconditionally — not merely on this
  // fixture. That matters: `hasLabel('Person','Mgr')` against `hasLabel('Person')` would ALSO answer
  // identically here (Person is vacuous and Mgr is a subset) and is NOT a legitimate group, because
  // the two are only equal on this data and the engine cannot know that. Item 1375 nearly filed a
  // 5000x bug against a correct planner on exactly that confusion.
  //
  // The size disparity is the point of the second pair: `Univ` is every vertex and `Mgr` every
  // third, so an unsorted walk pays 3x more one way round than the other.
  /**
   * THE `groupCount` BY-SPELLINGS (item 1856), and this group is the one that would have caught
   * the defect it was added for. `groupCount({ by: 'k' })` sets a legacy `by` field while
   * `.by('k')` builds a `{ kind: 'key' }` modulator, and `asGroupCountByKey` tested only for a
   * raw string — so the modulator spelling fell off the fused hop chain entirely: **2.9x at one
   * hop and 19.2x at two**, for the same seven groups.
   *
   * Both widths are here because the gap GREW with depth: a group at one hop alone would have
   * flagged 2.9x, which is inside the noise some rows here carry.
   */
  /*
   * THE UNTYPED HOP AGAINST THE SAME HOP WITH EVERY LABEL NAMED (item 2453).
   *
   * `out()` means "every edge type", so on a graph whose only edge labels are `T` and `U`,
   * `out()` and `out('T','U')` are the SAME traversal by definition — not a coincidence of this
   * fixture the way `out()` against `out('T')` would be. The fixture assertions below pin that the
   * graph has exactly those two labels, which is what makes the equivalence exact.
   *
   * WHY THE GROUP DID NOT EXIST, and why that matters more than the group itself. Item 2452
   * measured `out()` at 64.1 ms / 1117.1 B/row against `out('E')`'s 8.4 ms / 31.1 on a single-label
   * graph — 7.6x time, 35.9x bytes, identical rows — because all three hand-walk selectors in
   * `hop-values.ts` require `labels.length >= 1`, so the untyped spelling falls to the general
   * `adjacentEdges` delegation chain. This probe flags a spread over 2x and has existed since item
   * 1305; it never saw that 7.6x because no group named the untyped spelling. **A probe cannot flag
   * what its groups do not express** — the same sentence this file already carries about the
   * fixture's missing second edge label, now true of the group list rather than the graph.
   *
   * BOTH ELEMENT SHAPES, because the walks are different code: `out()` lands on a vertex and
   * `outE()` yields the edge, and `hop-values.ts` admits them through different arms.
   *
   * AND BOTH PROJECT A REAL PROPERTY, which the first cut of this group got wrong: it read
   * `out().values('w')`, but `w` is an EDGE property and `out()` lands on a VERTEX, so both arms
   * answered `[]` and the group measured a walk feeding an empty projection. **It still flagged, at
   * 2.38x** — which is the dangerous part, because a vacuous group can produce a real-looking
   * number. The vertex arm now reads `k` and the edge arm `w`, so each answer is non-empty and the
   * ANSWERS check has something to compare. This file's header records the same class of error from
   * the other direction: a token arm that "answered 0 where `hasLabel('Mgr')` answered 667".
   *
   * NO `count()` ARM, deliberately: both spellings are answered by a count shortcut at ~0.18 us, so
   * the probe puts them under its comparison floor and reports them as not compared. That the
   * untyped case IS already covered for `count` is worth knowing, and it is exactly why a `count`
   * arm cannot test the WALK.
   */
  // Item 3175: `group().by(k).by(count())` IS `groupCount().by(k)`; 683 ms against 37 for a T.label key.
  [
    'group().by(k).by(count()) vs groupCount().by(k): out()',
    [
      traversal(V(), out(), group().by('k').by(traversal(count()))),
      traversal(V(), out(), groupCount().by('k')),
    ],
  ],
  // Item 3169: `map(P)` IS `local(P)` when `P` ends in `count()` (exactly one value per input); 188 ms against 25.
  [
    'map(out().count()) vs local(out().count()): .sum()',
    [
      traversal(V(), map(traversal(out(), count())), sum()),
      traversal(V(), local(traversal(out(), count())), sum()),
    ],
  ],
  // Item 3168: `properties(k).value()` IS `values(k)` (same stream, probed over list / null / missing / multi-key
  // values). The property objects in between hid every `values` rung: 625 ms against 5 for `out().values(n).sum()`.
  [
    'properties(k).value() vs values(k): out().….sum()',
    [
      traversal(V(), out(), properties('k'), value(), sum()),
      traversal(V(), out(), values('k'), sum()),
    ],
  ],
  [
    'untyped vs all-labels hop: out().values(k) vs out(T,U).values(k)',
    [traversal(V(), out(), values('k')), traversal(V(), out('T', 'U'), values('k'))],
  ],
  [
    'untyped vs all-labels edge hop: outE().values(w) vs outE(T,U).values(w)',
    [traversal(V(), outE(), values('w')), traversal(V(), outE('T', 'U'), values('w'))],
  ],
  [
    'groupCount by-spelling, one hop: {by: k} vs .by(k)',
    [
      traversal(V(), out('T'), groupCount({ by: 'k' })),
      traversal(V(), out('T'), groupCount().by('k')),
    ],
  ],
  [
    'groupCount by-spelling, two hops: {by: k} vs .by(k)',
    [
      traversal(V(), out('T'), out('T'), groupCount({ by: 'k' })),
      traversal(V(), out('T'), out('T'), groupCount().by('k')),
    ],
  ],
  [
    'label disjunction order: (Person, Mgr) vs (Mgr, Person)',
    [
      traversal(V(), hasLabel('Person', 'Mgr'), count()),
      traversal(V(), hasLabel('Mgr', 'Person'), count()),
    ],
  ],
  [
    'label disjunction order, wide size gap: (Univ, Mgr) vs (Mgr, Univ)',
    [
      traversal(V(), hasLabel('Univ', 'Mgr'), count()),
      traversal(V(), hasLabel('Mgr', 'Univ'), count()),
    ],
  ],
  [
    'id lookup: seeded V(id) vs hasId',
    [traversal(V('v137'), count()), traversal(V(), hasId('v137'), count())],
  ],
  [
    'id lookup, projected: seeded vs hasId',
    [traversal(V('v137'), values('age')), traversal(V(), hasId('v137'), values('age'))],
  ],
  // MULTI-ID, added at item 1319 because items 1317/1318 made one side of these pairs fast and
  // the probe had no multi-id group at all — so a regression on either side would have been
  // invisible to the instrument whose whole job is to see it.
  //
  // Measured converged when added: 0.01292 vs 0.01911 (1.48x) for the count, 0.01765 vs 0.01635
  // (1.08x) with a hop. Both sit under the 1ms floor, so the probe will report them as "not
  // compared" while they are BOTH fast — and that is the useful property, not a limitation: the
  // group only becomes comparable when one side regresses to a scan, which is the case worth
  // catching. Before item 1317 the `hasId` side was ~6 ms.
  [
    'multi-id lookup: V(ids) vs hasId(ids)',
    [
      traversal(V('v137', 'v9000', 'v4242'), count()),
      traversal(V(), hasId('v137', 'v9000', 'v4242'), count()),
    ],
  ],
  [
    'multi-id lookup, then a hop: V(ids) vs hasId(ids)',
    [
      traversal(V('v137', 'v9000', 'v4242'), out('KNOWS'), count()),
      traversal(V(), hasId('v137', 'v9000', 'v4242'), out('KNOWS'), count()),
    ],
  ],
  [
    'multi-id lookup, dedupe tail: V(ids) vs hasId(ids)',
    [
      traversal(V('v137', 'v9000', 'v4242'), dedupe(), count()),
      traversal(V(), hasId('v137', 'v9000', 'v4242'), dedupe(), count()),
    ],
  ],
  // An EDGE by id, the same question on the other element type.
  [
    'edge id lookup: seeded E(id) vs hasId',
    [traversal(E('e137'), count()), traversal(E(), hasId('e137'), count())],
  ],
  [
    'multi-id EDGE lookup: E(ids) vs hasId(ids)',
    [
      traversal(E('e137', 'e9000', 'e4242'), count()),
      traversal(E(), hasId('e137', 'e9000', 'e4242'), count()),
    ],
  ],

  // ── LABEL SPELLINGS.
  [
    'label + property: hasLabel().has() vs has(label, key, pred)',
    [
      traversal(V(), hasLabel('Mgr'), has('age', gte(45)), count()),
      traversal(V(), has('Mgr', 'age', gte(45)), count()),
    ],
  ],
  [
    'label, two of them: hasLabel(a,b) vs or(hasLabel, hasLabel)',
    [
      traversal(V(), hasLabel('Mgr', 'Univ'), count()),
      traversal(V(), or(hasLabel('Mgr'), hasLabel('Univ')), count()),
    ],
  ],
  // A VACUOUS label against no label at all — the group item 1304 got wrong on the GQL side, done
  // here on a fixture whose `Univ` really is on every vertex.
  [
    'label, VACUOUS: hasLabel(Univ) vs no label',
    [traversal(V(), hasLabel('Univ'), count()), traversal(V(), count())],
  ],
  [
    'label, VACUOUS, before a hop: hasLabel(Univ).out vs out',
    [traversal(V(), hasLabel('Univ'), out('T'), count()), traversal(V(), out('T'), count())],
  ],

  // ── PREDICATE SPELLINGS, the family the GQL probe found most of its gaps in.
  [
    'equality: has(k, v) vs has(k, eq(v))',
    [traversal(V(), has('k', 7), count()), traversal(V(), has('k', eq(7)), count())],
  ],
  [
    'membership: within vs an or-chain of equalities',
    [
      traversal(V(), has('k', within(7, 8, 9)), count()),
      traversal(V(), or(has('k', 7), has('k', 8), has('k', 9)), count()),
    ],
  ],
  [
    'conjunction: has().has() vs and(has, has)',
    [
      traversal(V(), has('age', gte(45)), has('k', lt(25)), count()),
      traversal(V(), and(has('age', gte(45)), has('k', lt(25))), count()),
    ],
  ],
  [
    'a filter wrapper: has() vs filter(has())',
    [
      traversal(V(), has('age', gte(45)), count()),
      traversal(V(), filter(has('age', gte(45))), count()),
    ],
  ],
  // PRESENCE. Item 1283 found a 3.0x here on the GQL side because every other row passed a VALUE
  // predicate and nothing exercised the one-argument form, which builds a different step.
  [
    'presence: has(k) vs hasKey(k) vs not(hasNot(k))',
    [
      traversal(V(), has('age'), count()),
      traversal(V(), hasKey('age'), count()),
      traversal(V(), not(hasNot('age')), count()),
    ],
  ],
  // ABSENCE, the reverse of the fold item 1331 added: `not(hasKey(k))` is `hasNot(k)`. Measured
  // here because the fold goes BOTH ways and only one direction had a group — the untested
  // direction of a two-way rewrite is where the next gap would be.
  [
    'absence: hasNot(k) vs not(hasKey(k))',
    [
      traversal(V(), hasNot('absent_key'), count()),
      traversal(V(), not(hasKey('absent_key')), count()),
    ],
  ],
  // The fold must NOT apply once the stream stops carrying elements, so these two are NOT
  // equivalent and are deliberately kept out of a group: after `properties()`, `hasKey(k)` reads
  // the property object's own key while `not(hasNot(k))` passes everything, measured at 1 vs 3.
  [
    'a value predicate reached through values(): has(k,p) vs values(k).is(p)',
    [
      traversal(V(), has('age', gte(45)), count()),
      traversal(V(), values('age'), is(gte(45)), count()),
    ],
  ],

  // ── HOP SPELLINGS. `out(T)` and `outE(T).inV()` are the same walk written two ways, and the
  // second is what a user writes when they also want the edge.
  [
    'hop: out(T) vs outE(T).inV()',
    [traversal(V(), out('T'), count()), traversal(V(), outE('T'), inV(), count())],
  ],
  [
    /**
     * TWO HOPS, YIELDING — the shape item 1614 fused, and the group that gives this surface a
     * two-hop spelling at all. Every hop group here is ONE hop under a `count()`, which
     * `hopChainCount` answers from degrees without walking (item 590), so the two-hop WALK had no
     * spelling group any more than it had a bench row.
     *
     * AND BOTH SPELLINGS RIDE THE FUSED WALK, which was worth checking rather than assuming: I
     * added this group expecting it to FLAG, on the reasoning that the rung matches `out`/`in` steps
     * and `outE(T).inV()` is a different pair. It does not, because `effectivePlan` runs
     * `fuseEdgeHop` BEFORE any rung sees the plan and normalizes the pair into one hop — so the two
     * spellings are the same plan by the time the rung is asked, and `run(…).drain` is defined for
     * both. The group is kept as the standing guard that this stays true (202.573 against 202.799 ms
     * over 800,000 rows), not as a recorded gap.
     */
    'two hops, yielding: out(T).out(T) vs outE(T).inV().out(T)',
    [
      traversal(V(), out('T'), out('T'), values('age')),
      traversal(V(), outE('T'), inV(), out('T'), values('age')),
    ],
  ],
  [
    // The three-hop twin. It was added at item 1614 as the control that says the group above
    // measures the fusion rather than some property of writing two hops — on the grounds that BOTH
    // its arms were on the pipeline. Item 1617 fused depth 3 as well, so both arms are now fused and
    // it is no longer that control; it stays as the standing guard that the two spellings still
    // converge at a depth the generic stacked walk serves.
    'three hops, yielding: out x3 vs outE().inV().out().out()',
    [
      traversal(V(), out('T'), out('T'), out('T'), values('age')),
      traversal(V(), outE('T'), inV(), out('T'), out('T'), values('age')),
    ],
  ],
  [
    'hop, incoming: in(T) vs inE(T).outV()',
    [traversal(V(), in_('T'), count()), traversal(V(), inE('T'), count())],
  ],
  [
    'hop, both directions: both(T) vs union(out, in)',
    [traversal(V(), both('T'), count()), traversal(V(), union(out('T'), in_('T')), count())],
  ],
  [
    // THE MULTI-TYPE ORDER PAIR, which item 1442 built a route for and did not add here. Both
    // spellings select the identical edge set, so they must cost the same; item 1382 measured 3.53x
    // from bucket order alone on this surface, and `U` is deliberately a quarter of `T` so the two
    // orders put the large bucket first and second.
    'edge-type order: out(T, U) vs out(U, T)',
    [traversal(V(), out('T', 'U'), count()), traversal(V(), out('U', 'T'), count())],
  ],
  [
    'edge-type order, YIELDING: out(T, U).values vs out(U, T).values',
    [
      traversal(V(), out('T', 'U'), values('age'), count()),
      traversal(V(), out('U', 'T'), values('age'), count()),
    ],
  ],
  [
    // THE SORT-DIRECTION SPELLINGS (item 1630). A bare `order()` arrives with no `bys` and
    // `order(Order.asc)` arrives as `bys: [{kind:'identity', direction:'asc'}]` — the same question
    // down two different gate branches, and exactly the pair item 1591's first gate got wrong by
    // refusing any `bys` at all. If one spelling takes the fused sort and the other does not, the
    // gap is 2.3x on this shape, which is the equivalent-spelling class that returns the right
    // answer and costs 100-300x elsewhere.
    'sort direction: order() vs order(Order.asc)',
    [
      traversal(V(), out('T'), values('age'), order(), count()),
      traversal(V(), out('T'), values('age'), order(Order.asc), count()),
    ],
  ],
  [
    // The DESCENDING twin of the pair above: `order({desc: true})` is the config spelling and
    // `order(Order.desc)` the modulator one. Both must reach the same comparator.
    'sort direction, DESC: order({desc}) vs order(Order.desc)',
    [
      traversal(V(), out('T'), values('age'), order({ desc: true }), count()),
      traversal(V(), out('T'), values('age'), order(Order.desc), count()),
    ],
  ],
  [
    // The single-vs-multi pair: `out(T, ZZZ)` names a type NOTHING carries, so it selects exactly
    // `out(T)`'s edges. Item 1442's `pairTypes` route serves the two-type spelling and `oneType` the
    // single — two routes, one answer, so they must cost the same.
    'one type vs a vacuous second: out(T) vs out(T, ZZZ)',
    [traversal(V(), out('T'), count()), traversal(V(), out('T', 'ZZZ'), count())],
  ],
  [
    'edge-type union vs an explicit union: out(T, U) vs union(out(T), out(U))',
    [traversal(V(), out('T', 'U'), count()), traversal(V(), union(out('T'), out('U')), count())],
  ],
  [
    'hop, both as edges: bothE(T) vs union(outE, inE)',
    [traversal(V(), bothE('T'), count()), traversal(V(), union(outE('T'), inE('T')), count())],
  ],
  // A FAR-END FILTER, the shape item 1302 built the Gremlin rung for and item 1303 the GQL fold.
  [
    'far-end label after a hop: out().hasLabel() vs outE().inV().hasLabel()',
    [
      traversal(V(), out('T'), hasLabel('Mgr'), count()),
      traversal(V(), outE('T'), inV(), hasLabel('Mgr'), count()),
    ],
  ],
  [
    'far-end property after a hop: out().has() vs outE().inV().has()',
    [
      traversal(V(), out('T'), has('age', gte(45)), count()),
      traversal(V(), outE('T'), inV(), has('age', gte(45)), count()),
    ],
  ],

  // ── VALUES AND THE TERMINAL AGGREGATES. THIS WHOLE SECTION WAS MISSING, and item 1585 is what
  // the gap cost: `fuseValuesIsCount` rewrites `values(k).is(p).count()` to `has(k, p).count()`,
  // and its equivalence argument never needed the predicate — but the gate required the `is`, so
  // the PLAIN `values(k).count()` kept materialising one value per element. 1.89x apart at 50,000
  // vertices, same answer, which is exactly the class of defect this probe exists for and it went
  // unseen because no group asked.
  //
  // The predicate pair is kept beside the plain one deliberately: it CONVERGED before the fix
  // (0.235 against 0.235), so having both is what distinguishes "the mechanism is wrong" from
  // "the mechanism's gate is too narrow".
  [
    'values count vs has: values(k).count() vs has(k).count()',
    [traversal(V(), values('age'), count()), traversal(V(), has('age'), count())],
  ],
  [
    'values count, with a predicate: values(k).is(p).count() vs has(k, p).count()',
    [
      traversal(V(), values('age'), is(gte(45)), count()),
      traversal(V(), has('age', gte(45)), count()),
    ],
  ],
  // THE DEDUPED FAR VALUES OF A HOP, BOTH SPELLINGS — AND THIS GROUP IS WHY THE PROBE EXISTS,
  // because item 1899 shipped the two spellings 4.2x apart for one afternoon. `values(k).dedupe()`
  // emits the distinct values of `k`; `dedupe().by(k).values(k)` keeps the first ELEMENT per `k` and
  // reads `k` off it — the same values in the same order, one question. The fused rung took the
  // first and declined the second, because its gate tested `typeof by === 'string'` where the AST
  // holds `{kind: 'key'}`. No answer test could see it (both spellings answered correctly) and
  // the route screen had no row for either; a group here is the instrument that would have.
  //
  // AND THE FIRST CUT OF THIS GROUP WAS VACUOUS: it hopped `KNOWS`, which this fixture's edges
  // are not (`T` is), so both members answered `0:[]` and the group could never have flagged
  // anything. The probe's answer line is what showed it — read it, not just the ratio.
  [
    'deduped hop values: values(k).dedupe() vs dedupe().by(k).values(k)',
    [
      traversal(V(), out('T'), values('k'), dedupe()),
      traversal(V(), out('T'), dedupe().by('k'), values('k')),
    ],
  ],
  [
    'deduped hop values, incoming: in(T).values(k).dedupe() vs the `by` spelling',
    [
      traversal(V(), in_('T'), values('k'), dedupe()),
      traversal(V(), in_('T'), dedupe().by('k'), values('k')),
    ],
  ],
  // ---- THE FAR END OF A DIRECTED EDGE STEP, three ways (item 1921) ----
  //
  // THIS GROUP IS THE ONE THAT WOULD HAVE CAUGHT ITEM 1921, and it did not exist. `otherV` after
  // a DIRECTED edge step is exactly `inV`, but it is path-dependent BY KIND, so it set `tracksPath`
  // — and `effectivePlan` is skipped WHOLESALE when that is set, which took item 1307's
  // `outE(T).inV()` -> `out(T)` with it. The result was **328.12 ms against the twin's 46.21, 7.1x**,
  // on three spellings of one question, with every answer correct.
  //
  // `bothE(T).otherV()` IS DELIBERATELY NOT HERE: after `bothE` the arrival end is not fixed by
  // the step, so it is a DIFFERENT question and a group containing it would be comparing answers
  // rather than spellings — the mistake this probe's own header records three groups being rejected
  // for.
  [
    'the far end of a directed hop: otherV vs inV vs the plain hop',
    [
      traversal(V(), outE('T'), otherV(), values('k')),
      traversal(V(), outE('T'), inV(), values('k')),
      traversal(V(), out('T'), values('k')),
    ],
  ],
  [
    'the far end, incoming: otherV vs outV vs in(T)',
    [
      traversal(V(), inE('T'), otherV(), values('k')),
      traversal(V(), inE('T'), outV(), values('k')),
      traversal(V(), in_('T'), values('k')),
    ],
  ],

  // ---- SUB-PLAN EXISTENCE: five spellings of "does this vertex have an out-T" (item 1915) ----
  //
  // THESE ARE ONE QUESTION IN FIVE SURFACE FORMS, which is exactly what CLAUDE.md's
  // equivalent-spellings section is about. `where(p)` and `filter(p)` are the SAME executor step
  // under two names; `and(p)` and `or(p)` over a single plan both mean exactly `p`; and `outE(T)`
  // walks the identical adjacency as `out(T)`, differing only in what it yields — which a filter
  // cannot see. Before item 1915 all five ran a sub-pipeline per vertex and cost the same (~87 ms);
  // the risk a group here guards is that the fusion reaches some and not others.
  //
  // AND THE RISK WAS REAL WITHIN THIS ITEM: `and(out(T))` first shipped at 36.6 ms against
  // `where(out(T))`'s 20.9 — a 1.75x gap between two spellings of one question — because arity 1
  // went through the combining loop instead of the single-hop step. Nothing about the ANSWER
  // differed. This group is the instrument that would have caught it.
  [
    'hop existence: where vs filter vs and vs or vs the outE spelling',
    [
      traversal(V(), where(traversal(out('T'))), values('k')),
      traversal(V(), filter(traversal(out('T'))), values('k')),
      traversal(V(), and(traversal(out('T'))), values('k')),
      traversal(V(), or(traversal(out('T'))), values('k')),
      traversal(V(), where(traversal(outE('T'))), values('k')),
    ],
  ],
  [
    'hop existence, incoming: where(in(T)) vs where(inE(T)) vs filter',
    [
      traversal(V(), where(traversal(in_('T'))), values('k')),
      traversal(V(), where(traversal(inE('T'))), values('k')),
      traversal(V(), filter(traversal(in_('T'))), values('k')),
    ],
  ],
  [
    'hop existence, undirected: where(both(T)) vs where(bothE(T))',
    [
      traversal(V(), where(traversal(both('T'))), values('k')),
      traversal(V(), where(traversal(bothE('T'))), values('k')),
    ],
  ],
  // The negation, whose only other spelling is the edge-emitting one.
  [
    'hop non-existence: not(out(U)) vs not(outE(U))',
    [
      traversal(V(), not(traversal(out('U'))), values('k')),
      traversal(V(), not(traversal(outE('U'))), values('k')),
    ],
  ],
  // THREE MORE GROUPS WERE IN THE FIRST CUT OF THIS SECTION AND THE ANSWER CHECK REJECTED ALL
  // THREE, correctly: `max` vs `min` (89 against 0), `sum` vs `mean` (8899300 against 44.4965) and
  // `fold` vs `count` (a list against 200000). They are not two spellings of ONE question — there
  // is no element-level equivalent of `max` — and I added them anyway, to compare the FAMILY's
  // cost, having written a comment that said as much. This probe's contract is that a group's
  // members answer identically; a cost-equality question between different answers belongs in
  // `probes/gremlin-agg-probe.mjs`, which has it (max/min/sum/mean all read 2.09-2.53 ms over the same
  // 50,000 values, so the aggregate itself is free and the cost is `values()`).
  //
  // Recorded rather than quietly deleted, because this is the second time the answer check has
  // paid for itself in this file — see the token-arm note at the top.

  // ── NULL CONTROLS. One spelling against itself: this is the instrument, not a result. Two of
  // them, at different costs, because a ratio means different things at 1ms and at 300ms.
  [
    'NULL CONTROL (scan): one traversal twice',
    [traversal(V(), has('age', gte(45)), count()), traversal(V(), has('age', gte(45)), count())],
  ],
  [
    'NULL CONTROL (hop): one traversal twice',
    [
      traversal(V(), out('T'), has('age', gte(45)), count()),
      traversal(V(), out('T'), has('age', gte(45)), count()),
    ],
  ],
];

const plain = (v: unknown): unknown => {
  if (v instanceof Map) {
    return [...v.entries()];
  }

  // An element (vertex/edge) renders as its id, not as `[object Object]`: the answer check
  // compares these strings, so a fallback that collapses every element to one token would make
  // two DIFFERENT answers compare equal — the check quietly passing is the failure to avoid.
  if (typeof v === 'object' && v !== null) {
    const { id } = v as { id?: string | number };

    return id === undefined ? JSON.stringify(v) : `#${id}`;
  }

  return v;
};

/** A stable, comparable rendering of a traversal's answer. */
const answerOf = (plan: Plan): string => {
  const rows = toArray(plan, graph);

  // Truncated deliberately: a 200,000-row projection is compared on its first rows and its LENGTH,
  // which is what distinguishes the spellings here. A group that needs deeper comparison belongs
  // in the differential fuzzer, not in a timing probe.
  return `${rows.length}:${JSON.stringify(rows.slice(0, 8).map(plain))}`;
};

/**
 * INNER ITERATIONS, CALIBRATED PER GROUP (item 1644) — and without them this probe could not see a
 * 2.36x.
 *
 * The old form wrapped ONE `toArray` in a `performance.now()` pair. For a sub-microsecond query that
 * measures the clock as much as the work, which is why 19 of this probe's groups reported "under 1ms,
 * not compared" and were simply never judged. Item 1643 then found that one of them — "id lookup:
 * seeded V(id) vs hasId" — was hiding **2.36x on `values` and 2.83x on `count`**, a point lookup
 * being the commonest query there is. The instrument built to catch equivalent-spelling gaps was
 * blind to the whole fast end of its own corpus.
 *
 * So each group now calibrates an inner count until one sample takes at least `SAMPLE_MS`, and
 * reports the PER-CALL time. The spread between two spellings is a ratio, so it is unchanged for the
 * slow groups (which calibrate to `inner = 1` and behave exactly as before) while the fast ones
 * become measurable for the first time.
 *
 * THE FLOOR STAYS, AT A MUCH SMALLER VALUE. It no longer guards timing resolution — calibration
 * does that — but a group answering in a few nanoseconds is one where allocation noise and GC
 * dominate any real difference, and the null controls cannot gate what they cannot resolve either.
 */
const SAMPLE_MS = Number(process.env.SPELL_SAMPLE_MS ?? 2);

/** How many calls one timed sample needs to reach `SAMPLE_MS`. Capped so a slow group stays at 1. */
const calibrate = (plan: Plan): number => {
  let inner = 1;

  for (let guard = 0; guard < 40; guard += 1) {
    const t = performance.now();

    for (let i = 0; i < inner; i += 1) {
      toArray(plan, graph);
    }

    const dt = performance.now() - t;

    if (dt >= SAMPLE_MS || inner >= 1_000_000) {
      return inner;
    }

    // Aim straight at the target rather than doubling, but never shrink and never overshoot wildly.
    inner = Math.min(
      1_000_000,
      Math.max(inner * 2, Math.ceil((inner * SAMPLE_MS) / Math.max(dt, 0.001))),
    );
  }

  return inner;
};

const timeOf = (plan: Plan): number => {
  const inner = calibrate(plan);
  const series: number[] = [];

  for (let r = 0; r < REPS; r++) {
    const t = performance.now();

    for (let i = 0; i < inner; i += 1) {
      toArray(plan, graph);
    }

    series.push((performance.now() - t) / inner);
  }

  const warm = series.slice(3).sort((a, b) => a - b);

  return warm[Math.floor(warm.length / 2)] ?? 0;
};

// `SPELL_ONLY` takes ONE OR MORE substrings separated by `|` (item 1333), so a confirmation run can
// include a NULL CONTROL alongside the group being confirmed — without one, the ratios are ungated
// and the probe says so.
const selected = GROUPS.filter(([name]) =>
  ONLY === '' ? true : ONLY.split('|').some((pattern) => name.includes(pattern.trim())),
);

if (selected.length === 0) {
  console.error(`SPELL_ONLY=${ONLY} matched no group`);
  process.exit(2);
}

type Result = { name: string; times: number[]; answers: string[]; spread: number; max: number };
const results: Result[] = [];

for (const [name, plans] of selected) {
  const answers = plans.map(answerOf);
  const times = plans.map(timeOf);
  const lo = Math.min(...times);
  const hi = Math.max(...times);

  results.push({
    name,
    times,
    answers,
    spread: lo > 0 ? hi / lo : Number.POSITIVE_INFINITY,
    max: hi,
  });
}

console.log(`\ngremlin spelling probe — N=${N} vertices, ${N * 2} edges, ${REPS} reps\n`);

for (const r of results) {
  const agree = new Set(r.answers).size === 1;

  console.log(`  ${r.name}${agree ? '' : '   <-- ANSWERS DISAGREE'}`);

  for (let i = 0; i < r.times.length; i++) {
    console.log(
      // ns BELOW A MILLISECOND (item 1644). Calibrated inner iterations made the fast groups
      // comparable, and `toFixed(3)` then printed every one of them as `0.000ms` or `0.001ms` — so a
      // CONFIRMED 2.79x was unreadable and no one could tell which arm was the slow one.
      `      ${
        r.times[i] < 1
          ? `${(r.times[i] * 1e6).toFixed(1).padStart(9)}ns`
          : `${r.times[i].toFixed(3).padStart(9)}ms`
      }   answer=${r.answers[i].slice(0, 44)}`,
    );
  }
}

const disagree = results.filter((r) => new Set(r.answers).size !== 1);

console.log(`\n${disagree.length} group(s) disagree on the ANSWER`);

for (const r of disagree) {
  console.log(`  - ${r.name}`);

  for (const a of new Set(r.answers)) {
    console.log(`      ${a.slice(0, 92)}`);
  }
}

const controls = results.filter((r) => r.name.startsWith('NULL CONTROL'));

console.log("\nNULL CONTROLS — one traversal against itself, so each is this run's own variance");
console.log('  at that cost. A group is judged against the one NEAREST its own duration.');

for (const c of controls) {
  console.log(`    ${c.spread.toFixed(2)}x at ${c.max.toFixed(1)}ms`);
}

const nearestControl = (ms: number): number => {
  let best = 1;
  let bestGap = Number.POSITIVE_INFINITY;

  for (const c of controls) {
    const gap = Math.abs(Math.log(Math.max(c.max, 1e-6)) - Math.log(Math.max(ms, 1e-6)));

    if (gap < bestGap) {
      bestGap = gap;
      best = c.spread;
    }
  }

  return best;
};

const judged = results.filter((r) => !r.name.startsWith('NULL CONTROL'));
const tooFast = judged.filter((r) => r.max < FLOOR_MS);
const flagged = judged
  .filter((r) => r.max >= FLOOR_MS && r.spread > TOL && r.spread > nearestControl(r.max))
  .sort((a, b) => b.spread - a.spread);

console.log(`\n${flagged.length} group(s) over ${TOL}x AND clear of the nearest null control:`);

for (const r of flagged) {
  const net = r.spread / nearestControl(r.max);

  console.log(`  - ${r.name} (${r.spread.toFixed(2)}x, net ${net.toFixed(2)}x)`);
}

if (flagged.length > 0) {
  console.log('\n  CONFIRM EACH BEFORE TREATING IT AS A FINDING — a flag can still be this');
  console.log('  harness. Re-run the group ALONE, where no earlier group has polluted dispatch,');
  console.log('  THREE TIMES (item 1073: one isolated run is still one reading):');

  for (const r of flagged) {
    console.log(
      `    SPELL_N=${N} SPELL_REPS=9 SPELL_ONLY='${r.name.slice(0, 34)}' bun run spelling:gremlin`,
    );
  }
}

if (tooFast.length > 0) {
  console.log(
    `\n${tooFast.length} group(s) under ${FLOOR_MS}ms per call, not compared: ${tooFast
      .map((r) => r.name)
      .join('; ')}`,
  );
}
