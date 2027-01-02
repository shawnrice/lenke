// Pattern matching: the nested-loop MATCH driver that grows a partial binding
// one segment at a time (matchNode/matchPath/matchSegment), plus OPTIONAL MATCH,
// var-length expansion, and shortest-path selectors. Extracted from the executor.

import { DEFAULT_CONFIG, Path } from '@lenke/core';
import type { Edge, Graph, IndexableValue, RangeBound, Vertex } from '@lenke/core';
import { ErrorCode, LenkeError } from '@lenke/errors';

import type {
  LabelExpr,
  PathMode,
  PathPattern,
  PathSelector,
  RelPattern,
  Segment,
} from '../ast.js';
import type { Step } from '../graph-queries.js';
import {
  bothBuckets,
  candidateCount,
  candidateVertexSource,
  directedBucket,
  expand,
} from '../graph-queries.js';
import { consistent, hasPredicate, unitExposes, unitIsFlat, withBinding } from './bindings.js';
import { matchNode, matchNodeLabelled } from './bindings.js';
// Compiled pattern types + binding helpers live in the executor trunk; the value
// back-edges (consistent/withBinding/…) are used lazily inside match closures, so
// this is a safe function-level cycle.
import type {
  Binding,
  CNode,
  CPath,
  CRangeBound,
  CRel,
  CSegment,
  CUnit,
  EvalEnv,
  Params,
} from './core.js';
import { effectiveLabel } from './labels.js';
import { rejectedByElementDirect, satisfies } from './predicates.js';
import { asTruth } from './scalars.js';
import { isVertex } from './values.js';

// --- matching ----------------------------------------------------------------

/** A scalar the property index can seek on (mirrors PropertyIndex's IndexableValue). */
export const isScalar = (v: unknown): v is IndexableValue =>
  v === null ||
  typeof v === 'string' ||
  typeof v === 'boolean' ||
  (typeof v === 'number' && !Number.isNaN(v));

export const EMPTY: ReadonlySet<Vertex> = new Set<Vertex>();

/** Resolve a compiled range bound to concrete scalar endpoints, or null. */
export const evalBound = (bound: CRangeBound, env: EvalEnv): RangeBound | null => {
  const out: RangeBound = {};
  let any = false;

  for (const key of ['gt', 'gte', 'lt', 'lte'] as const) {
    const fn = bound[key];

    if (!fn) {
      continue;
    }

    const v = fn(env);

    if (!isScalar(v)) {
      return null; // a non-scalar endpoint makes the seek meaningless
    }

    out[key] = v;
    any = true;
  }

  return any ? out : null;
};

/** A seekable predicate: its estimated cardinality and a thunk for the set. */
/**
 * A seekable predicate: its estimated cardinality, a thunk for the set, and — for an EQUALITY seek
 * — the key it sought on.
 *
 * `eqKey` IS NOT AN EXACTNESS FLAG, and the distinction is the whole design (item 1607). Item
 * 1597 proposed marking candidates `exact` here, and that would put the judgement in the wrong
 * place: this function knows what it SOUGHT, not what the caller is about to SKIP. The two are
 * different objects — `indexCandidates` reads a `CNode`'s `pred`, while `buildNodeCount` skips a
 * list of `InlinePred`s built separately from the AST — and a flag computed from one and applied to
 * the other is a wrong answer waiting for the day they diverge.
 *
 * So this reports a FACT ("this set is every vertex whose `k` equals the sought value") and the
 * caller decides exactness against the predicate it actually holds. `undefined` for every
 * non-equality candidate: an id pin, an edge-end pin, a range and a `within` all stay supersets.
 */
export type SeedCandidate = {
  count: number;
  build: () => ReadonlySet<Vertex>;
  /** The property key an EQUALITY seek matched on, or `undefined` for any other candidate kind. */
  eqKey?: string;
};

/**
 * The vertices an id LIST resolves to (item 1315), as a `Set` so a repeated id yields one row.
 *
 * A NON-STRING entry is skipped rather than refused, and that is correct and not merely safe:
 * `element_id` yields a string, so no vertex can equal a number, and the scan this replaces would
 * keep nothing for it either. Skipping keeps the seed a SUPERSET, which is the invariant every
 * hint here relies on.
 *
 * At module scope rather than inline because the inline form nested six blocks deep, one past the
 * `max-depth` gate — and a seed walk belongs out of the hot block regardless.
 */
/**
 * The endpoint vertices an EDGE id list resolves to, on one chosen side (item 1316).
 *
 * The id-list twin of item 621's single-edge pin, and it skips a non-string entry for the same
 * reason {@link idSetFrom} does. Two vertices can share an endpoint, so the `Set` is doing real
 * work here and not only guarding against a duplicated id.
 */
const edgeEndSetFrom = (
  graph: Graph,
  list: readonly unknown[],
  sourceEnd: boolean,
): ReadonlySet<Vertex> => {
  const ends = new Set<Vertex>();

  for (const raw of list) {
    const edge = typeof raw === 'string' ? graph.getEdgeById(raw) : null;

    if (edge) {
      ends.add(sourceEnd ? edge.from : edge.to);
    }
  }

  return ends;
};

const idSetFrom = (graph: Graph, list: readonly unknown[]): ReadonlySet<Vertex> => {
  const hits = new Set<Vertex>();

  for (const raw of list) {
    const hit = typeof raw === 'string' ? graph.getVertexById(raw) : null;

    if (hit) {
      hits.add(hit);
    }
  }

  return hits;
};

/**
 * Every index seek a node pattern offers: its ISO equality constraints
 * (`(n {k: v})`) plus the seed hints lifted from WHERE / inline predicates.
 * Each candidate carries a cardinality estimate (computed without touching a
 * set) and a thunk that builds the set only if it's chosen.
 */
/**
 * The cap for a range candidate's count — the point past which the exact number cannot change any
 * decision (item 1756).
 *
 * `seekIsWorthIt` declines a seek covering more than `SEEK_MAX_FRACTION` of the label bucket, and
 * `seedVertices` takes the SMALLEST count among the candidates. So above that fraction the exact
 * count is dead information: whichever over-cap candidate wins the ranking is declined anyway.
 *
 * NO CAP BELOW THE FLOOR, and that is what makes this provably behaviour-identical rather than
 * merely harmless. Below `SEEK_FLOOR_VERTICES` the gate admits a seek at ANY count, so there the
 * ranking between two over-cap candidates WOULD decide which seed is used — and a capped count
 * cannot order them. Returning `Infinity` keeps those graphs on the exact count. Above the floor,
 * counts at or below the cap stay exact (so ranking among ADMITTED candidates is unchanged) and
 * every count above it is declined (so ranking among them is never consulted).
 *
 * The walk is bounded by the cap and not by the range's width, which is the whole point:
 * `countRange` is O(distinct values in range).
 */
const rangeCountCap = (graph: Graph, label: LabelExpr | undefined): number =>
  graph.verticesById.size < SEEK_FLOOR_VERTICES
    ? Number.POSITIVE_INFINITY
    : candidateCount(graph, label) * SEEK_MAX_FRACTION;

export const indexCandidates = function* (
  graph: Graph,
  node: CNode,
  env: EvalEnv,
): Iterable<SeedCandidate> {
  const idx = graph.vertexPropertyIndex;
  const eqCandidate = (key: string, v: unknown): SeedCandidate => ({
    count: idx.countEquals(key, v) ?? 0,
    build: () => idx.equals(key, v) ?? EMPTY,
    // Both call sites reach here only for a non-null scalar (item 1605), so the bucket IS every
    // vertex whose `key` equals `v` — which is what makes the fact reportable at all.
    eqKey: key,
  });

  for (const { key, value } of node.pred.props) {
    if (idx.isIndexed(key)) {
      const v = value(env);

      /**
       * A NULL VALUE MUST NOT SEED FROM THIS LOOP — item 1605, a WRONG ANSWER, not a slow path.
       *
       * `isScalar` admits `null` (the property index does store null-valued keys), and for a
       * `WHERE k = $v` hint that is harmless. It is NOT harmless here, because this loop reads
       * `node.pred.props` — the INLINE constraint — whose equality is a different notion:
       *
       * ```text
       *    {k: null}        matches a stored null AND an ABSENT key   (item 260; `satisfies`)
       *    WHERE n.k = null matches NEITHER
       * ```
       *
       * A value bucket can hold the stored nulls. It cannot hold the vertices that lack the key at
       * all, and no amount of re-validation can add them back — a seed is only ever NARROWED. So
       * seeding here made an index CHANGE THE COUNT, which is item 149's one contract:
       *
       * ```text
       *    MATCH (u:P {note: null}) RETURN count(*)   unindexed 20   indexed 10
       *    MATCH (u:P) WHERE u.note IS NULL           unindexed 20   indexed 20
       * ```
       *
       * on a fixture with 10 stored nulls, 10 absent and 20 valued. Twenty is right — the
       * unindexed path and the `IS NULL` spelling agree on it, and it is what `satisfies`'s `props`
       * loop computes. The indexed path silently dropped the ten absent-key vertices.
       *
       * SUPERSEDED (item 3711, owner ruling Q7): an inline null now matches NOTHING in both
       * carriers, so the reading below is history. Declining a null stays sound.
       *
       * Declining sends the shape to the scan, which is the only sound answer: the matching set is
       * not a value bucket. `{k: null}` is also the spelling `IS NULL` canonicalizes to, and that
       * route already scans.
       *
       * THE `eq` SEED HINT BELOW IS LEFT ALONE, and that is deliberate: it carries the
       * EXPRESSION reading, which rejects a null right-hand side, so re-validation reduces the null
       * bucket to nothing and the answer is right today. It would become unsound the moment a seed
       * is allowed to skip re-validation — the exactness work item 1597 priced — so that item has to
       * decline a null value when it lands.
       */
      if (isScalar(v) && v !== null) {
        yield eqCandidate(key, v);
      }
    }
  }

  for (const hint of node.seedHints ?? []) {
    // An ID hint needs NO property index: `graph.getVertexById` is an O(1) `Map.get` on
    // `verticesById`, which every graph has. So this is checked before the `isIndexed`
    // gate below, which would otherwise reject it for having no `key` at all.
    //
    // At most one vertex, so the candidate's count is 0 or 1 and `seekIsWorthIt` cannot
    // decline it on any graph big enough to measure. A missing or deleted id yields the
    // EMPTY seed, which is the right answer and not a fallback to the label scan.
    //
    // Restricted to a STRING to stay aligned with the native engine's `id_seek_target`.
    // Correctness does not require it here — a hint only narrows the seed and `matchNode`
    // re-validates, so even a wrong-typed probe would be a sound superset — but having the
    // two engines seed on the same shapes is worth more than the extra case.
    // An edge-id pin: the hop can only start at one end of that edge (item 621). Two
    // O(1) `Map.get`s — `getEdgeById` then the endpoint accessor — and at most one vertex.
    // Checked before the `isIndexed` gate for the same reason the `id` hint is: there is no
    // property key here, `edgesById`/`verticesById` are the index.
    if (hint.kind === 'edgeEnd') {
      const v = hint.value(env);

      if (typeof v === 'string') {
        const edge = graph.getEdgeById(v);
        const sameEnd = hint.sourceEnd ? edge?.from : edge?.to;
        const end = sameEnd ?? null;

        // `count` is an ESTIMATE, not a guard: when the id resolves to no edge `build`
        // yields EMPTY either way, so the answer is the same and only the candidate choice
        // and `orient`'s estimate see the difference. Mutation confirms it (`count: 1`
        // unconditionally survives) — recorded so the zero is not later read as load-bearing.
        yield { count: end ? 1 : 0, build: () => (end ? new Set([end]) : EMPTY) };
      }

      continue;
    }

    // The LIST form of that pin (item 1316): each edge id names one endpoint on the chosen side,
    // so a list of edge ids names a SET of endpoint vertices. Measured 30.2 ms / 40.2 ms against
    // the single pinned edge id's 0.024 — 1233x and 1644x — because the list spellings had no pin
    // and drove the whole hop.
    //
    // Sound for the same reason the single pin is: the seed is a SUPERSET that `matchNode` and the
    // residual `WHERE` re-validate, so a duplicate id, a missing one and a shared endpoint are all
    // handled by the `Set` plus that re-check rather than by arithmetic here.
    if (hint.kind === 'edgeEndIn') {
      const list = hint.values(env);

      if (Array.isArray(list)) {
        const ends = edgeEndSetFrom(graph, list, hint.sourceEnd);

        yield { count: ends.size, build: () => ends };
      }

      continue;
    }

    if (hint.kind === 'id') {
      const v = hint.value(env);

      if (typeof v === 'string') {
        const hit = graph.getVertexById(v);

        yield { count: hit ? 1 : 0, build: () => (hit ? new Set([hit]) : EMPTY) };
      }

      continue;
    }

    // The LIST form (item 1315), resolved the same way and for the same reason: `verticesById` IS
    // the index, so no `createIndex` is needed and the candidate set is at most `|ids|`.
    //
    // A NON-STRING entry is skipped rather than refused, and that is correct and not merely safe:
    // `element_id` yields a string, so no vertex can equal a number, and the scan this replaces
    // would keep nothing for it either. Skipping keeps the seed a SUPERSET, which is the invariant
    // every hint here relies on.
    if (hint.kind === 'idIn') {
      const list = hint.values(env);

      if (Array.isArray(list)) {
        const hits = idSetFrom(graph, list);

        // Built EAGERLY, unlike the indexed candidates below: the work is one `Map.get` per id and
        // `orient` needs the count to compare this against a label bucket, so deferring it would
        // only hide a cost that is already paid.
        //
        // `count` here is the EXACT size, not an estimate — but it is still not a guard. Mutation
        // (item 1315) confirms both directions: over-reporting makes `seekIsWorthIt` decline the
        // seek and is caught by the scan-side assertions, while `count: 0` survives, since the
        // true count is at most `|ids|` and both clear the gate identically. The same note sits on
        // the `edgeEnd` hint above, from item 621.
        yield { count: hits.size, build: () => hits };
      }

      continue;
    }

    if (!idx.isIndexed(hint.key)) {
      continue;
    }

    if (hint.kind === 'eq') {
      const v = hint.value(env);

      /**
       * ANSWER-NEUTRAL TODAY AND LOAD-BEARING TOMORROW, and the mutation pass is what says so.
       * This hint carries the EXPRESSION reading, which rejects a null right-hand side, so a null
       * bucket seeded here is emptied by re-validation and the answer is right either way —
       * ADDING this guard was run as a mutant and SURVIVED, 0 failures across 4,094 tests, which is
       * the evidence that it changes nothing rather than an argument that it should not.
       *
       * It is here because the seek is then pointless work (a bucket walk that cannot produce a
       * match), and because it stops being harmless the moment a seed is allowed to SKIP
       * re-validation — the exactness lever item 1597 priced. A null-valued `eq` hint would then
       * count the stored nulls that `=` must not match. Cheaper to close now, next to the `props`
       * fix that had the mirror-image bug, than to rediscover as a wrong answer.
       */
      if (isScalar(v) && v !== null) {
        yield eqCandidate(hint.key, v);
      }
    } else if (hint.kind === 'within') {
      const list = hint.values(env);

      if (Array.isArray(list) && list.every(isScalar)) {
        let count = 0;

        for (const item of list) {
          count += idx.countEquals(hint.key, item) ?? 0;
        }

        yield {
          count,
          build: () => {
            const out = new Set<Vertex>();

            for (const item of list) {
              for (const vertex of idx.equals(hint.key, item) ?? EMPTY) {
                out.add(vertex);
              }
            }

            return out;
          },
        };
      }
    } else {
      const bound = evalBound(hint.bound, env);

      if (bound) {
        yield {
          count: idx.countRangeAtMost(hint.key, bound, rangeCountCap(graph, node.label)) ?? 0,
          build: () => idx.range(hint.key, bound) ?? EMPTY,
        };
      }
    }
  }
};

/**
 * Seed candidates for a node pattern. An indexed equality / range / `IN` — from
 * an element-pattern map (`(n:Person {name: 'marko'})`) or a seekable WHERE
 * conjunct (`WHERE n.age > 30`) — seeks the index instead of scanning every
 * vertex. The most selective seek (smallest estimated cardinality) is chosen
 * and materialized; `matchNode` and the residual WHERE re-validate the rest, so
 * the seed only has to be a superset. Falls back to the label-narrowed scan
 * when nothing is indexed.
 */
/**
 * The largest share of the scan a seek may cover and still be worth materializing.
 *
 * TWO INDEPENDENT MEASUREMENTS bracket the break-even and they agree. Item 409, 200,000 nodes
 * over 100 distinct values, the same range query against graphs differing only in the index:
 *
 * ```text
 *        1%    4%    8%   15%   30%   60%     (seek / scan)
 *      0.06  0.14  0.23  0.84  1.96  5.02
 * ```
 *
 * — break-even ~18%. And `hop-projection`'s `SEEK_MARGIN`, which has guarded the far-side
 * choice since item 173, records its own crossover "near 3,250 of 20,000" = 16.25%, reached
 * after a plain guard measured a **3.1x REGRESSION** on an indexed-but-unselective filter.
 *
 * ~~The value is `SEEK_MARGIN`'s 1/8 rather than this item's 0.18~~ — **RAISED TO 0.25 AT ITEM 2108,
 * DERIVED RATHER THAN FITTED.** The reasoning above stands as written; what it lacked was this engine's
 * own per-unit costs, which is how the NATIVE twin sets its number (`opt.rs`: "a scan costs 1.88 ns per
 * node scanned and a seek 12.2 ns per row returned ... so a seek stops being worth it at 1.88/12.2 =
 * 15.4%"). Measured the same way on the TS engine, 200,000 nodes, one fixture built twice so only the
 * index differs:
 *
 * ```text
 *                      TS          native      ratio
 *     scan      33.64 ns/node    1.88 ns/node    18x   <- a Map walk + a property read, not a u32 compare
 *     seek     127.61 ns/row    12.20 ns/row     10x
 *     break-even      26.4%          15.4%
 * ```
 *
 * **THE TWO ENGINES SHOULD NOT SHARE THIS NUMBER, AND THE RATIO SAYS WHY**: the TS scan is 18x more
 * expensive per node while its seek is only 10x more expensive per row, so its break-even is
 * proportionally HIGHER. Native's own file already carries FOUR such constants (`_CHEAP_SCAN` 0.031,
 * `_BOOL` 0.05, an interval one at 0.05) because a dictionary column and a bool column scan at different
 * rates — the same discipline, applied here, gives a different number rather than the same one.
 *
 * AND A CURVE SWEEP AGREES, INDEPENDENTLY. Five values of this constant against two shapes (a plain
 * node range — item 409's own shape — and a one-hop aggregate), 200,000 nodes, medians of 11:
 *
 * ```text
 *     % of graph      plain 1/8 -> 0.25        hop 1/8 -> 0.25
 *          14.3        5.795 -> 2.788  2.08x   57.29 -> 29.72  1.93x
 *          16.7        5.874 -> 3.002  1.96x   58.19 -> 36.93  1.58x
 *          20.0        5.377 -> 4.189  1.28x   60.72 -> 43.01  1.41x
 *          25.0        5.389 -> 4.519  1.19x   62.64 -> 58.73  1.07x
 *       28.6-50        same route both arms    same route both arms
 * ```
 *
 * At 0.35 BOTH shapes REGRESS at 33% (0.84x and 0.79x), which is the asymmetry this file's original
 * note warns about and the reason the value is 0.25 and not the derived 26.4%: **it stays BELOW the
 * crossover**, so the residual error is a wrong DECLINE (bounded by the scan) rather than a wrong SEEK
 * (unbounded). That principle is unchanged; only the number it is applied to has moved.
 *
 * **ITEM 409's ~18% IS NOW STALE, not wrong when written.** It measured seek/scan RATIOS on this
 * engine as it then was; the unit costs above are today's, after items 2104-2107 changed what the
 * surrounding rungs do. A ratio measured against a moving arm dates; a rate does not, which is the
 * argument for deriving this rather than fitting it.
 *
 * STILL OPEN: whether the TS engine needs native's per-COLUMN variants. It has no columnar or
 * dictionary store — properties are plain object reads — so there may be no cheap-scan case to separate,
 * but that is untested here rather than established.
 */
export const SEEK_MAX_FRACTION = 0.25;

/**
 * Below this many vertices the seek-vs-scan choice is unmeasurable, so existing behaviour
 * stands. Native's `SEEK_FLOOR_NODES` is the same number for the same reason.
 */
const SEEK_FLOOR_VERTICES = 4_096;

/**
 * Is a seek of `count` vertices worth materializing against the scan it would replace — the
 * LABEL bucket, which is what the fallback walks?
 *
 * Shared by every site that chooses a seed, because the native engine's twin of this rule drifted
 * exactly that way: item 407 found `multi_seek_worth_it` keeping its own copy of the ceiling, so
 * one rung declined while another admitted the same column.
 */
export const seekIsWorthIt = (
  graph: Graph,
  label: LabelExpr | undefined,
  count: number,
): boolean => {
  const bucket = candidateCount(graph, label);

  // A seek WIDER than the bucket it replaces is never worth it, at ANY size — item 176's rule,
  // and the floor below must not swallow it. It did on the first attempt, and that test was the
  // only one of the nine that stayed red, correctly.
  if (count > bucket) {
    return false;
  }

  // BELOW THE FLOOR the seek-vs-scan choice is unmeasurable, so keep the existing behaviour
  // rather than churn the plan. Native's `seek_beats_scan` opens with exactly this check, and
  // omitting it flipped NINE existing tests — fixtures of a handful of vertices, where two
  // matches are 20% of the bucket and the ratio means nothing. The tests were right and the
  // rule was half-ported.
  if (graph.verticesById.size < SEEK_FLOOR_VERTICES) {
    return true;
  }

  return count <= bucket * SEEK_MAX_FRACTION;
};

/**
 * The seeded source list for `node`, or `undefined` when NO index serves it (item 1979).
 *
 * **THE `undefined` IS THE POINT, and it exists because {@link seedVertices} cannot say "I did
 * not seek".** That function always yields a usable source list, falling back to the label scan —
 * which is correct for a caller that was going to walk a generator anyway, and a REGRESSION for one
 * that already had a faster way to produce the same list. The var-length COUNT rung is the second
 * kind: it spread `verticesByLabel.get(name)` (a `Set`) directly, and routing that through this
 * module's generator cost it **1.37-1.72x on every UNINDEXED seed** — measured at 384 -> 660 us for a
 * 1%-selective seed on a 20,000-vertex graph, worse the narrower the seed. Unindexed is the common
 * case, so the win on the indexed case cannot pay for it.
 *
 * So this answers the narrower question — "is there a selective index candidate here?" — and leaves
 * the caller's own fallback alone. Same candidate choice and same `seekIsWorthIt` gate as
 * `seedVertices`, so the two cannot disagree about when a seek is worth it.
 */
export const seekedSeeds = (
  graph: Graph,
  node: CNode,
  binding: Binding,
  params: Params,
): Vertex[] | undefined => {
  const env: EvalEnv = { binding, params, graph };
  let best: SeedCandidate | undefined;

  for (const candidate of indexCandidates(graph, node, env)) {
    if (!best || candidate.count < best.count) {
      best = candidate;
    }
  }

  if (best === undefined || !seekIsWorthIt(graph, node.label, best.count)) {
    return undefined;
  }

  return [...best.build()];
};

export const seedVertices = function* (
  graph: Graph,
  node: CNode,
  binding: Binding,
  params: Params,
): Iterable<Vertex> {
  // Item 3663: the choice lives in `seedSource` (below), so a full-scan consumer can take the collection directly.
  yield* seedSource(graph, node, binding, params);
};

/**
 * Item 3663: `seedVertices`' choice as a COLLECTION, not a generator: the seek's built set, or the label bucket
 * (`candidateVertexSource`). A full-scan consumer then pays no `{ value, done }` per seed: census G4 / bU10's seed loop
 * (`seedsPassing`) allocated ~67k of them a run, one per `Q` vertex, through `seedVertices` and `candidateVertices`'
 * two `yield*` frames. The same candidates, the same seek gate, the same order.
 */
export const seedSource = (
  graph: Graph,
  node: CNode,
  binding: Binding,
  params: Params,
): Iterable<Vertex> => {
  const env: EvalEnv = { binding, params, graph };
  let best: SeedCandidate | undefined;

  for (const candidate of indexCandidates(graph, node, env)) {
    if (!best || candidate.count < best.count) {
      best = candidate;
    }
  }

  // An index seek is only worth materializing when it is SELECTIVE against the scan it
  // replaces, and the scan here is the LABEL bucket — which is why `candidateCount` is the
  // denominator rather than the whole graph. Measured (audit item 409), 200,000 nodes over 100
  // distinct values, the same range query against graphs differing only in the index:
  //
  //        1%    4%    8%   15%   30%   60%     (seek / scan)
  //      0.06  0.14  0.23  0.84  1.96  5.02
  //
  // Break-even is ~18%, and with no gate at all the seek was still chosen at 60%, where it is
  // 5.02x SLOWER. The native engine has had this rule as `SEEK_MAX_FRACTION` throughout; this
  // is the missing twin, and the estimate it needs was already on every candidate.
  //
  // Sound by construction: the seed only has to be a SUPERSET (`matchNode` and the residual
  // `WHERE` re-validate), and a label scan is a superset of any index seed for that node. So
  // this can change the plan's cost and never its answer.
  return best && seekIsWorthIt(graph, node.label, best.count)
    ? best.build()
    : candidateVertexSource(graph, node.label);
};

/**
 * The estimated number of seed vertices for starting a pattern at `node`, AND where the number
 * came from.
 *
 * The provenance is the point. An INDEX SEEK (or an already-bound variable) reports a real,
 * narrow count; a LABEL-BUCKET size reports only "how many carry this label", which says nothing
 * about the predicates on that node — an unindexed one contributes nothing at all. Treating the
 * two as interchangeable is what made `orient` reverse away from a selective start (audit items
 * 172 and 173).
 */
type SeedEstimate = { readonly count: number; readonly indexed: boolean };

const estimateSeedFrom = (
  graph: Graph,
  node: CNode,
  binding: Binding,
  params: Params,
): SeedEstimate => {
  // An already-bound variable seeds from exactly one vertex — exact, not a guess.
  if (node.variable && binding.has(node.variable)) {
    return { count: 1, indexed: true };
  }

  const env: EvalEnv = { binding, params, graph };
  let best = Infinity;

  for (const candidate of indexCandidates(graph, node, env)) {
    best = Math.min(best, candidate.count);
  }

  // THE ESTIMATE MUST AGREE WITH WHAT `seedVertices` WILL ACTUALLY DO. Reporting
  // `indexed: true` for a seek this node's own gate will decline would hand `orient` a count
  // half the size of the scan that really runs, with the provenance that makes it trusted —
  // and items 172/173 record `orient` reversing away from a selective start for exactly that
  // confusion. So a declined seek is reported as what it becomes: the label bucket.
  return best === Infinity || !seekIsWorthIt(graph, node.label, best)
    ? { count: candidateCount(graph, node.label), indexed: false }
    : { count: best, indexed: true };
};

/** The estimated number of seed vertices for starting a pattern at `node`. */
export const estimateSeed = (graph: Graph, node: CNode, binding: Binding, params: Params): number =>
  estimateSeedFrom(graph, node, binding, params).count;

/**
 * Does this node carry a constraint beyond its label — an inline property anchor, an inline
 * `WHERE`, or a lifted clause `WHERE`?
 *
 * Such a node is a better seed than its label-bucket size suggests, and by an amount nothing here
 * can estimate: an unindexed predicate is invisible to {@link estimateSeedFrom}.
 */
const isConstrained = (node: CNode, prefilter: unknown): boolean =>
  prefilter !== undefined || hasPredicate(node.pred);

/**
 * Could this node possibly be reached by an INDEX SEEK?
 *
 * Only `pred.props` and `seedHints` can yield one — those are the two things `indexCandidates`
 * reads — so a node with neither can ONLY ever be estimated from its label bucket. That is
 * knowable from the compiled pattern alone, with no graph work, which is what lets `orient`
 * decide the common case without estimating anything. An inline `WHERE` is deliberately not
 * counted: it cannot be seeked on, only evaluated.
 */
const mightSeek = (node: CNode): boolean =>
  node.pred.props.length > 0 || (node.seedHints?.length ?? 0) > 0;

export const FLIP_DIRECTION: Record<RelPattern['direction'], RelPattern['direction']> = {
  out: 'in',
  in: 'out',
  both: 'both',
};

/**
 * Walk a fixed-length path from its other end: reverse the segment order and
 * flip each relationship's direction. The matched bindings are identical (same
 * edges, same nodes); only the seed side — and thus enumeration order — changes.
 */
export const reversePath = (path: CPath): CPath => {
  const nodes = [path.start, ...path.segments.map((s) => s.node)];
  const segments: CSegment[] = [];

  for (let i = path.segments.length - 1; i >= 0; i--) {
    const seg = path.segments[i];
    segments.push({
      rel: { ...seg.rel, direction: FLIP_DIRECTION[seg.rel.direction] },
      node: nodes[i],
    });
  }

  // Reversing swaps the endpoints but not what the path binds to — nor which outer
  // variables it reads, so both variable sets carry over unchanged.
  return {
    start: nodes[nodes.length - 1],
    segments,
    ...(path.pathVar !== undefined ? { pathVar: path.pathVar } : {}),
    selector: path.selector,
    mode: path.mode,
    binds: path.binds,
    reads: path.reads,
    needs: path.needs,
    groups: path.groups,
    inOrder: path.inOrder,
    endReadsWalk: path.endReadsWalk,
  };
};

/**
 * Pick which end of a fixed-length path to seed from: the side with the smaller
 * estimated seed, so the join starts from the more selective anchor. Patterns
 * with a variable-length segment keep their written orientation (reversing a
 * quantified walk is not handled here).
 */
/**
 * `reversePath`'s twin for a RAW (uncompiled) `PathPattern` — item 2106.
 *
 * **IT EXISTS BECAUSE `count(*)`'s THREE-SEGMENT ROUTE TAKES THE RAW PATH, NOT THE COMPILED ONE.**
 * The compiled twin above serves the matcher; `patternCountOf` walks the AST path and receives compiled
 * NODES separately, so reversing its walk needs this. Measured: a three-hop `count(*)` with a selective
 * far predicate read **12.34 ms written forward against 0.46 reversed — 27x** for one question, because
 * the sweep can only seed its START.
 *
 * THE TWO MUST AGREE, so this is a line-for-line mirror: same segment reversal, same `FLIP_DIRECTION`,
 * same carry-over of `pathVar`/`selector`/`mode`. A divergence between them would be a wrong answer in
 * one engine and not the other, so `reverse-raw-path.test.ts` asserts the two against each other on the
 * same shapes rather than testing each alone.
 *
 * `binds`/`reads` have no raw counterpart — they are computed during compilation — so there is nothing
 * to carry here and nothing missing.
 */
export const reverseRawPath = (path: PathPattern): PathPattern => {
  const nodes = [path.start, ...path.segments.map((s) => s.node)];
  const segments: Segment[] = [];

  for (let i = path.segments.length - 1; i >= 0; i--) {
    const seg = path.segments[i];

    segments.push({
      rel: { ...seg.rel, direction: FLIP_DIRECTION[seg.rel.direction] },
      node: nodes[i],
    });
  }

  return {
    start: nodes[nodes.length - 1],
    segments,
    ...(path.pathVar !== undefined ? { pathVar: path.pathVar } : {}),
    ...(path.selector !== undefined ? { selector: path.selector } : {}),
    ...(path.mode !== undefined ? { mode: path.mode } : {}),
  };
};

/**
 * Would the far end of this path be reached by a GENUINE INDEX SEEK that is narrower than the start?
 * (item 2104)
 *
 * **THIS IS NARROWER THAN `orient` ON PURPOSE, AND THE FIRST VERSION OF ITEM 2104's GATE WAS NOT.**
 * `orient` also reverses on LABEL-BUCKET SIZE alone — 4 Docs against 40 Users reverses with no index
 * anywhere — which is right for the matcher, whose cost is the same either way. It is WRONG as a reason
 * for `hop2Projection` to hand a query back: that rung's fused walk can beat the generic matcher even
 * from the larger end (items 1821/1822 measured 13.8x on `hop2distinct`), so a bucket-size difference
 * must not cost it the query.
 *
 * An INDEX SEEK is different in kind: `estimateSeedFrom` reports a REAL count for it rather than a
 * bucket size, and item 2103 measured the rung losing **59x** (25.56 ms against 0.43) by scanning when
 * such a seek was available on the far node. So this returns true ONLY for that case.
 */
export const farEndSeeksNarrower = (
  graph: Graph,
  pattern: CPath,
  binding: Binding,
  params: Params,
): boolean => {
  if (pattern.segments.length === 0 || pattern.segments.some((seg) => seg.rel.quantifier)) {
    return false;
  }

  const endNode = pattern.segments[pattern.segments.length - 1].node;

  // No graph work when the far node cannot be seeked at all — `orient`'s own first gate.
  if (!mightSeek(endNode)) {
    return false;
  }

  const endEst = estimateSeedFrom(graph, endNode, binding, params);

  if (!endEst.indexed) {
    /*
     * **THE TINY-BUCKET PRE-CHECK EXISTS SO THE COMMON CASE PAYS NOTHING, AND ITS ABSENCE WAS
     * MEASURED.** A first version computed the START estimate unconditionally and the rows this rung
     * serves got worse for no gain — `hop2startwhere` 3.63 → 4.45 ms, `hop2rows` 1.06x, `hop3sel` 1.08x.
     * `orient`'s own comment predicts exactly that: *"asking it after the estimates cost the
     * clause-`WHERE` shape item 172 had just fixed 2.00ms -> 2.33 … because where item 172
     * short-circuited this paid for two seed estimates."*
     *
     * A far bucket that is not TINY cannot be 64x smaller than any start worth reversing for, so it
     * returns here having asked nothing more. (With the pre-check, `hop2startwhere` measured 4.08 WITH
     * against 4.29 WITHOUT on an alternated round — the sign reversed, so it is noise.)
     */
    if (endEst.count > FAR_BUCKET_TINY) {
      return false;
    }

    return farBucketIsDecisive(
      endEst.count,
      estimateSeedFrom(graph, pattern.start, binding, params).count,
    );
  }

  return endEst.count < estimateSeedFrom(graph, pattern.start, binding, params).count;
};

/**
 * The far end is not INDEXED, but is its label bucket so much smaller that walking from the written
 * start is wrong anyway? (item 2293)
 *
 * **ITEM 2104 CONSIDERED BUCKET SIZE AND REJECTED IT, FOR A REASON THAT DOES NOT COVER EVERY
 * RATIO.** Its words: *"`orient` also reverses on LABEL-BUCKET SIZE ALONE — 4 Docs against 40 Users, no
 * index anywhere — which is right for the matcher and wrong as a reason for this rung to give up its
 * fused walk"*, which items 1821/1822 measured at **13.8x on `hop2distinct`**. Sound at 4-against-40,
 * a 10x ratio.
 *
 * **Not sound at 1-against-400,000.** Item 2289's authz list walked every user in a tenant whose far
 * end is a single document: **9.08 ms against 0.68 for the same 2,000 rows, growing without bound in the
 * population** — and a fused walk worth 13.8x cannot pay for an O(tenant) scan. So the bar is a RATIO:
 * far above item 2104's 10x case, far below the 400,000x this exists for.
 *
 * PURE FUNCTIONS because the choice is ANSWER-EQUIVALENT — both routes return the same rows in the
 * same order — so a mutation of a condition inline in the gate survives every differential test and only
 * these unit tests can see it (`perf-gate-needs-its-own-test`, items 1038/1044).
 */
export const FAR_BUCKET_DECISIVE = 64;

/**
 * Above this many far-end candidates the ratio question is not even asked (item 2293).
 *
 * COST, not correctness: it keeps the unindexed path from paying for a second seed estimate in the
 * common case where the far bucket is ordinary. A bucket larger than this would need a start of 64x it —
 * at least 65,536 candidates — before the ratio could fire.
 */
export const FAR_BUCKET_TINY = 1024;

export const farBucketIsDecisive = (endCount: number, startCount: number): boolean =>
  endCount > 0 && endCount * FAR_BUCKET_DECISIVE <= startCount;

/**
 * May a QUANTIFIED path be walked from its other end without changing anything observable (item 2821)?
 *
 * A single quantified segment matches the same multiset of paths read backwards — every path mode (WALK, TRAIL,
 * ACYCLIC, SIMPLE) is a property of the path's edge/node multiset, which reversal preserves — so the rows are the
 * same and only their order (unspecified) changes. What reversal WOULD change, and is therefore refused:
 *   - a relationship variable or a quantified unit (`((x)-[e]->(y)){n,m}`): both bind ORDERED lists per hop;
 *   - more than one segment, which would reorder a quantified hop against fixed ones;
 *   - a selector that dedups per one ENDPOINT — bare `ANY` keeps one path per far endpoint, so reading from the
 *     other end changes which endpoint it dedups on. Walk and the shortest selectors are per PAIR, symmetric.
 *
 * Why it matters: a selective FAR anchor on `MATCH (a)-[:T]->{1,2}(b WHERE b.uid = $k) RETURN a.k` enumerated every
 * 1-2 hop path from all 200,000 starts and filtered the end — 3.3 s a query — where seeding the far end is O(reach).
 */
const reversibleQuantified = (pattern: CPath): boolean => {
  if (pattern.segments.length !== 1) {
    return false;
  }

  const [seg] = pattern.segments;
  const { selector } = pattern;

  return (
    seg.unit === undefined &&
    seg.rel.variable === undefined &&
    (selector === undefined ||
      selector === 'walk' ||
      selector === 'anyShortest' ||
      selector === 'allShortest')
  );
};

export const orient = (graph: Graph, pattern: CPath, binding: Binding, params: Params): CPath => {
  // A condition that reads an element matched before its own fixes the direction (item 3778).
  if (pattern.segments.length === 0 || pattern.inOrder) {
    return pattern;
  }

  if (pattern.segments.some((s) => s.rel.quantifier) && !reversibleQuantified(pattern)) {
    return pattern;
  }

  const endNode = pattern.segments[pattern.segments.length - 1].node;
  const constrained = isConstrained(pattern.start, pattern.prefilter);

  // Decided with NO graph work: a label bucket may not outvote a constrained start, and a node
  // that cannot seek has nothing but a label bucket to offer. Checking this first matters —
  // asking it after the estimates cost the clause-`WHERE` shape item 172 had just fixed
  // 2.00ms -> 2.33 and the indexed-far-anchor shape 0.11 -> 0.13, both reproducible, because
  // where item 172 short-circuited this paid for two seed estimates.
  if (constrained && !mightSeek(endNode)) {
    return pattern;
  }

  const endEst = estimateSeedFrom(graph, endNode, binding, params);

  // The far end looks cheaper — but a LABEL-BUCKET number is not evidence against a CONSTRAINED
  // start. A start-side constraint (an inline anchor, an inline `WHERE`, or a lifted clause
  // `WHERE`) seeds far more narrowly than its label bucket, and `estimateSeedFrom` cannot say by
  // how much: an unindexed predicate contributes nothing. Reversing also demotes a seed
  // pre-filter to a post-filter, because it can only gate the side it names.
  //
  // So a label bucket may not outvote a constrained start; an INDEX SEEK still may, because that
  // number is real. Measured on a 20,000-user / 200-team / 2,000-resource authz shape, with the
  // pattern `(u:User)-[:MEMBER_OF]->(gr:Team)-[:VIEWER]->(r:Resource)`:
  //
  //   no constraint anywhere                                     3.63ms, 200,000 rows
  //   clause `WHERE u.name = $n`            87.87ms -> 2.00ms (audit item 172)
  //   inline `(u:User {name: $n})`          42.67ms -> see item 173
  //   inline start AND an INDEXED far anchor  0.12ms, and it must STAY there — reversing is
  //                                           right when the far end is a genuine seek
  //
  // The asymmetry is what justifies this without a selectivity estimate: staying put costs the
  // unfiltered plan's scan at worst, while reversing past a selective start expands the whole
  // far side instead of one seed.
  if (constrained && !endEst.indexed) {
    return pattern;
  }

  const startEst = estimateSeedFrom(graph, pattern.start, binding, params);

  return endEst.count < startEst.count ? reversePath(pattern) : pattern;
};

/** Whether `edge` passes a segment's per-hop predicate (inline props / WHERE). The
 *  edge variable is bound so the predicate can name it. `true` when the segment has no
 *  predicate. Lets the shortest BFS expand only over passing edges — a per-hop
 *  predicate is element-local, so the filtered graph is well-defined and BFS's
 *  discover-once shortest invariant still holds. Mirrors native
 *  `exec::varlen::edge_pred_ok`. */
export const edgePasses = (
  rel: CRel,
  edge: Edge,
  binding: Binding,
  params: Params,
  graph: Graph,
): boolean => {
  if (!hasPredicate(rel.pred)) {
    return true;
  }

  return satisfies(edge, rel.pred, withBinding(binding, rel.variable, edge), params, graph);
};

/**
 * `ANY SHORTEST` over a single quantified segment `(start)-[rel q]->(end)`: from
 * the already-matched `seed`, BFS out to one fewest-hop path per reachable
 * endpoint (a vertex is discovered once, keeping its first/shortest predecessor),
 * bind that {@link Path} to the path variable (if named), and yield.
 *
 * Determinism (so native == TS): endpoints are emitted in graph insertion order
 * — the mirror of native's ascending dense-vertex-id order. `q.max` bounds the
 * BFS depth; `q.min ≤ 1` is guaranteed by the parser.
 */
/**
 * The typed adjacency bucket a BFS can walk DIRECTLY, or `undefined` when `expand` must run (item 2149).
 *
 * The conditions are exactly `expand`'s own fast branch — a single-direction, `label`-kind
 * relationship — so a shape this declines is one that was already taking the generator. Used by BOTH
 * BFS walks (`ANY SHORTEST` and the all-predecessors variant behind `ALL SHORTEST`), which is why the
 * tests exercise each selector.
 */
const bfsBucket = (v: Vertex, rel: CRel): Iterable<Edge> | undefined => {
  const { label } = rel;

  if (rel.direction === 'both' || label?.kind !== 'label') {
    return undefined;
  }

  return (rel.direction === 'out' ? v.adjFrom : v.adjTo)?.get(label.name);
};

export const shortestWalk = function* (
  graph: Graph,
  pattern: CPath,
  seed: Vertex,
  binding: Binding,
  params: Params,
): Iterable<Binding> {
  const [{ rel, node: endNode }] = pattern.segments;
  const { min, max } = rel.quantifier!;
  /*
   * THE ENDPOINT LABEL WITH A VACUOUS ONE DROPPED, resolved ONCE PER CALL (item 1908). Both
   * shortest-path walks called `matchNode`, the convenience form that ALWAYS tests the label, where
   * `matchNodeLabelled` exists precisely so a caller that has already resolved the effective label
   * can skip it (items 1609/1623). Over a shape emitting one row per reachable PAIR that test runs
   * once per reached vertex per seed — 2,099,864 times on the 200,000-vertex fixture.
   *
   * PER CALL, NOT PER COMPILE: universality is a property of the GRAPH (item 1551), so a cached
   * plan cannot carry it. And hoisting matters as much as eliding — item 1609 measured
   * `effectiveLabel` called per ELEMENT at 1.32x WORSE on a graph where it can never elide.
   */
  const endLabelEff = effectiveLabel(graph, endNode.label);

  // BFS: shortest hop distance + predecessor (vertex, edge) for each vertex.
  const dist = new Map<string, number>([[seed.id, 0]]);
  const pred = new Map<string, { prev: Vertex; edge: Edge }>();
  // A live array iterator: vertices pushed during the walk are visited in turn,
  // giving a FIFO breadth-first order.
  const queue: Vertex[] = [seed];
  // The shortest cycle back to the seed (its first BFS re-arrival). The seed is
  // marked at distance 0 and never re-discovered, so a `+`/`{1,n}` path that
  // closes on it (`(a)-[]->+(a)`, or any endpoint reached via a cycle) would
  // otherwise be missed.
  let seedCycle: { dist: number; prev: Vertex; edge: Edge } | null = null;

  for (const v of queue) {
    const d = dist.get(v.id)!;

    if (max !== null && d >= max) {
      continue; // don't expand past the hop ceiling
    }

    /*
     * ITEM-2149-BFS-BUCKET: the typed bucket read DIRECTLY, with no `{ edge, node }` wrapper per edge.
     *
     * `expand` already reads this exact bucket (`(fwd ? v.adjFrom : v.adjTo)?.get(label.name)`), so
     * the saving is NOT a better adjacency lookup — it is the **object it yields**. A profile of
     * `ANY SHORTEST …{1,10}` put `expand` at **38.0% self** with the garbage collector at 2.9% beside
     * it, against `flatAdj`'s 17.3% on the all-paths arm, which walks a flat array instead.
     *
     * `bucket` is `undefined` for every shape `expand`'s fast branch declines (`direction: 'both'`,
     * a non-`label` relationship kind, a vertex with no edge of that type) and the generator runs as
     * before — so this adds a route, it does not replace one.
     */
    const bucket = bfsBucket(v, rel);

    for (const step of bucket ?? expand(graph, v, rel)) {
      /*
       * A PLAIN `if`, NOT a ternary pair: the generator hands over a `{ edge, node }` while the direct
       * bucket hands over the `Edge` alone, so the neighbour has to be DERIVED from the direction.
       * Nothing is allocated on either arm, which is the whole point of the route.
       */
      let edge: Edge;
      let nbr: Vertex;

      if (bucket === undefined) {
        ({ edge, node: nbr } = step as Step);
      } else {
        edge = step as Edge;
        nbr = rel.direction === 'out' ? edge.to : edge.from;
      }

      if (!edgePasses(rel, edge, binding, params, graph)) {
        continue; // filtered BFS: only expand over predicate-passing edges
      }

      if (nbr.id === seed.id && seedCycle === null) {
        seedCycle = { dist: d + 1, prev: v, edge };
      }

      if (!dist.has(nbr.id)) {
        dist.set(nbr.id, d + 1);
        pred.set(nbr.id, { prev: v, edge });
        queue.push(nbr);
      }
    }
  }

  // When `min ≥ 1` excludes the seed's zero-hop path but a cycle back to it fits
  // the hop ceiling, the seed is an endpoint at the shortest-cycle distance.
  // `min ≤ 1` is guaranteed, so this never double-emits a seed already at dist 0.
  const seedCycleEnd = min >= 1 && seedCycle !== null && (max === null || seedCycle.dist <= max);

  // THE DISCOVERED SET, NOT THE WHOLE GRAPH (item 1462). This loop used to be
  // `for (const end of graph.vertices)`, scanning EVERY vertex per seed to find the endpoints the
  // BFS had already found — so an all-sources `ANY SHORTEST` was O(V²). A depth-3 BFS at out-degree
  // 1 discovers ~3 vertices and then scanned 10,000, which is 10^8 iterations for the query and
  // measured **1295.16 ms against 32.38 — 40.0x at 10,000 vertices**, growing with V (3.0x at 2,000,
  // 7.1x at 5,000). The plain quantified spelling answers the SAME count in 2.23 ms.
  //
  // `queue` is already exactly the discovered set: it starts as `[seed]` and every newly discovered
  // vertex is pushed, so after the BFS loop it holds them all with no extra structure and no
  // `getVertexById` per endpoint. The seed is in it at distance 0, so the `isSeedCycle` / `d < min`
  // logic below applies to it unchanged.
  //
  // THIS CHANGES ROW ORDER, and that is legal — checked rather than assumed. The old comment said
  // "endpoints in insertion order (= native's dense-id order)" for determinism against native, which
  // is STRICTER than the contract: GQL row order without `ORDER BY` is unspecified, and
  // `differential-fuzz` compares rows as a MULTISET unless `totallyOrdered(q)` admits the query. What
  // must NOT change is WHICH path each endpoint gets, and that comes from `pred`, which the BFS fills
  // in discovery order and this does not touch.
  for (const end of queue) {
    const isSeedCycle = end.id === seed.id && seedCycleEnd;
    const d = dist.get(end.id);

    if (!isSeedCycle && (d === undefined || d < min)) {
      continue;
    }

    const matched = matchNodeLabelled(binding, endNode, end, params, graph, endLabelEff);

    if (!matched) {
      continue;
    }

    if (pattern.pathVar === undefined && !exposesGroups(pattern)) {
      yield matched;

      continue;
    }

    // Reconstruct the path from the predecessor tree — the shortest path seed…end,
    // or (for the seed-cycle endpoint) the path seed…prev closed by the cycle edge.
    const steps: { edge: Edge; vertex: Vertex }[] = [];
    let cur = isSeedCycle ? seedCycle!.prev : end;

    while (cur.id !== seed.id) {
      const step = pred.get(cur.id)!;
      steps.push({ edge: step.edge, vertex: cur });
      cur = step.prev;
    }

    steps.reverse();

    if (isSeedCycle) {
      steps.push({ edge: seedCycle!.edge, vertex: seed });
    }

    yield withWalk(matched, pattern, Path.fromSteps(seed, steps));
  }
};

// `ALL SHORTEST`: every fewest-hop path to each reachable end-matching vertex.
// Like `shortestWalk`, but records ALL shortest predecessors per vertex and
// enumerates the resulting shortest-path DAG (one row per path — ISO per-path
// multiplicity, even without a path variable). Determinism identical to
// `shortestWalk` plus per-endpoint paths in predecessor-recording order, so it
// stays byte-identical with the native `exec::varlen::enumerate_shortest_paths`, which
// walks the same predecessor DAG (reached from `exec::varlen::shortest_path`'s
// `ShortestSelector::All` arm).
export const allShortestWalk = function* (
  graph: Graph,
  pattern: CPath,
  seed: Vertex,
  binding: Binding,
  params: Params,
): Iterable<Binding> {
  const [{ rel, node: endNode }] = pattern.segments;
  const { min, max } = rel.quantifier!;
  /*
   * THE ENDPOINT LABEL WITH A VACUOUS ONE DROPPED, resolved ONCE PER CALL (item 1908). Both
   * shortest-path walks called `matchNode`, the convenience form that ALWAYS tests the label, where
   * `matchNodeLabelled` exists precisely so a caller that has already resolved the effective label
   * can skip it (items 1609/1623). Over a shape emitting one row per reachable PAIR that test runs
   * once per reached vertex per seed — 2,099,864 times on the 200,000-vertex fixture.
   *
   * PER CALL, NOT PER COMPILE: universality is a property of the GRAPH (item 1551), so a cached
   * plan cannot carry it. And hoisting matters as much as eliding — item 1609 measured
   * `effectiveLabel` called per ELEMENT at 1.32x WORSE on a graph where it can never elide.
   */
  const endLabelEff = effectiveLabel(graph, endNode.label);

  const dist = new Map<string, number>([[seed.id, 0]]);
  const preds = new Map<string, { prev: Vertex; edge: Edge }[]>();
  const queue: Vertex[] = [seed];
  let seedCycleDist: number | null = null;
  const seedCycles: { prev: Vertex; edge: Edge }[] = [];

  for (const v of queue) {
    const d = dist.get(v.id)!;

    if (max !== null && d >= max) {
      continue;
    }

    /*
     * ITEM-2149-BFS-BUCKET: the typed bucket read DIRECTLY, with no `{ edge, node }` wrapper per edge.
     *
     * `expand` already reads this exact bucket (`(fwd ? v.adjFrom : v.adjTo)?.get(label.name)`), so
     * the saving is NOT a better adjacency lookup — it is the **object it yields**. A profile of
     * `ANY SHORTEST …{1,10}` put `expand` at **38.0% self** with the garbage collector at 2.9% beside
     * it, against `flatAdj`'s 17.3% on the all-paths arm, which walks a flat array instead.
     *
     * `bucket` is `undefined` for every shape `expand`'s fast branch declines (`direction: 'both'`,
     * a non-`label` relationship kind, a vertex with no edge of that type) and the generator runs as
     * before — so this adds a route, it does not replace one.
     */
    const bucket = bfsBucket(v, rel);

    for (const step of bucket ?? expand(graph, v, rel)) {
      /*
       * A PLAIN `if`, NOT a ternary pair: the generator hands over a `{ edge, node }` while the direct
       * bucket hands over the `Edge` alone, so the neighbour has to be DERIVED from the direction.
       * Nothing is allocated on either arm, which is the whole point of the route.
       */
      let edge: Edge;
      let nbr: Vertex;

      if (bucket === undefined) {
        ({ edge, node: nbr } = step as Step);
      } else {
        edge = step as Edge;
        nbr = rel.direction === 'out' ? edge.to : edge.from;
      }

      if (!edgePasses(rel, edge, binding, params, graph)) {
        continue; // filtered BFS: only expand over predicate-passing edges
      }

      if (nbr.id === seed.id) {
        if (seedCycleDist === null) {
          seedCycleDist = d + 1;
          seedCycles.push({ prev: v, edge });
        } else if (seedCycleDist === d + 1) {
          seedCycles.push({ prev: v, edge });
        }
      }

      const dn = dist.get(nbr.id);

      if (dn === undefined) {
        dist.set(nbr.id, d + 1);
        preds.set(nbr.id, [{ prev: v, edge }]);
        queue.push(nbr);
      } else if (dn === d + 1) {
        preds.get(nbr.id)!.push({ prev: v, edge });
      }
    }
  }

  const seedCycleEnd = min >= 1 && seedCycleDist !== null && (max === null || seedCycleDist <= max);

  // Every shortest path seed…v as a forward `steps` array, via the preds DAG.
  const enumerate = (v: Vertex): { edge: Edge; vertex: Vertex }[][] => {
    if (v.id === seed.id) {
      return [[]];
    }

    const ps = preds.get(v.id);

    if (!ps) {
      return [];
    }

    const out: { edge: Edge; vertex: Vertex }[][] = [];

    for (const { prev, edge } of ps) {
      for (const sub of enumerate(prev)) {
        out.push([...sub, { edge, vertex: v }]);
      }
    }

    return out;
  };

  // THE DISCOVERED SET, for the reason item 1462 records on `shortestWalk` — `queue` holds exactly
  // the vertices the BFS reached, so scanning `graph.vertices` here made all-sources O(V²). Measured
  // on this walk before the change: **66.50 / 344.08 / 1379.81 ms at 2,000 / 5,000 / 10,000**, where
  // the already-fixed `ANY SHORTEST` read 8.42 / 10.47 / 20.05 for the same answer.
  for (const end of queue) {
    const isSeedCycle = end.id === seed.id && seedCycleEnd;
    const d = dist.get(end.id);

    if (!isSeedCycle && (d === undefined || d < min)) {
      continue;
    }

    const matched = matchNodeLabelled(binding, endNode, end, params, graph, endLabelEff);

    if (!matched) {
      continue;
    }

    let paths: { edge: Edge; vertex: Vertex }[][];

    if (isSeedCycle) {
      paths = [];

      for (const { prev, edge } of seedCycles) {
        for (const sub of enumerate(prev)) {
          paths.push([...sub, { edge, vertex: seed }]);
        }
      }
    } else {
      paths = enumerate(end);
    }

    for (const steps of paths) {
      yield pattern.pathVar === undefined && !exposesGroups(pattern)
        ? matched
        : withWalk(matched, pattern, Path.fromSteps(seed, steps));
    }
  }
};

/** Is a repetition of `unit` one hop and no condition of its own? Then the walk of `rel` alone is the unit's walk. */
const isOneHop = (unit: CUnit | undefined): boolean =>
  unit === undefined || (unitIsFlat(unit) && unit.elems.length === 1 && unit.where === undefined);

/** Does the one segment of a pattern under a selector bind group variables? */
const exposesGroups = ({ segments: [{ unit }] }: CPath): boolean =>
  unit !== undefined && unitExposes(unit);

/** Does the walk of `rel` alone give what a selector chooses from? */
const testsEndOnly = (pattern: CPath): boolean =>
  isOneHop(pattern.segments[0]?.unit) && !pattern.endReadsWalk;

/** The names that a walk of a one-hop repetition gives: its groups, and the path. */
const withWalk = (matched: Binding, pattern: CPath, path: Path): Binding => {
  const [{ unit }] = pattern.segments;
  const row =
    unit !== undefined && unitExposes(unit)
      ? bindGroupVarsFlat(matched, unit, path.vertices, path.edges)
      : matched;

  return pattern.pathVar === undefined ? row : withBinding(row, pattern.pathVar, path);
};

/**
 * Every walk of the one segment of a pattern under `ANY` or `SHORTEST k`. They walked `rel`, the repetition's first
 * hop, whatever the repetition was: its own `WHERE` was ignored, a second hop was never taken, and its variables were
 * null (item 3779).
 */
const selectorWalks = (
  graph: Graph,
  pattern: CPath,
  seed: Vertex,
  opts: { binding: Binding; params: Params; wantPath: boolean },
): Iterable<TrailEnd> => {
  const [{ rel, unit }] = pattern.segments;
  const mode = pattern.mode ?? 'trail';

  return unit === undefined || isOneHop(unit)
    ? trailEnds(graph, seed, rel, rel.quantifier!, { ...opts, mode })
    : trailEndsUnit(graph, seed, unit, rel.quantifier!, { ...opts, mode });
};

/** `binding` with the group variables of one of those walks. */
const withSelectedGroups = (binding: Binding, pattern: CPath, walk: TrailEnd): Binding => {
  const [{ unit }] = pattern.segments;

  if (unit === undefined || !unitExposes(unit)) {
    return binding;
  }

  return unitIsFlat(unit)
    ? bindGroupVarsFlat(binding, unit, walk.verts, walk.edges)
    : bindGroupVars(binding, unit, walk.steps);
};

/** A start-seeded path driver: yields each binding extending `binding` from `seed`. */
export type SeedDriver = (
  graph: Graph,
  pattern: CPath,
  seed: Vertex,
  binding: Binding,
  params: Params,
) => Iterable<Binding>;

/** Can a selector pattern reduce to a BFS driver? True when the single var-length
 * segment is a `*`/`+` (min ≤ 1) with no per-hop predicate — the shape the BFS
 * drivers are correct for.
 *
 * There is NO native counterpart to look for: the Rust engine enforces the same
 * condition at PARSE time instead — `gql::Parser::shortest_pattern` accepts only a
 * single var-length segment with `*`/`+` and rejects an inline `WHERE` or a bound
 * edge — so the shape can never reach its BFS driver unreduced and no runtime gate
 * is needed. (`bfs_reducible` xref:gone.) */
export const bfsReducible = (pattern: CPath): boolean => {
  const seg = pattern.segments.length === 1 ? pattern.segments[0] : undefined;
  const q = seg?.rel.quantifier;

  return q !== undefined && q.min <= 1 && !hasPredicate(seg!.rel.pred) && testsEndOnly(pattern);
};

/** Pick the start-seeded driver for a selector, or null for the walk / path-var
 * matcher (handled below). `ANY` and `SHORTEST 1 [GROUP]` reduce to the O(V+E)
 * BFS drivers when `bfsReducible` (a shortest path is a valid arbitrary /
 * 1-shortest path); otherwise they enumerate trails. Both engines route
 * identically, so the result stays byte-identical. */
export const pickSeedDriver = (pattern: CPath, selector: PathSelector): SeedDriver | null => {
  if (selector === 'anyShortest' || selector === 'allShortest') {
    const all = selector === 'allShortest';

    if (!testsEndOnly(pattern)) {
      const sel = { k: 1, group: all };

      return (graph, pat, seed, binding, params) =>
        shortestKWalk(graph, pat, seed, binding, params, sel);
    }

    return all ? allShortestWalk : shortestWalk;
  }

  if (selector === 'any') {
    return bfsReducible(pattern) ? shortestWalk : anyWalk;
  }

  if (typeof selector === 'object' && selector.kind === 'shortestK') {
    if (selector.k === 1 && bfsReducible(pattern)) {
      return selector.group ? allShortestWalk : shortestWalk;
    }

    const sel = selector;

    return (graph, pat, seed, binding, params) =>
      shortestKWalk(graph, pat, seed, binding, params, sel);
  }

  return null;
};

/** Yield every binding that extends `binding` by matching `pattern`. */
/**
 * How many seeds a seed filter may reject NOTHING from before it gives up.
 *
 * The filter costs one predicate evaluation per start vertex and saves expanding the vertices
 * it rejects, so a predicate that rejects nothing is pure overhead — measured at 6-8% on a
 * degree-1 fixture where `WHERE a.j = 1` holds for every vertex (1.057x and 1.077x, both
 * after-readings above the before, so not noise). One that has rejected nothing in this many
 * tries is not going to start paying for itself, and the clause `WHERE` is still the authority,
 * so giving up changes no answer.
 */
const PREFILTER_GIVE_UP = 512;

/**
 * Item 3349: after giving up, ONE seed in this many is still evaluated, and a rejection RE-ARMS the filter for every
 * later seed. The first 512 seeds are not a sample: a label bucket iterates in insertion order, and data inserted in
 * key order (ids, timestamps) passes a range filter for a long contiguous run, then fails it for the rest. Giving up
 * for good on that run expanded every later seed and post-filtered it: `MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE
 * a.n < 3000 RETURN c.n` read 945 ms against 31 for the element-WHERE spelling, at 200,000 nodes, while `a.n < 1500`
 * (a rejection inside the first 512) read 25. A probe costs 1/64 of the evaluations the give-up saved.
 */
const PREFILTER_PROBE = 64;

/**
 * Item 3349: does the seed filter SKIP its evaluation of the `seen`-th seed (1-based), having rejected `rejected` so far?
 * Never before the give-up point or once anything was rejected; past it, every seed but one probe per
 * `PREFILTER_PROBE`. EXPORTED for its own test: the gate is answer-neutral, so only its arithmetic can be pinned.
 */
export const prefilterSkips = (seen: number, rejected: number): boolean =>
  rejected === 0 && seen > PREFILTER_GIVE_UP && (seen - PREFILTER_GIVE_UP) % PREFILTER_PROBE !== 0;

/**
 * Item 3645: once per `matchPattern` call, whether the pattern is NODE-ONLY with no path variable (its seeded binding is
 * the whole match), and otherwise the walk's `effectiveLabels`. Module scope for `matchPattern`'s complexity gate.
 */
const walkPlanOf = (
  graph: Graph,
  path: CPath,
): {
  readonly nodeOnly: boolean;
  readonly labels: readonly (LabelExpr | undefined)[] | undefined;
} => {
  if (path.pathVar !== undefined) {
    return { nodeOnly: false, labels: undefined };
  }

  return path.segments.length === 0
    ? { nodeOnly: true, labels: undefined }
    : { nodeOnly: false, labels: effectiveLabels(graph, path) };
};

/**
 * The pattern's fault-swallowing seed filter as a per-walk predicate, or `undefined` when there
 * is nothing to apply.
 *
 * `undefined` when the pattern carries no filter, or when the walk seeds from an end the filter
 * was not lifted for — `orient` can flip which end that is, and the predicate is only valid
 * against the end it names.
 *
 * Only a CLEAN non-TRUE rejects a seed. A fault KEEPS it: see `seedPrefilter` in `executor.ts`
 * for why that is the whole design, not a convenience. The clause `WHERE` still decides every
 * row that gets through, which is what makes both the rejection and the give-up answer-neutral.
 */
const seedGate = (
  pattern: CPath,
  oriented: CPath,
  params: Params,
  graph: Graph,
): ((seeded: Binding) => boolean) | undefined => {
  const { prefilter } = pattern;

  if (prefilter === undefined || oriented.start.variable !== prefilter.var) {
    return undefined;
  }

  const { pred } = prefilter;
  let seen = 0;
  let rejected = 0;

  return (seeded: Binding): boolean => {
    seen += 1;

    // Given up: every later seed passes without an evaluation, except one probe per `PREFILTER_PROBE` (item 3349).
    if (prefilterSkips(seen, rejected)) {
      return true;
    }

    try {
      if (asTruth(pred({ binding: seeded, params, graph })) === true) {
        return true;
      }
    } catch {
      // Not this filter's business: the clause `WHERE` raises it per row, or the vertex has
      // no rows and nothing raises — which is the behaviour being preserved.
      return true;
    }

    rejected += 1;

    return false;
  };
};

export const matchPattern = function* (
  graph: Graph,
  pattern: CPath,
  binding: Binding,
  params: Params,
): Iterable<Binding> {
  const selector = pattern.selector ?? 'walk';

  // Selectors that seed from the START and yield via a dedicated driver (a BFS
  // one or the trail enumerator). `ANY`/`SHORTEST 1 [GROUP]` reduce to the BFS
  // drivers when the segment is shortest-shaped — see `pickSeedDriver`.
  const seedDriver = pickSeedDriver(pattern, selector);

  if (seedDriver) {
    // THE SHORTEST SELECTORS MAY SEED FROM THE FAR END (item 2822). They keep one path (or every shortest one)
    // per endpoint PAIR, and a shortest path read backwards is a shortest path between the same pair, so
    // `orient` — which only reverses what `reversibleQuantified` admits (no path or relationship variable to
    // expose WHICH path) — is answer-preserving here. Bare `ANY` (per ONE endpoint) and `SHORTEST k` are not
    // per-pair-symmetric and keep the written start. A far anchor read 210 ms at 20,000 vertices, seeded from
    // every start.
    const path =
      pattern.pathVar === undefined && (selector === 'anyShortest' || selector === 'allShortest')
        ? orient(graph, pattern, binding, params)
        : pattern;
    const seeds: Iterable<Vertex> =
      path.start.variable && binding.has(path.start.variable)
        ? boundStart(binding, path.start.variable)
        : seedVertices(graph, path.start, binding, params);

    const gate = seedGate(pattern, path, params, graph);

    // REJECT BEFORE `matchNode` ALLOCATES (item 631). `matchNode` builds the new binding with
    // `withBinding` — a fresh `Map` — BEFORE testing the predicate, so a selective predicate
    // over a scan allocated one per CANDIDATE and threw nearly all of them away: instrumented
    // over `MATCH (u:User) WHERE u.name = $n` at 20,000 nodes, 20,000 bindings for 1 row.
    //
    // The check sits HERE rather than inside `matchNode` because `matchNode` has ten call
    // sites and is itself hot: putting it there cost a predicate that cannot use it 0.86x,
    // reproducibly, by growing the function. Here it is paid only by the loop that scans.
    const pre = path.start.pred;
    const preFilter = pre.eqProps !== undefined || pre.cmpProps !== undefined;

    for (const seed of seeds) {
      if (preFilter && rejectedByElementDirect(seed, pre, binding, params, graph)) {
        continue;
      }

      const seeded = matchNode(binding, path.start, seed, params, graph);

      if (seeded && (gate === undefined || gate(seeded))) {
        yield* seedDriver(graph, path, seed, seeded, params);
      }
    }

    return;
  }

  // Seed from whichever end is more selective, then walk from there — EXCEPT when a
  // path variable is bound. `orient` flips a fixed-length pattern to seed from the
  // selective end, which would reverse the walk; a named path must be materialized in
  // the query's declared direction (byte-identical to native), so seed from the start.
  const path = pattern.pathVar !== undefined ? pattern : orient(graph, pattern, binding, params);

  // Reuse an already-bound vertex if the start variable is known, otherwise
  // seed from an indexed constraint or a label-narrowed scan.
  const seeds: Iterable<Vertex> =
    path.start.variable && binding.has(path.start.variable)
      ? boundStart(binding, path.start.variable)
      : seedVertices(graph, path.start, binding, params);

  const gate = seedGate(pattern, path, params, graph);

  // The same pre-filter as the seed-driver loop above; see the comment there.
  const pre = path.start.pred;
  const preFilter = pre.eqProps !== undefined || pre.cmpProps !== undefined;
  // Item 3645: a NODE-ONLY pattern with no path variable yields the seeded binding itself, which is all `walkSegments`
  // does at `index >= segments.length` without a `pathAcc`. The walk's per-seed frame (a generator, its cursor object
  // and a fresh `effectiveLabels` array) is skipped, and for any other pattern the labels are computed ONCE here: they
  // depend only on the graph and the pattern. Census cEg1 `MATCH (n:P) WITH n, abs(1) AS one RETURN …` paid all three
  // per vertex on the general path.
  const { nodeOnly, labels } = walkPlanOf(graph, path);

  for (const seed of seeds) {
    if (preFilter && rejectedByElementDirect(seed, pre, binding, params, graph)) {
      continue;
    }

    const seeded = matchNode(binding, path.start, seed, params, graph);

    if (seeded && (gate === undefined || gate(seeded))) {
      // A bound path variable over a single quantified segment binds each walk as a
      // Path (`allWalk`); over a fixed-length pattern the walk itself is the path, so
      // `walkSegments` accumulates its steps (`pathAcc`) and binds the Path at the end.
      // Otherwise the plain endpoint walk.
      // A SINGLE QUANTIFIED SEGMENT IS NOT THE SAME AS A SINGLE-HOP ONE (item 1240).
      // `allWalk` walks ONE hop per repetition, so it is right only for `(a)-[:R]->{m,n}(b)`.
      // A multi-element unit — `((x)-[:R]->(m)<-[:R]-(y)){1,2}` — is ALSO one segment, with
      // `unitRest` carrying the hops beyond the first, and a nested subpath is one segment too
      // (`nested`), as is a unit whose first hop has its own quantifier (`innerQ`). Sending any of
      // those to `allWalk` walked a single hop and stopped: items 1236/1237 measured the result as
      // the endpoint being the unit's MIDDLE node, the group's lists coming back null, and the
      // same three rows under WALK and TRAIL — one wrong branch, three symptoms.
      //
      // The no-path case has always used `walkSegments`, which handles the unit correctly (both
      // engines agree on the rows when no path is bound), so the fix is to let the bound-path case
      // take the same walker with its `pathAcc`.
      // The fields to test are the COMPILED ones: a `CSegment` is `{ rel, node, unit? }`, and a
      // quantified GROUP compiles to a segment carrying a `CUnit` whose `elems` are hops or nested
      // `sub`s. (The AST's `unitRest`/`nested`/`innerQ` do not survive compilation — reaching for
      // them was the first attempt here and does not typecheck.)
      const [seg] = path.segments;
      const unit = seg?.unit;
      // A FLAT SINGLE-HOP UNIT KEEPS `allWalk` (item 1240's boundary, kept deliberately at
      // item 1241). Routing every group to `walkSegments` also fixes the group-variable bug
      // below, and was measured at 1.19x on `MATCH p = ((x)-[:KNOWS]->(m)){1,2} RETURN
      // path_length(p)` — a shape whose answer was ALREADY CORRECT. So the binding is fixed
      // inside `allWalk` instead, which costs nothing.
      // Nor does `allWalk` test a repetition's own `WHERE`, which was ignored in a named path (item 3779).
      const singleHopUnit = isOneHop(unit);
      const singleVarlen =
        path.segments.length === 1 && seg?.rel.quantifier !== undefined && singleHopUnit;

      if (path.pathVar !== undefined && singleVarlen) {
        yield* allWalk(graph, path, seed, seeded, params);
      } else if (path.pathVar !== undefined) {
        yield* walkSegments(graph, path, seed, seeded, params, {
          index: 0,
          pathAcc: { origin: seed, steps: [] },
        });
      } else if (nodeOnly) {
        yield seeded;
      } else {
        yield* walkSegments(graph, path, seed, seeded, params, { index: 0, labels });
      }
    }
  }
};

/** Bind the endpoint node and (if named) the walk as a Path, yielding the row.
 * Shared by every trail-enumerating selector (bare `ALL`, `ANY`, `SHORTEST k`). */
export const bindEndAndPath = (
  graph: Graph,
  pattern: CPath,
  walk: TrailEnd,
  binding: Binding,
  params: Params,
): Binding | null => {
  const [{ node: endNode }] = pattern.segments;
  const matched = matchNode(binding, endNode, walk.end, params, graph);

  if (!matched) {
    return null;
  }

  if (pattern.pathVar === undefined) {
    return matched;
  }

  // Item 3324: the walk's own arrays ARE the path — `verts` (start first) and `edges`, both built fresh per yield by
  // every producer (`walkOfFrames`, `trailEndsUnit`) and never mutated after. Mapping them into `{edge, vertex}` steps
  // for `Path.fromSteps` to map back into two new arrays allocated four arrays' and n objects' worth per row.
  return withBinding(matched, pattern.pathVar, new Path(walk.verts, walk.edges));
};

// Bare path binding over a single quantified segment (`p = (a)-[:R]->{m,n}(b)`):
// enumerate every walk under the pattern's mode and bind each as a Path value.
// Mirrors native `exec::varlen::var_length`, the quantified-hop enumerator.
export const allWalk = function* (
  graph: Graph,
  pattern: CPath,
  seed: Vertex,
  binding: Binding,
  params: Params,
): Iterable<Binding> {
  const [{ rel, unit }] = pattern.segments;

  for (const walk of trailEnds(graph, seed, rel, rel.quantifier!, {
    mode: pattern.mode ?? 'trail',
    binding,
    params,
    wantPath: true,
  })) {
    // THE UNIT'S GROUP VARIABLES, which this walker used to drop (item 1241).
    // `bindEndAndPath` binds the endpoint and the Path and nothing else, so
    // `MATCH p = ((x)-[:KNOWS]->(m)){1,2} RETURN size(x)` answered NULL where native answered 1 —
    // a silent wrong answer on a FLAT group, which item 1240's fix did not reach because a flat
    // unit still routes here. The same two lines every other walk site uses; only the FLAT branch
    // is needed, because the caller's guard sends a non-flat unit to `walkSegments`.
    const withGroups =
      unit && unitExposes(unit) && unitIsFlat(unit)
        ? bindGroupVarsFlat(binding, unit, walk.verts, walk.edges)
        : binding;
    const row = bindEndAndPath(graph, pattern, walk, withGroups, params);

    if (row) {
      yield row;
    }
  }
};

// Bare `ANY`: one arbitrary path per endpoint — the first walk that reaches each
// distinct endpoint in trail-discovery order. Byte-identical because that order
// is. The native entry point is `gql::Parser::parse_bare_selector`, which returns
// `Some(true)` for a bare `ANY`; both engines answer 9 where enumerate-all answers 10
// on a two-route fixture (item 614 measured it, after a path-graph fixture where the
// two counts coincided at 6 and could not tell them apart).
export const anyWalk = function* (
  graph: Graph,
  pattern: CPath,
  seed: Vertex,
  binding: Binding,
  params: Params,
): Iterable<Binding> {
  const seen = new Set<Vertex>();
  const wantPath = pattern.pathVar !== undefined || exposesGroups(pattern);

  for (const walk of selectorWalks(graph, pattern, seed, { binding, params, wantPath })) {
    // First witness per endpoint only (the endpoint match is per-vertex, but for `endReadsWalk`).
    if (seen.has(walk.end)) {
      continue;
    }

    if (!pattern.endReadsWalk) {
      seen.add(walk.end);
    }

    const row = bindEndAndPath(
      graph,
      pattern,
      walk,
      withSelectedGroups(binding, pattern, walk),
      params,
    );

    if (row) {
      seen.add(walk.end);

      yield row;
    }
  }
};

// `SHORTEST k [GROUP]`: enumerate every trail, group by endpoint, order each
// endpoint's paths by (length, discovery), then keep the first `k` (plain) or
// every path in the `k` smallest distinct-length groups (`group`). Mirrors native
// `shortest_k_walk`.
export const shortestKWalk = function* (
  graph: Graph,
  pattern: CPath,
  seed: Vertex,
  binding: Binding,
  params: Params,
  sel: { k: number; group: boolean },
): Iterable<Binding> {
  const { k, group } = sel;

  // endpoint -> its trails as { walk, len }, in discovery order.
  const perEnd = new Map<Vertex, { walk: TrailEnd; len: number }[]>();
  // Every walk from this seed is HELD until the k shortest per end are known, so the row cap
  // applies here (item 3720, owner ruling Q9: the row cap where rows are actually held). Per seed,
  // as native's `SHORTEST k` counts it; `trailEnds` counts the hops.
  let held = 0;
  const cap = graph.limits.trailRows;

  for (const walk of selectorWalks(graph, pattern, seed, { binding, params, wantPath: true })) {
    held += 1;

    if (held > cap) {
      throw new LenkeError(
        'Shortest-path trail enumeration exceeded the trail row limit; add a tighter bound',
        { code: ErrorCode.ResourceExhausted },
      );
    }

    if (
      pattern.endReadsWalk &&
      !bindEndAndPath(graph, pattern, walk, withSelectedGroups(binding, pattern, walk), params)
    ) {
      continue;
    }

    const bucket = perEnd.get(walk.end);
    const entry = { walk, len: walk.edges.length };

    if (bucket) {
      bucket.push(entry);
    } else {
      perEnd.set(walk.end, [entry]);
    }
  }

  // Endpoints in graph (insertion/index) order — mirrors native `ends.sort_unstable()`
  // (native ids are the insertion index), the same ordering `allShortestWalk` uses.
  // `perEnd` is keyed by VERTEX, so its keys are exactly the reached endpoints — no scan of the whole
  // graph and no lookup per endpoint. Same O(V²) as item 1462 fixed on `shortestWalk`: measured here
  // at **60.55 / 156.19 / 605.67 ms at 2,000 / 5,000 / 10,000** before the change. The `!paths` guard
  // below is now vacuous and kept only because a `Map` iteration contract is a weaker thing to rely
  // on than an explicit check.
  for (const end of perEnd.keys()) {
    const paths = perEnd.get(end);

    if (!paths) {
      continue;
    }

    // Stable sort by length → shortest first, discovery order within a length.
    paths.sort((a, b) => a.len - b.len);

    let selected: typeof paths;

    if (group) {
      // The k smallest distinct lengths (paths are length-sorted, so equal lengths
      // are contiguous); keep every path at or below the kth.
      const distinct: number[] = [];

      for (const p of paths) {
        if (distinct[distinct.length - 1] !== p.len) {
          distinct.push(p.len);
        }
      }

      const cutoff = distinct.slice(0, k).at(-1);
      selected = cutoff === undefined ? [] : paths.filter((p) => p.len <= cutoff);
    } else {
      selected = paths.slice(0, k);
    }

    for (const { walk } of selected) {
      const groups = withSelectedGroups(binding, pattern, walk);
      const row = bindEndAndPath(graph, pattern, walk, groups, params);

      if (row) {
        yield row;
      }
    }
  }
};

/** Recursively extend a binding across the remaining segments of a pattern. */
/** Bind a repetition unit's GROUP variables to the walk's per-repetition value
 *  lists. For a `k`-hop unit repeated `reps` times: each node position `p` (0..=k;
 *  the unit source then each hop's target) and each edge position (each hop's edge)
 *  is exposed as the LIST of that position's value across every repetition
 *  (`verts[rep*k + p]` / `edges[rep*k + p]`). A one-hop unit (`k = 1`) collapses to
 *  `x = verts[..last]`, `y = verts[1..]`, `e = edges`. Mirrors native
 *  `exec::nested::bind_nested`. */

/** One graph-consuming hop of a matched trail, tagged with its position in the (possibly
 *  nested) repetition pattern. `levels` is the cursor stack outer→inner: one `[rep,
 *  elemAfter]` per active unit, where `elemAfter` is the element the hop advanced PAST
 *  (so the hop's own element is `elemAfter - 1`). Mirrors native `StepRec`. */
export type StepRec = {
  levels: readonly [number, number][];
  source: Vertex;
  edge: Edge;
  target: Vertex;
};

/** Place `val` at `root[idx[0]][idx[1]]…`, growing intermediate lists as needed, and
 *  return the new root. An EMPTY `idx` yields the value itself (a SCALAR — the per-rep
 *  `WHERE` view of an outer-unit variable); a `d`-element tuple nests `d` levels deep.
 *  Mirrors native `Nest` (empty index → `Leaf`). */
export const nestInsert = (root: unknown, idx: readonly number[], val: unknown): unknown => {
  if (idx.length === 0) {
    return val;
  }

  const arr: unknown[] = Array.isArray(root) ? root : [];
  let cur = arr;

  for (let d = 0; d < idx.length - 1; d += 1) {
    const i = idx[d];

    while (cur.length <= i) {
      cur.push([]);
    }

    if (!Array.isArray(cur[i])) {
      cur[i] = [];
    }

    cur = cur[i] as unknown[];
  }

  const last = idx[idx.length - 1];

  while (cur.length <= last) {
    cur.push([]);
  }

  cur[last] = val;

  return arr;
};

/** Assemble one unit's group variables from the structured walk. `treePath` is the
 *  `Sub`-element indices from the top unit down to THIS unit, so `depth = treePath.length`
 *  is its nesting depth (0 = top). A variable is indexed by the rep counters of levels
 *  `0..=depth` — enclosing quantifiers are the outer list dimensions, this unit's own rep
 *  the innermost. Reproduces the old k-stride binding for a flat unit; recurses into each
 *  `Sub`. Mirrors native `exec::nested::bind_nested`. */
export const bindUnit = (
  next: Map<string, unknown>,
  unit: CUnit,
  treePath: readonly number[],
  keyStart: number,
  steps: readonly StepRec[],
): void => {
  const depth = treePath.length;
  const key = (s: StepRec): number[] => s.levels.slice(keyStart, depth + 1).map(([r]) => r);
  const within = (s: StepRec): boolean =>
    s.levels.length > depth && treePath.every((e, j) => s.levels[j][1] === e);

  // `startVar` = each rep-instance's source = its FIRST hop's source (which may sit
  // inside a leading `Sub`, hence `within`, not just direct hops).
  if (unit.startVar !== undefined) {
    let root: unknown = [];
    const seen = new Set<string>();

    for (const s of steps) {
      if (within(s)) {
        const k = key(s);
        const kk = k.join(',');

        if (!seen.has(kk)) {
          seen.add(kk);
          root = nestInsert(root, k, s.source);
        }
      }
    }

    next.set(unit.startVar, root);
  }

  unit.elems.forEach((el, e) => {
    if ('hop' in el) {
      const direct = (s: StepRec): boolean =>
        within(s) && s.levels.length === depth + 1 && s.levels[depth][1] === e + 1;

      if (el.hop.targetVar !== undefined) {
        let root: unknown = [];

        for (const s of steps) {
          if (direct(s)) {
            root = nestInsert(root, key(s), s.target);
          }
        }

        next.set(el.hop.targetVar, root);
      }

      if (el.hop.rel.variable !== undefined) {
        let root: unknown = [];

        for (const s of steps) {
          if (direct(s)) {
            root = nestInsert(root, key(s), s.edge);
          }
        }

        next.set(el.hop.rel.variable, root);
      }
    } else {
      // A `Sub`'s landing = its LAST inner hop's target, per rep-instance (inner steps
      // keep this unit's `elem` pinned at `e`).
      if (el.sub.targetVar !== undefined) {
        const last = new Map<string, { k: number[]; target: Vertex }>();

        for (const s of steps) {
          if (within(s) && s.levels.length > depth + 1 && s.levels[depth][1] === e) {
            const k = key(s);
            last.set(k.join(','), { k, target: s.target });
          }
        }

        let root: unknown = [];

        for (const { k, target } of last.values()) {
          root = nestInsert(root, k, target);
        }

        next.set(el.sub.targetVar, root);
      }

      bindUnit(next, el.sub.unit, [...treePath, e], keyStart, steps);
    }
  });
};

/** The vertex a pattern starts at when its name is bound already: none when an `OPTIONAL MATCH` left it null. */
const boundStart = (binding: Binding, name: string): readonly Vertex[] => {
  const start = binding.get(name);

  return isVertex(start) ? [start] : [];
};

/** The HOT-path binder for a FLAT (all-hop) unit: the walk is `r` reps of a fixed `k`-hop
 *  unit, so the node var at position `p` is `verts[rep·k + p]` and the edge var is
 *  `edges[rep·k + p]`. A direct stride over two flat arrays — no per-hop `StepRec`
 *  allocation (that generality is only needed for nesting). Byte-identical to the
 *  structured binder on a flat unit. Mirrors native `exec::nested::push_group_cols`, which
 *  takes the same flat `node_stack`/`edge_stack`/`k` stride. */
export const bindGroupVarsFlat = (
  binding: Binding,
  unit: CUnit,
  verts: readonly Vertex[],
  edges: readonly Edge[],
): Binding => {
  const next = new Map(binding);
  const k = unit.elems.length;
  const reps = k === 0 ? 0 : Math.floor(edges.length / k);

  for (let p = 0; p <= k; p += 1) {
    let varName = unit.startVar;

    if (p > 0) {
      const el = unit.elems[p - 1];
      varName = 'hop' in el ? el.hop.targetVar : undefined;
    }

    if (varName !== undefined) {
      const list: Vertex[] = [];

      for (let rep = 0; rep < reps; rep += 1) {
        list.push(verts[rep * k + p]);
      }

      next.set(varName, list);
    }
  }

  for (let p = 0; p < k; p += 1) {
    const el = unit.elems[p];
    const varName = 'hop' in el ? el.hop.rel.variable : undefined;

    if (varName !== undefined) {
      const list: Edge[] = [];

      for (let rep = 0; rep < reps; rep += 1) {
        list.push(edges[rep * k + p]);
      }

      next.set(varName, list);
    }
  }

  return next;
};

/** Expose a quantified subpath's inner variables as GROUP variables from the structured
 *  walk (the GENERAL path, for NESTED units) — each a (possibly nested) list, one level
 *  per enclosing quantifier. A flat unit takes {@link bindGroupVarsFlat} instead. Mirrors
 *  native `exec::nested::bind_nested`. */
export const bindGroupVars = (
  binding: Binding,
  unit: CUnit,
  steps: readonly StepRec[],
): Binding => {
  const next = new Map(binding);
  bindUnit(next, unit, [], 0, steps);

  return next;
};

/** Bind ONE outer rep's variables for the per-repetition `WHERE` (`steps` already filtered
 *  to that rep). `keyStart = 1` drops the outer-rep index, so an outer-unit variable
 *  collapses to a SCALAR and a variable inside a `Sub` becomes a LIST over the inner reps —
 *  the per-rep view the predicate sees (`size(e)`, `x[0]`, …). Mirrors native
 *  `exec::nested::bind_nested`, called per completing repetition. */
export const bindGroupVarsPerRep = (
  binding: Binding,
  unit: CUnit,
  steps: readonly StepRec[],
): Binding => {
  const next = new Map(binding);
  bindUnit(next, unit, [], 1, steps);

  return next;
};

/** Evaluate a unit's per-repetition `WHERE` at an OUTER-rep completion. `repSteps` are the
 *  completing rep's hops; bind the unit's variables to their per-rep values — a direct
 *  variable is a SCALAR, a variable inside a nested `Sub` is a LIST over the inner reps
 *  (`bindGroupVarsPerRep`) — then test the predicate. Mirrors native
 *  `exec::nested::rep_ok`; the FLAT twin is `exec::varlen::rep_pred_ok`. */
export const unitWherePasses = (unit: CUnit, repSteps: readonly StepRec[], env: EvalEnv): boolean =>
  unitWherePassesAt(unit, repSteps, env, [], 1);

/**
 * `unitWherePasses` at an arbitrary nesting DEPTH — the form an INNER unit's own per-repetition
 * `WHERE` needs (audit item 253).
 *
 * `bindUnit` already takes exactly the two parameters that locate a unit in the step tree:
 * `treePath`, the elem index at each enclosing level, and `keyStart`, the level at which this
 * unit's own reps begin. `bindGroupVarsPerRep` is its depth-0 case (`[]`, `1`), so an inner unit
 * at depth `d` is `(treePath, d + 1)` and nothing new has to be built.
 */
export const unitWherePassesAt = (
  unit: CUnit,
  repSteps: readonly StepRec[],
  env: EvalEnv,
  treePath: readonly number[],
  keyStart: number,
): boolean => {
  if (unit.where === undefined) {
    return true;
  }

  const wb = new Map(env.binding);

  bindUnit(wb, unit, treePath, keyStart, repSteps);

  return asTruth(unit.where({ ...env, binding: wb })) === true;
};

/** The mark a hop claims under `mode`: its edge (TRAIL) / its target vertex (SIMPLE,
 *  ACYCLIC), or nothing (WALK, or a SIMPLE close back on the seed). */
export const hopMark = (
  mode: PathMode,
  isClose: boolean,
  edge: Edge,
  nbr: Vertex,
): Edge | Vertex | null => {
  if (isClose || mode === 'walk') {
    return null;
  }

  return mode === 'trail' ? edge : nbr;
};

/** Whether this hop repeats an already-marked element under `mode` (edge for TRAIL,
 *  target vertex for SIMPLE/ACYCLIC) — the per-hop restrictor. */
export const hopCollides = (
  mode: PathMode,
  marks: ReadonlySet<Edge | Vertex>,
  edge: Edge,
  nbr: Vertex,
): boolean => {
  if (mode === 'trail') {
    return marks.has(edge);
  }

  if (mode === 'simple' || mode === 'acyclic') {
    return marks.has(nbr);
  }

  return false;
};

// Stable ids for the epsilon-cycle visited-set in `resolve` (a min-0 nested unit can
// loop through the same position without consuming an edge).
export const unitIdMap = new WeakMap<object, number>();
let unitIdNext = 0;
export const unitId = (u: CUnit): number => {
  let id = unitIdMap.get(u);

  if (id === undefined) {
    id = unitIdNext;
    unitIdNext += 1;
    unitIdMap.set(u, id);
  }

  return id;
};

// A loop cursor + a pattern position (a cursor stack, innermost last). TS keeps the
// simple `Cursor[]` form (the native engine's `Flat`/`Deep` split is a hot-path
// optimization; this is the reference impl).
export type Cursor = { unit: CUnit; min: number; max: number | null; rep: number; elem: number };
export type HopMove = { rel: CRel; after: Cursor[] };

/** Follow epsilon moves (enter a sub / close a nested unit / repeat) from `start`,
 *  collecting whether the TOP unit accepts here (`emit`), whether an OUTER rep just
 *  completed (`completedOuter` — the top unit reached its end, the per-rep `WHERE` hook,
 *  true even below `min`), and every graph-consuming hop reachable. A visited set breaks
 *  min-0 epsilon cycles. Mirrors native `resolve`. */
export const resolve = (
  start: Cursor[],
  /**
   * An INNER unit's own per-repetition `WHERE`, consulted at the moment that unit's rep
   * completes (audit item 253). `false` means the rep is rejected, and NEITHER continuation is
   * created: not the `close` that leaves the unit, nor the `again` that starts another rep —
   * the failed rep is on the path either way.
   *
   * It lives here rather than in the caller because `resolve` merges every branch into ONE
   * `moves` list and one `emit` flag, so "prune the branch that went through this inner
   * completion" is not expressible afterwards. Gating inside the closure keeps provenance
   * implicit.
   *
   * The OUTERMOST unit (`p.length === 1`) is NOT gated here — the caller already checks it at
   * `completedOuter`, where it can also suppress the emit. Double-applying would be harmless
   * but the caller's version additionally filters `nextMoves`, so it stays the one authority.
   */
  gate?: (unit: CUnit, rep: number, depth: number, treePath: readonly number[]) => boolean,
): { emit: boolean; completedOuter: boolean; moves: HopMove[] } => {
  let emit = false;
  let completedOuter = false;
  const moves: HopMove[] = [];
  const work: Cursor[][] = [start];
  const seen = new Set<string>();

  while (work.length > 0) {
    const p = work.pop()!;
    const key = p.map((c) => `${unitId(c.unit)}:${c.rep}:${c.elem}`).join(';');

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    const top = p[p.length - 1];

    if (top.elem < top.unit.elems.length) {
      const el = top.unit.elems[top.elem];

      if ('hop' in el) {
        const after = p.map((c) => ({ ...c }));
        after[after.length - 1].elem += 1;
        moves.push({ rel: el.hop.rel, after });
      } else {
        const enter = p.map((c) => ({ ...c }));
        enter.push({ unit: el.sub.unit, min: el.sub.min, max: el.sub.max, rep: 0, elem: 0 });
        work.push(enter);

        if (el.sub.min === 0) {
          const bypass = p.map((c) => ({ ...c }));
          bypass[bypass.length - 1].elem += 1;
          work.push(bypass);
        }
      }
    } else {
      const rep2 = top.rep + 1;

      // Accept this completion only INSIDE the unit's bounds. The lower bound alone is
      // not enough: the first hop's move is generated unconditionally, so a `{0,0}` (or
      // any max=0) unit would otherwise emit a 1-rep completion (`1 >= 0`) even though
      // its max forbids it. The `again` guard below already stops FURTHER reps, but the
      // first over-max completion must be rejected here too.
      // The inner unit's own `WHERE`, computed at most ONCE per work item and only when there
      // is one — `top.unit.where === undefined` is the overwhelmingly common case and must
      // cost nothing. `treePath` is the elem index at each ENCLOSING level, which is what
      // `bindUnit`'s `within` consumes; the enclosing cursor still points AT the `Sub`, since
      // `close` is what advances it.
      let cached: boolean | undefined;
      const repOk = (): boolean => {
        if (p.length === 1 || gate === undefined || top.unit.where === undefined) {
          return true;
        }

        cached ??= gate(
          top.unit,
          top.rep,
          p.length - 1,
          p.slice(0, -1).map((c) => c.elem),
        );

        return cached;
      };

      if (rep2 >= top.min && (top.max === null || rep2 <= top.max)) {
        if (p.length === 1) {
          emit = true;
        } else if (repOk()) {
          const close = p.map((c) => ({ ...c }));
          close.pop();
          close[close.length - 1].elem += 1;
          work.push(close);
        }
      }

      // The TOP unit at its end (any `rep`, `min` or not) = an outer rep completed.
      if (p.length === 1) {
        completedOuter = true;
      }

      if ((top.max === null || rep2 < top.max) && repOk()) {
        const again = p.map((c) => ({ ...c }));
        again[again.length - 1] = { ...again[again.length - 1], rep: rep2, elem: 0 };
        work.push(again);
      }
    }
  }

  return { emit, completedOuter, moves };
};

/**
 * Does this hop carry an inline predicate that `satisfies` would apply?
 *
 * ALL THREE of `CPredicate`'s fields, because `satisfies` checks all three: `props`, then
 * `eqProps`, then `where`. The check this replaces read only `props` and `where`.
 *
 * `eqProps` is unreachable for a REL today — `compileRel` calls `compilePredicate` with no
 * `ownVar`, so `directEqProps` never lifts anything out of an edge's `WHERE` — which is why
 * nothing was wrong. But the omission would have DROPPED an edge predicate silently the moment
 * it did, and passing `ownVar` on a pattern is live work: item 230 added the lifting and left
 * `compileNode` not passing it as an open question. A skipped predicate filter returns a
 * SUPERSET, so no correctness test on a fixture lacking that spelling can see it, and the
 * fuzzer's edge predicates are all `>` / `>=` — never the `=` against a literal that `eqProps`
 * is for. Defensive, and the test that pins it builds the `CRel` by hand for that reason.
 */
export const relHasInlinePred = (rel: CRel): boolean => hasPredicate(rel.pred);

/** The flat walk's per-frame adjacency: parallel arrays, never an array of `{edge, node}`
 *  pairs (item 733).
 *
 *  `expandFilteredArr` allocates one wrapper object PER NEIGHBOUR per frame, on top of the array
 *  and `expand`'s generator resumes. A depth-5 trail over a degree-5 graph pushes ~780 frames a
 *  source, so at 20,000 sources that is ~78M wrapper objects for ~15.6M frames — and the walk
 *  needs the pair only to carry a vertex it can derive from the edge.
 *
 *  So: `edges` always, and `nodes` ONLY when the direction makes it underivable. For a directed
 *  single-label hop the neighbour is `fwd ? edge.to : edge.from`, which is exactly what `expand`'s
 *  own fast path yields, so that case copies the label bucket and leaves `nodes` null. Everything
 *  else — `both`, a label set, an inline predicate — fills both arrays through `expand` and is
 *  unchanged in cost.
 *
 *  ORDER IS LOAD-BEARING. A `Set` iterates in insertion order and `Array.from` preserves it, which
 *  is the order `expand` yields for the same bucket; the emission SEQUENCE of a quantified pattern
 *  is observable and the differential fuzzers compare it. The shape is kept monomorphic (all three
 *  fields always present) because this frame is the hot object.
 *
 *  NOT a per-frame adjacency CACHE — that was measured and REJECTED at item 172. Nothing is
 *  memoized across frames here; a frame still builds its own list and drops it when it pops.
 *
 *  AND IT IS WORTH ONLY ~10%, WHICH REFUTED WHAT IT WAS BUILT TO TEST (item 733). The
 *  hypothesis was that the wrapper objects explain TS's 40x gap to native on enumerated
 *  var-length counting (ts 8124.7 ms against ffi 196.9 at depth 5, 10,000 vertices). Removing
 *  them measured 1.11x — 8124.7/8173.8/8537.0 before against 7346.1/7563.3/7629.9 after, three
 *  alternated rounds, disjoint, ffi flat at 196.9/199.2 as the control a TS change cannot reach.
 *  So ~90% of the gap is NOT allocation and this is kept for the 11%, not as the answer.
 *  AND THAT NEUTRALITY WAS WORTHLESS AS EVIDENCE (corrected at item 736). The three shallow
 *  rows it was read off — `count var-length 1-2 hops`, `+ end filter`, `1-3 hops [WALK]` — are
 *  all `count(*)`, and EVERY var-length count takes a shortcut that never enters this walk,
 *  verified by throwing here. So those rows could not move whatever this code did: the
 *  unreachability null of items 721-723, drawn in the entry that cited them. A row that does
 *  reach it now exists (`project var-length 1-3 hops + start filter [ENUMERATES]`), and on that
 *  row the change is ~1.04x at the median with a BIMODAL before-arm (149-231 ms over eight
 *  readings against a unimodal 220-224 after), which is no win worth claiming.
 *
 *  WHERE THE REST OF IT IS, now measured by ablation rather than suspected (item 735). Counting
 *  each end in place of yielding it — so the walk runs in full and nothing above it does — gives
 *  1462.2/1462.4/1466.6 ms against the full pipeline's 7477.9/7795.1/7490.4 at 10,000 vertices.
 *  **5.11x: the walk itself is ~20% of depth-5 enumeration and ~80% is DOWNSTREAM OF THE YIELD.**
 *  Reachability was checked positively first, not inferred — a `throw` here fires for depth 5 and
 *  not for depths 3 or 4, which take the closed form (the mistake items 721-723 cost three ticks
 *  to was reading a null as "no effect" when it was "never ran").
 *
 *  So the lever is the per-emitted-path pipeline, NOT this walk: the `yield*` chain through
 *  `walkSegments`, `matchNode` per end, and the counting sink. The ablation removes all three at
 *  once, so 80% belongs to that BUNDLE — which of the three dominates is still open, and the next
 *  ablation is the inner `yield* walkSegments` in the quantified branch.
 *
 *  For scale: TS's bare walk alone (1462.2) is still 7.3x native's WHOLE pipeline (199.2). */
/**
 * REFUTED, WITH ITS NUMBERS (item 1916): replacing the `Array.from(bucket)` below with a `Set`
 * ITERATOR held in the DFS frame — so the walk needs no indexed access and no copy — is worth
 * **2.099 ms of a 513.78 ms row, 0.4%.** Do not build it.
 *
 * The profile says otherwise and the profile is wrong about this, which is the point worth keeping:
 * on `MATCH (a:T)-[:E]->{2,2}(b:T) WHERE a.n = $p0` at 200,000 vertices, `Array.from` samples at
 * **13.1%** and `flatAdj` at 5.2%, and an older note in `var-length-count.ts` independently records
 * `flatAdj` at **36.6%** on a declined depth-4 shape. `flatadj-ceiling-1916.mjs` priced the
 * substitution directly over the REAL visit list (125,000 visits, 500,000 edges, mean degree 4.00):
 *
 *     copy    Array.from(bucket) then index it     31.527 ms
 *     iter    hold the Set iterator, call next()   29.428      <- 1.07x, the whole available win
 *     forof   for…of over the Set                  22.418      <- NOT usable: the frame must resume
 *
 * Both arms pay the Set traversal; only the array ALLOCATION is removed, and that is 7% of this
 * slice and 0.4% of the row. [[frame-attribution-trap]], and CLAUDE.md's "a self-time share is a
 * NOMINATION, NOT A PRICE". The `forof` arm is the tempting one and it is unreachable: the DFS frame
 * has to suspend and resume mid-bucket, which is exactly what a `for…of` cannot do.
 */
type FlatAdj = { edges: readonly Edge[]; nodes: Vertex[] | null; fwd: boolean };

const NO_EDGES: readonly Edge[] = [];

const flatAdj = (graph: Graph, v: Vertex, rel: CRel, binding: Binding, params: Params): FlatAdj => {
  const hasPred = relHasInlinePred(rel);
  const { label } = rel;

  if (!hasPred && rel.direction !== 'both' && label?.kind === 'label') {
    const fwd = rel.direction === 'out';
    /*
     * ITEM-2139-OWN-BOX: the VERTEX'S OWN cached adjacency, not a hash of its id into the graph's index.
     *
     * **THIS IS ITEM 591's LESSON, UNLEARNED IN THIS RUNG.** `count-shortcut.ts` records it with
     * numbers at 200,000 vertices / 1,000,000 edges — `edgesToByLabel.get(v.id)` + predicate **32.86 ms**
     * against `v.adjTo` + predicate **18.29**, 1.80x — and its own note says *"one rung in this file
     * learned the lesson and its neighbour did not"*. A string-keyed `Map.get` is ~190 ns (item 194)
     * against ~30 ns for the vertex's box (item 321), and the getter caches per vertex.
     *
     * WHY IT MATTERS HERE: a quantified `->{1,3}` calls this once per VISITED VERTEX, so the id hash
     * is paid per step of the expansion, not once per query. The serving bench's `analytic: fan-out
     * spread 1-3 hops` row is TS's largest shortfall against native in the indexed column (216.4k ops/s
     * against 310.7k), and a windowed profile puts 19.8% of it in this function.
     */
    const bucket = (fwd ? v.adjFrom : v.adjTo)?.get(label.name);

    return { edges: bucket === undefined ? NO_EDGES : Array.from(bucket), nodes: null, fwd };
  }

  const edges: Edge[] = [];
  const nodes: Vertex[] = [];

  for (const step of expand(graph, v, rel)) {
    if (hasPred) {
      const eb = withBinding(binding, rel.variable, step.edge);

      if (!satisfies(step.edge, rel.pred, eb, params, graph)) {
        continue;
      }
    }

    edges.push(step.edge);
    nodes.push(step.node);
  }

  return { edges, nodes, fwd: true };
};

/** A hop's out-edges materialized and filtered by its inline predicate. Mirrors native
 *  `exec::expand`, which applies the hop's edge predicate as it materializes. */
export const expandFilteredArr = (
  graph: Graph,
  v: Vertex,
  rel: CRel,
  binding: Binding,
  params: Params,
): { edge: Edge; node: Vertex }[] => {
  const hasPred = relHasInlinePred(rel);
  const out: { edge: Edge; node: Vertex }[] = [];

  for (const step of expand(graph, v, rel)) {
    if (hasPred) {
      const eb = withBinding(binding, rel.variable, step.edge);

      if (!satisfies(step.edge, rel.pred, eb, params, graph)) {
        continue;
      }
    }

    out.push(step);
  }

  return out;
};

/**
 * The GENERAL repetition matcher: repeat `unit` from `from`, yielding each trail end in
 * [min, max] REPETITIONS. `unit`'s elements are hops OR nested quantified sub-units, so
 * this is ONE matcher for every var-length shape. A single, LAZY, explicit-stack
 * pushdown DFS — one frame per hop of the CURRENT path (O(path length), no d^k buffer).
 * A frame's pattern position is a cursor stack; `resolve` follows the epsilon moves to
 * the reachable hops. TRAIL/SIMPLE/ACYCLIC/WALK restrictors are applied PER HOP. The
 * consumer owns group-variable exposure — this only reconstructs under `wantPath`. A
 * generator suspends on consumer-stop, so the mark set needs no explicit stop cleanup.
 * The native side FACTORS THIS DIFFERENTLY and that is worth knowing before you go
 * looking for one function: flat units are driven by `exec::varlen::varlen_walk` (the
 * iterative explicit-frame-stack DFS) and nested ones by `exec::nested::drive_nested`.
 * This one matcher covers both shapes.
 */
export const trailEndsUnit = function* (
  graph: Graph,
  from: Vertex,
  unit: CUnit,
  q: NonNullable<CRel['quantifier']>,
  opts: { mode: PathMode; binding: Binding; params: Params; wantPath?: boolean },
): Iterable<TrailEnd> {
  const { mode, binding, params, wantPath = false } = opts;
  const vertexMode = mode === 'simple' || mode === 'acyclic';
  const marks = new Set<Edge | Vertex>();

  if (vertexMode) {
    marks.add(from);
  }

  let steps = 0;
  const hasWhere = unit.where !== undefined;
  // A flat (all-hop) unit binds group vars by the cheap `k`-stride over the flat walk, so
  // it never needs per-hop steps — only a nested unit does.
  const flat = unitIsFlat(unit);

  // The top unit's `min == 0` zero-rep acceptance — the empty walk at the seed.
  if (q.min === 0) {
    yield { end: from, verts: wantPath ? [from] : [], edges: [], steps: [] };
  }

  type Frame = {
    vertex: Vertex;
    moves: HopMove[];
    moveIdx: number;
    edges: { edge: Edge; node: Vertex }[];
    edgeIdx: number;
    entryEdge: Edge | null;
    entryMark: Edge | Vertex | null;
  };

  const seed = resolve([{ unit, min: q.min, max: q.max, rep: 0, elem: 0 }]);
  const stack: Frame[] = [
    {
      vertex: from,
      moves: seed.moves,
      moveIdx: 0,
      edges:
        seed.moves.length > 0
          ? expandFilteredArr(graph, from, seed.moves[0].rel, binding, params)
          : [],
      edgeIdx: 0,
      entryEdge: null,
      entryMark: null,
    },
  ];

  // The structured walk up to (and including) the current hop `(edgeV, nbrV)`. Each frame's
  // taken move stays frozen at the hop that spawned its child while that child is live, so
  // `stack[i].moves[moveIdx].after` is hop `i`'s landing position; the final hop is this
  // one. The native counterpart is `exec::nested::StepRec`, built in
  // `exec::nested::Matcher::sub_walk` / `outer_walk`.
  const buildSteps = (nbrV: Vertex, edgeV: Edge): StepRec[] =>
    stack.map((f, i) => {
      const at = f.moves[f.moveIdx].after;
      const isLast = i + 1 >= stack.length;

      return {
        levels: at.map((c) => [c.rep, c.elem] as [number, number]),
        source: f.vertex,
        edge: isLast ? edgeV : stack[i + 1].entryEdge!,
        target: isLast ? nbrV : stack[i + 1].vertex,
      };
    });

  while (stack.length > 0) {
    const top = stack[stack.length - 1];

    if (top.edgeIdx >= top.edges.length) {
      const nextMove = top.moveIdx + 1;

      if (nextMove < top.moves.length) {
        top.moveIdx = nextMove;
        top.edges = expandFilteredArr(graph, top.vertex, top.moves[nextMove].rel, binding, params);
        top.edgeIdx = 0;
        continue;
      }

      if (top.entryMark !== null) {
        marks.delete(top.entryMark);
      }

      stack.pop();
      continue;
    }

    const { edge, node: nbr } = top.edges[top.edgeIdx];
    top.edgeIdx += 1;
    const { after } = top.moves[top.moveIdx];

    // Does this hop finish the OUTER unit's rep? Only then may a SIMPLE path close on its
    // own start, because a close terminates the path and a path may not stop part-way
    // through a repetition. That question is `resolve`'s `completedOuter`, AFTER the
    // epsilon-closure: the raw position `after` sits at the INNERMOST unit's end, and for a
    // nested unit the closure is what pops the finished inner reps up to the outer end.
    // Testing the raw position instead (`after.length === 1 && at its unit's end`) is true
    // only for a single-level unit, so a nested group closed on nothing and
    // `((x)-[:R]->(y)){1,2}` and `(((x)-[:R]->(y)){1,2}){1,1}` — one outer rep of an inner
    // 1..2, the same question — answered 11 and 6 (audit item 244).
    //
    // Resolved LAZILY, because `nbr === from` is rare and `resolve` allocates: hoisting it
    // above the collide check unconditionally would run it for every rejected hop of every
    // simple/acyclic walk. No admitted hop resolves twice.
    const [{ rep: outerRep }] = after;
    // An INNER unit's own per-repetition `WHERE` is evaluated by `resolve` at the moment that
    // unit's rep completes, because only there is the branch still separable (item 253). The
    // steps of that rep are addressable from `levels`: level 0 is the outer rep, level `depth`
    // this unit's. Two levels is the deepest shape the engine supports, so pinning levels 0 and
    // `depth` pins the rep exactly.
    const innerGate = (
      u: CUnit,
      rep: number,
      depth: number,
      treePath: readonly number[],
    ): boolean =>
      unitWherePassesAt(
        u,
        buildSteps(nbr, edge).filter(
          (st) =>
            st.levels.length > depth && st.levels[depth][0] === rep && st.levels[0][0] === outerRep,
        ),
        { binding, params, graph },
        treePath,
        depth + 1,
      );
    // Passed to BOTH resolves. The close path recomputed nothing and REUSED its ungated
    // result as `resolved`, so a closing repetition skipped the inner `WHERE` entirely and TS
    // over-counted (11 against native's 9 on `SIMPLE (((x)-[e1:E]->(y) WHERE e1.w > 2){1,2})
    // {1,2}`). Found by the fuzzer arm added in the same change, on its first run.
    const closeResolved = mode === 'simple' && nbr === from ? resolve(after, innerGate) : null;
    const isClose = closeResolved?.completedOuter === true;

    if (!isClose && hopCollides(mode, marks, edge, nbr)) {
      continue;
    }

    // Resolve the epsilon-closure: does the top unit ACCEPT here, did an OUTER rep just
    // complete (the per-rep `WHERE` hook), and the onward hops.
    const resolved = closeResolved ?? resolve(after, innerGate);
    const { completedOuter } = resolved;
    let { emit, moves: nextMoves } = resolved;

    // Per-repetition `WHERE` at each outer-rep completion. On failure, PRUNE only the
    // outer-completion branch: suppress the emit and drop the moves that start the next
    // outer rep, while inner-continue branches (same outer rep) survive. For a linear unit
    // there is no inner branch, so this prunes the whole hop (the old per-rep skip).
    if (
      completedOuter &&
      hasWhere &&
      !unitWherePasses(
        unit,
        buildSteps(nbr, edge).filter((s) => s.levels[0]?.[0] === outerRep),
        { binding, params, graph },
      )
    ) {
      emit = false;
      nextMoves = nextMoves.filter((m) => m.after[0].rep <= outerRep);
    }

    steps += 1;

    if (steps > graph.limits.trailHops) {
      throw new LenkeError(
        'Variable-length pattern exceeded the trail budget; add a tighter bound',
        { code: ErrorCode.ResourceExhausted },
      );
    }

    const mark = hopMark(mode, isClose, edge, nbr);

    if (mark !== null) {
      marks.add(mark);
    }

    if (emit) {
      if (wantPath) {
        const verts = stack.map((f) => f.vertex);
        verts.push(nbr);

        const edges = stack.map((f) => f.entryEdge).filter((e): e is Edge => e !== null);
        edges.push(edge);

        // Only a NESTED unit needs the structured per-hop steps; a flat unit binds from
        // `verts`/`edges` directly (the hot path — no per-hop allocation).
        yield { end: nbr, verts, edges, steps: flat ? [] : buildSteps(nbr, edge) };
      } else {
        yield { end: nbr, verts: [], edges: [], steps: [] };
      }
    }

    // A SIMPLE close emits but does NOT extend; likewise a position with no onward move.
    if (isClose || nextMoves.length === 0) {
      if (mark !== null) {
        marks.delete(mark);
      }

      continue;
    }

    stack.push({
      vertex: nbr,
      moves: nextMoves,
      moveIdx: 0,
      edges: expandFilteredArr(graph, nbr, nextMoves[0].rel, binding, params),
      edgeIdx: 0,
      entryEdge: edge,
      entryMark: mark,
    });
  }
};

// A `walkSegments` cursor: the current segment `index`, plus (when a path variable is
// bound over a fixed-length pattern) `pathAcc` — the walk so far, i.e. the
// declared-direction origin and each hop's edge+vertex. The terminal binds `pathAcc` as a
// `Path`; a plain endpoint walk leaves it absent.
type WalkCursor = {
  index: number;
  pathAcc?: { origin: Vertex; steps: { edge: Edge; vertex: Vertex }[] };
  /**
   * The per-node EFFECTIVE labels, resolved ONCE by the caller (item 1623) — `undefined` where the
   * pattern's label is carried by EVERY vertex and therefore constrains nothing.
   *
   * IT RIDES THE CURSOR BECAUSE THE RESOLUTION POINT IS THE WHOLE DESIGN. `walkSegments` recurses
   * once per matched edge, so resolving inside it would be PER ELEMENT — and item 1609 measured
   * exactly that mistake at **1.32x WORSE** on its control. The cursor is built once per
   * `matchPattern` invocation and threaded unchanged through the recursion, so the bucket-size reads
   * happen once per pattern rather than once per edge.
   *
   * Absent means "not resolved" and the walk falls back to `node.label`, so every other caller of
   * `walkSegments` keeps its present behaviour.
   */
  labels?: readonly (LabelExpr | undefined)[];
};

/**
 * The pattern's per-node effective labels: `undefined` wherever the label is VACUOUS.
 *
 * WHY THIS IS WORTH THREADING, measured by ABLATION before anything was built — item 1599's own
 * method, and its own warning that a share is a share OF something. Replacing `matchesLabel` with
 * `() => true` in the generic matcher (a wrong answer, measured only to price the right one):
 *
 * ```text
 *    MATCH (a:P)-[:E]->(b)-[:E]->(c)-[:E]->(d) RETURN d.k
 *      with the label tests   843.09  824.14  820.77 ms
 *      ablated                695.33                       1.19x — the CEILING
 * ```
 *
 * The profile agrees: `evalLabelExpr` 7.8% + `get labels` 3.6% = **11.4%** of that shape.
 *
 * AND IT DOES NOT MAKE THE TEST CHEAPER, which is the lever item 1599 refuted twice — compiling
 * the test to a closure measured FLAT and testing by bucket identity measured SLOWER than the
 * getter. This removes the test instead, where the label cannot reject anything, which is the
 * mechanism items 1551/1552/1609 built and measured at 5.58x on the seeded count.
 */
/**
 * IMPORTED AT FUNCTION LEVEL, because `shortcuts.ts` imports `indexCandidates` from THIS module
 * and a top-level import back would be a cycle evaluated at module init. The same shape
 * `executor.ts` documents for its own back-edge to `shortcuts.ts`: the reference is only needed at
 * call time, so the lazy form is both safe and the one the file already uses.
 */
export const effectiveLabels = (
  graph: Graph,
  pattern: CPath,
): readonly (LabelExpr | undefined)[] => {
  const out: (LabelExpr | undefined)[] = [effectiveLabel(graph, pattern.start.label)];

  for (const seg of pattern.segments) {
    out.push(effectiveLabel(graph, seg.node.label));
  }

  return out;
};

/**
 * The `both` half of a fixed-length segment walk, EXTRACTED (item 1803) — and the extraction is not
 * only for the complexity gate.
 *
 * Inlining this as a third arm in `walkSegments` put that generator at complexity 38 against a
 * limit of 35, and cost the DIRECTED 3-segment row 2.2% while the directed 2-segment row gained
 * 7.8% — [[executor-edits-perturb]]'s signature, a wobble in both directions on rows the change
 * cannot reach. A module-scope generator keeps `walkSegments` the size it was.
 *
 * IT ADDS ONE GENERATOR LAYER TO THE `both` PATH, which is the cost item 1622's refutation was
 * about — and it is still the right trade here, because `both` runs THREE layers today (`expand` →
 * `outSteps`/`inSteps` → `edgesMatching`). One is not three.
 *
 * OUT THEN IN, and the IN pass SKIPS A SELF-LOOP: it is indexed under both `adjFrom` and `adjTo`,
 * so `expand` emits it on the out-pass only ("the out-step already emitted it; skip the duplicate.
 * (Directed `in` keeps it.)"). I wrote the opposite first and 39 gql tests said so.
 */
const walkBothSegment = function* (
  graph: Graph,
  pattern: CPath,
  pair: readonly [ReadonlySet<Edge>, ReadonlySet<Edge>],
  binding: Binding,
  params: Params,
  /**
   * THE CALLER'S OWN CURSOR, passed through rather than destructured into more parameters: a
   * seventh positional argument trips `max-params`, and `sortByBys` records the same choice for the
   * same reason ("the rule is right"). Bundling into a NEW object would allocate once per visited
   * vertex on this path, which is the cost this item exists to remove.
   */
  walk: WalkCursor,
): Iterable<Binding> {
  const { index, pathAcc, labels } = walk;
  const { rel, node } = pattern.segments[index];
  const nodeLabel = labels === undefined ? node.label : labels[index + 1];

  for (let half = 0; half < 2; half += 1) {
    const forward = half === 0;

    for (const edge of pair[half]) {
      if (!forward && edge.from === edge.to) {
        continue;
      }

      if (!consistent(binding, rel.variable, edge)) {
        continue;
      }

      const withEdge = withBinding(binding, rel.variable, edge);

      if (!satisfies(edge, rel.pred, withEdge, params, graph)) {
        continue;
      }

      const nextVertex = forward ? edge.to : edge.from;
      const matched = matchNodeLabelled(withEdge, node, nextVertex, params, graph, nodeLabel);

      if (matched) {
        const nextAcc =
          pathAcc &&
          ({
            origin: pathAcc.origin,
            steps: [...pathAcc.steps, { edge, vertex: nextVertex }],
          } satisfies typeof pathAcc);

        yield* walkSegments(graph, pattern, nextVertex, matched, params, {
          index: index + 1,
          pathAcc: nextAcc,
          labels,
        });
      }
    }
  }
};

export const walkSegments = function* (
  graph: Graph,
  pattern: CPath,
  from: Vertex,
  binding: Binding,
  params: Params,
  walk: WalkCursor = { index: 0 },
): Iterable<Binding> {
  const { index, pathAcc, labels } = walk;

  if (index >= pattern.segments.length) {
    yield pathAcc !== undefined && pattern.pathVar !== undefined
      ? withBinding(binding, pattern.pathVar, Path.fromSteps(pathAcc.origin, pathAcc.steps))
      : binding;

    return;
  }

  const { rel, node, unit } = pattern.segments[index];
  // SKIPPING THE TERMINAL FRAME WAS BUILT AND REVERTED — measured NEUTRAL (item 737).
  //
  // On the final segment `walkSegments(… index + 1 …)` does one thing: construct a generator, take
  // the `index >= segments.length` branch, yield one binding, return. That is a `yield*` plus a
  // generator PER EMITTED ROW, on every pattern, and item 736 had just priced the recursion-plus-
  // pipeline third of a depth-5 walk at ~53%. Hoisting `index + 1 >= segments.length` out of the
  // loop and inlining the base case at both call sites looked like free money.
  //
  // It is not. Three alternated rounds, isolated, with the shortcut-routed `count var-length` rows
  // as controls this code cannot reach (all flat):
  //
  //   project var-length 1-3 hops [ENUMERATES]  clean 131.9/114.0/128.3   after 122.7/89.3/116.4
  //   project the element + materialize         clean  25.2/ 24.9/ 25.5   after  24.7/25.0/ 25.7
  //
  // The after arm wins 3/3 pairs on the enumerating row at 1.08-1.28x, but the ranges OVERLAP and
  // that row's own ffi column swings 1.33x (24.0-31.9) while nothing about native changed — so the
  // row cannot resolve a 10% effect. By this file's own standard (item 726 reverted at 1.05x
  // against controls moving 1.06-1.18x; item 704 refuted at 1.02x) that is not a win, and it cost
  // the base case being duplicated into two call sites.
  //
  // AND A FULL-SWEEP A/B SAID 1.66x REGRESSION ON `project the element + materialize` — a
  // PHANTOM. In-sweep it read 27.0 then 44.8; isolated it does not move at all. A full sweep per
  // arm is the wrong instrument for a per-row question: its own ffi control drifts ~10% between
  // arms, rows interfere, and one arm took 15 minutes against another's 5. The isolated run that
  // settled both questions took eight minutes for all six arms.

  // Variable-length: enumerate the endpoint of every trail within [min, max]
  // repetitions (one per trail → ISO per-path multiplicity), then continue from
  // each. A parenthesized SUBPATH repeats a `k`-hop unit and exposes its group
  // variables (`trailEndsUnit`); the abbreviated form is the single-edge walk
  // (`trailEnds`, the k=1 fast-path). Both bind/filter each hop's edge.
  if (rel.quantifier) {
    const mode = pattern.mode ?? 'trail';
    const ends = unit
      ? trailEndsUnit(graph, from, unit, rel.quantifier, { mode, binding, params, wantPath: true })
      : trailEnds(graph, from, rel, rel.quantifier, { mode, binding, params, wantPath: false });

    for (const { end, verts, edges, steps } of ends) {
      // A flat unit binds from the flat walk (`verts`/`edges`, the k-stride hot path); a
      // nested unit uses the structured per-hop steps.
      let withGroups = binding;

      if (unit && unitExposes(unit)) {
        withGroups = unitIsFlat(unit)
          ? bindGroupVarsFlat(binding, unit, verts, edges)
          : bindGroupVars(binding, unit, steps);
      }

      const matched = matchNode(withGroups, node, end, params, graph);

      if (matched) {
        // Defensive: a path var never reaches a quantified segment today (the parser
        // rejects a mixed fixed/variable-length named path), but if that changes,
        // append the sub-walk's hops so the accumulated Path stays complete.
        const nextAcc =
          pathAcc &&
          ({
            origin: pathAcc.origin,
            steps: [...pathAcc.steps, ...edges.map((e, i) => ({ edge: e, vertex: verts[i + 1] }))],
          } satisfies typeof pathAcc);

        yield* walkSegments(graph, pattern, end, matched, params, {
          index: index + 1,
          pathAcc: nextAcc,
          labels,
        });
      }
    }

    return;
  }

  // `labels?.[index + 1]` IS THE SEGMENT'S NODE — index 0 of the array is the pattern's START,
  // so a segment at `index` lands at `index + 1`. Off by one here applies the wrong node's label,
  // which the mutation pass covers.
  const nodeLabel = labels === undefined ? node.label : labels[index + 1];

  /**
   * THE DIRECTED SINGLE-TYPE BUCKET, LOOPED DIRECTLY (item 1802) — and the reason this is not
   * item 1622's refuted lever is the shape of the fallback, not the shape of the win.
   *
   * Item 1622 built an EDGE-ONLY ADAPTER so one loop body could serve both cases: `+9%` on the
   * directed family, `−3.7%` on `both`, rejected because the declined path then ran `expand`
   * wrapped in the adapter — TWO generator layers where it had one. Here `expand` is untouched and
   * the declined path pays one `directedBucket` call, which is a `direction` test and a
   * `label.kind` test. The win is item 1621's, measured at 1.83x "where the caller loops the `Set`
   * directly", at the call site item 1621 explicitly left open.
   *
   * THE BODY IS DUPLICATED ON PURPOSE. Sharing it through a module-scope helper is item 159's
   * measurement — 1.29x WORSE for a shared walk — and a closure per call is what
   * [[ts-closure-size-is-load-bearing]] warns about. Item 1681 duplicated a 122-line walk for the
   * same reason. The two bodies differ only in where `nextVertex` comes from, so a drift between
   * them is a wrong answer: `forward` is read off the bucket rather than re-derived, which is the
   * mistake `directedBucket`'s own header says it returns `forward` to prevent.
   */
  const bucket = directedBucket(from, rel);
  /**
   * `both` GOES THROUGH THE SAME BODY (item 1803), not a third copy of it: the pair is walked
   * OUT THEN IN, which is `expand`'s documented order and therefore the row order the Rust engine
   * is compared against. `forward` comes from which half is being walked, so the body reads the
   * right endpoint without re-deriving it.
   *
   * AND THE IN-PASS SKIPS A SELF-LOOP, WHICH I GOT BACKWARDS FIRST. My comment here said a
   * self-loop is yielded TWICE, once per direction; `expand` says the opposite in its own words —
   * "the out-step already emitted it; skip the duplicate. (Directed `in` keeps it.)" — because a
   * self-loop is indexed under both `adjFrom` and `adjTo`. 39 gql tests failed on the first build,
   * which is the only reason the assumption did not ship.
   */
  const pair = bucket === undefined ? bothBuckets(from, rel) : undefined;

  if (pair !== undefined) {
    yield* walkBothSegment(graph, pattern, pair, binding, params, walk);

    return;
  }

  if (bucket !== undefined) {
    const { set, forward } = bucket;

    for (const edge of set) {
      if (!consistent(binding, rel.variable, edge)) {
        continue;
      }

      const withEdge = withBinding(binding, rel.variable, edge);

      if (!satisfies(edge, rel.pred, withEdge, params, graph)) {
        continue;
      }

      const nextVertex = forward ? edge.to : edge.from;
      const matched = matchNodeLabelled(withEdge, node, nextVertex, params, graph, nodeLabel);

      if (matched) {
        const nextAcc =
          pathAcc &&
          ({
            origin: pathAcc.origin,
            steps: [...pathAcc.steps, { edge, vertex: nextVertex }],
          } satisfies typeof pathAcc);

        yield* walkSegments(graph, pattern, nextVertex, matched, params, {
          index: index + 1,
          pathAcc: nextAcc,
          labels,
        });
      }
    }

    return;
  }

  for (const { edge, node: nextVertex } of expand(graph, from, rel)) {
    if (!consistent(binding, rel.variable, edge)) {
      continue;
    }

    const withEdge = withBinding(binding, rel.variable, edge);

    if (!satisfies(edge, rel.pred, withEdge, params, graph)) {
      continue;
    }

    const matched = matchNodeLabelled(withEdge, node, nextVertex, params, graph, nodeLabel);

    if (matched) {
      const nextAcc =
        pathAcc &&
        ({
          origin: pathAcc.origin,
          steps: [...pathAcc.steps, { edge, vertex: nextVertex }],
        } satisfies typeof pathAcc);

      yield* walkSegments(graph, pattern, nextVertex, matched, params, {
        index: index + 1,
        pathAcc: nextAcc,
        labels,
      });
    }
  }
};

/**
 * Per-source cap on trail-traversal hops; a guard against exponential blowup.
 * The DEFAULT only — the live bound is `graph.limits.trailHops`, which a host can
 * raise or lower per graph (see `GraphLimits`). Kept exported because the
 * shortcut detector reasons about the default when deciding whether a trail
 * enumeration is worth attempting.
 */
export const TRAIL_BUDGET = DEFAULT_CONFIG.limits.trailHops;

/**
 * Endpoints of every *trail* — a path that traverses each relationship at most
 * once (ISO/IEC 39075 default for a quantified path) — from `from` within
 * [min, max] hops of `rel`. Yielded one per trail, so an endpoint reachable by
 * `k` distinct trails is yielded `k` times (ISO per-path multiplicity); a `min`
 * of 0 includes the zero-length trail (the start node itself).
 *
 * Edge-uniqueness bounds a trail's length to the edge count, so this always
 * terminates even on cycles — but the *number* of trails can be exponential, so
 * a per-expansion step budget throws rather than letting a pathological `*`
 * exhaust memory/time.
 */
export type TrailEnd = {
  end: Vertex;
  verts: readonly Vertex[];
  edges: readonly Edge[];
  steps: readonly StepRec[];
};

export type TrailOpts = {
  mode: PathMode;
  // The binding at the segment's start (outer bound vars stay visible to a per-hop
  // predicate) and the query params. Each hop's edge is bound onto `binding` for
  // the predicate; the binding itself is not mutated.
  binding: Binding;
  params: Params;
  // When true, reconstruct each trail's vertices/edges from the frame stack (a
  // path variable needs the whole walk); otherwise `verts`/`edges` are empty.
  wantPath?: boolean;
};

/**
 * The abbreviated `-[]->{n,m}` form through the GENERAL matcher — a one-hop repetition unit.
 *
 * EXPORTED only so `trailEnds`' fast path can be differentially tested against it: the two must
 * agree on the emission SEQUENCE, not merely on the set of ends, and once the fast path is wired
 * the general one is otherwise unreachable for this shape (audit item 239).
 */
export const trailEndsViaUnit = function* (
  graph: Graph,
  from: Vertex,
  rel: CRel,
  q: NonNullable<CRel['quantifier']>,
  opts: TrailOpts,
): Iterable<TrailEnd> {
  const unit: CUnit = { elems: [{ hop: { rel } }] };

  yield* trailEndsUnit(graph, from, unit, q, {
    mode: opts.mode,
    binding: opts.binding,
    params: opts.params,
    wantPath: opts.wantPath ?? false,
  });
};

/**
 * The current path of a flat walk, read off its frames (item 3323): frame `i` entered its chosen edge at
 * `adj.edges[idx - 1]`, and that edge's far vertex is `adj.nodes[idx - 1]` or the edge's endpoint on the walk's side.
 * `steps` stays empty, as `trailEndsViaUnit` leaves it for a flat unit's consumers (they read `verts`/`edges`).
 */
const walkOfFrames = (
  from: Vertex,
  stack: readonly { readonly adj: FlatAdj; readonly idx: number }[],
  end: Vertex,
): TrailEnd => {
  const n = stack.length;
  const edges: Edge[] = new Array<Edge>(n);
  const verts: Vertex[] = new Array<Vertex>(n + 1);

  verts[0] = from;

  for (let i = 0; i < n; i += 1) {
    const { adj, idx } = stack[i];
    const edge = adj.edges[idx - 1];

    edges[i] = edge;

    if (adj.nodes === null) {
      verts[i + 1] = adj.fwd ? edge.to : edge.from;
    } else {
      verts[i + 1] = adj.nodes[idx - 1];
    }
  }

  verts[n] = end;

  return { end, verts, edges, steps: [] };
};

export const trailEnds = function* (
  graph: Graph,
  from: Vertex,
  rel: CRel,
  q: NonNullable<CRel['quantifier']>,
  opts: TrailOpts,
): Iterable<TrailEnd> {
  // A single edge is a one-hop repetition unit, and until item 239 this delegated to the general
  // matcher for every case — on the stated grounds that "there is ONE traversal implementation and
  // no hand-tuned twin to drift". That is still the right default and the general path below still
  // answers every shape this one declines. What changed is the measurement: the general matcher
  // costs 7.82us an outer row where a hand-written walk of the same question costs 0.82 — 9.5x,
  // decomposing into ~2.7us of per-EXECUTION setup and ~1.2-2.0us per repetition (audit item 237).
  //
  // The general matcher pays that for generality this shape does not use. Per hop it calls
  // `resolve`, which allocates two arrays and a `Set` and builds a STRING KEY per work item to
  // break min-0 epsilon cycles — and a one-hop unit has no epsilon moves at all, so the visited
  // set can never fire. Per execution it builds a `CUnit` from compile-time data, a cursor stack,
  // a `buildSteps` closure and a seed `resolve`.
  //
  // So: a flat walk for the case with NO path reconstruction, which is the one the serving
  // benchmarks use. `wantPath` keeps the general path, because reconstructing the walk is where
  // the cursor machinery earns itself.
  //
  // THE RULES IT MUST MATCH, read off `resolve` for a one-hop unit rather than reasoned about:
  // every hop completes the top rep (`elem` reaches `elems.length` of 1), so after hop `k` the
  // rep count IS `k` — `emit` iff `k >= min && (max === null || k <= max)`, and a further rep is
  // offered iff `max === null || k < max`. `min === 0` yields the empty walk at the seed first.
  // `completesTop` is therefore always true, which makes `isClose` simply SIMPLE mode returning to
  // the seed. The order within a hop is collision check, budget, mark, emit, descend — the
  // general loop's order, because the emission SEQUENCE is observable and a differential test
  // compares it.
  // Item 3323: `wantPath` rides the flat walk too. The stack already holds the path: frame `i`'s chosen edge is
  // `adj.edges[idx - 1]` (its `idx` was advanced past it), so the walk's vertices and edges are read off the frames at
  // each yield, sized exactly. The general matcher (`trailEndsViaUnit`) answered it before, re-resolving its cursor
  // stack with string keys per hop: `MATCH p = (a:Q)-[:E]->{1,2}(b) RETURN p` allocated 1.84 GB/run, 4 KB a row.
  const { mode, binding, params } = opts;
  const wantPath = opts.wantPath === true;
  const vertexMode = mode === 'simple' || mode === 'acyclic';
  // WALK marks nothing, so it allocates nothing. The other three need the set: `hopCollides` and
  // `hopMark` read EDGES under trail and VERTICES under simple/acyclic.
  const marks: Set<Edge | Vertex> | undefined = mode === 'walk' ? undefined : new Set();

  if (vertexMode) {
    (marks as Set<Edge | Vertex>).add(from);
  }

  if (q.min === 0) {
    yield { end: from, verts: wantPath ? [from] : [], edges: [], steps: [] };
  }

  type FlatFrame = {
    adj: FlatAdj;
    idx: number;
    // The mark this frame's entry hop added, deleted when the frame pops — the general matcher's
    // `entryMark`.
    mark: Edge | Vertex | null;
  };

  let steps = 0;
  const stack: FlatFrame[] = [
    { adj: flatAdj(graph, from, rel, binding, params), idx: 0, mark: null },
  ];

  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    const { adj } = top;

    if (top.idx >= adj.edges.length) {
      if (top.mark !== null) {
        (marks as Set<Edge | Vertex>).delete(top.mark);
      }

      stack.pop();
      continue;
    }

    const edge = adj.edges[top.idx];
    // The neighbour, derived rather than stored for a directed single-label hop (item 733).
    // Spelled as if/else rather than a nested ternary: `no-nested-ternary` is a lint gate here,
    // and a module-scope helper would put a call in the hottest loop in the file.
    let nbr: Vertex;

    if (adj.nodes === null) {
      nbr = adj.fwd ? edge.to : edge.from;
    } else {
      nbr = adj.nodes[top.idx];
    }

    top.idx += 1;
    // `stack.length` hops have been taken counting this one: the seed frame is depth 1.
    const rep = stack.length;
    const isClose = mode === 'simple' && nbr === from;

    if (!isClose && marks !== undefined && (mode === 'trail' ? marks.has(edge) : marks.has(nbr))) {
      continue;
    }

    steps += 1;

    if (steps > graph.limits.trailHops) {
      throw new LenkeError(
        'Variable-length pattern exceeded the trail budget; add a tighter bound',
        { code: ErrorCode.ResourceExhausted },
      );
    }

    // `hopMark`'s rule, spelled out: a SIMPLE close marks nothing (it emits without extending),
    // WALK marks nothing at all, TRAIL marks the EDGE and SIMPLE/ACYCLIC the target VERTEX.
    let mark: Edge | Vertex | null = null;

    if (!isClose && mode !== 'walk') {
      mark = mode === 'trail' ? edge : nbr;
    }

    if (mark !== null) {
      (marks as Set<Edge | Vertex>).add(mark);
    }

    if (rep >= q.min && (q.max === null || rep <= q.max)) {
      yield wantPath
        ? walkOfFrames(from, stack, nbr)
        : { end: nbr, verts: [], edges: [], steps: [] };
    }

    // A SIMPLE close emits but does not extend; nor does a rep that has reached `max`.
    if (isClose || !(q.max === null || rep < q.max)) {
      if (mark !== null) {
        (marks as Set<Edge | Vertex>).delete(mark);
      }

      continue;
    }

    stack.push({ adj: flatAdj(graph, nbr, rel, binding, params), idx: 0, mark });
  }
};
