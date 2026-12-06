import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr, PathPattern, Projection, RelPattern } from '../ast.js';
import { chainShapeOf, batchedPasses, oneLevelWalkWorth, walksFromStart } from './chain-shape.js';
import type { ChainShape, Level } from './chain-shape.js';
import { twoClauseReturn } from './clause-shape.js';
import { closedWalkCounts } from './closed-walks.js';
import type { CompiledExpr, CClause, Params, Row } from './core.js';
import { compileExpr, repeatsNodeVariable } from './core.js';
import { csrFor } from './csr-cache.js';
import {
  countEdgeSegment,
  liftedSegmentFilter,
  type EdgeSegment,
  aggregateSegment,
  innerEdgeWeights,
  startOnlyGate,
  stepTableSegment,
  visitKeptEdges,
  walkToLastSegment,
} from './edge-segment-walk.js';
import { endKeyIds } from './end-key-ids.js';
import { endpointCompareOf, endpointWithStart } from './endpoint-compare.js';
import { freePredicateVars } from './expr-analysis.js';
import { groupReach, MAX_SWEPT_GROUPS } from './group-reach.js';
import type { AlwaysRowsFn, RowsFn } from './hop-projection.js';
import { plainNode } from './hop-sides.js';
import { vacuousLabel } from './labels.js';
import type { SortPlan } from './ordered-rows.js';
import { elementColumn, sortRowsByColumns } from './ordered-rows.js';
import { predicateCannotRaise } from './predicate-raise.js';
import {
  columnName,
  objectKeyInterner,
  projectRow,
  resolveCount,
  valueInterner,
  valueKey,
} from './rows.js';
import { asTruth, hasAggregate } from './scalars.js';
import { groupedClauses, groupedProjection, groupedSortApplier, hopSeek } from './shortcuts.js';
import { starGroups } from './star-groups.js';
import { rankAllStrings, rankedCell, seedAggs, type StringSeeds } from './string-extrema.js';
import { labelMask } from './two-hop-key-pairs.js';
import { oneHopKeyPairCounts, twoHopKeyPairCounts, twoKeyRow } from './two-hop-key-pairs.js';
import { compileOrderedPairCount } from './two-hop-order-pairs.js';
import { propOf } from './values.js';

/**
 * `MATCH <chain of 2+ segments> RETURN min|max|count(<far>.k)` — answered by a LEVEL RECURRENCE
 * instead of a path walk (item 2010).
 *
 * **THE EXISTING RUNG IS NOT MISSING, IT IS O(paths).** `detectChainFoldedAggregate` (item 1824)
 * already admits exactly these order-invariant folds for a chain — but its own note says it "reuses
 * `detectChainProjection`'s ENTIRE GATE by handing it a synthetic projection", so it rides that
 * module's path walk. It avoids materializing rows; it still visits every path. At fanout 5 a 4-hop
 * chain over 5,000 vertices is 3,125,000 paths for ONE row.
 *
 * **THESE FOLDS DO NOT NEED THE PATHS.** `u_k(v)` — the number of length-k walks ending at `v` —
 * is computable in O(k·(|V| + |E|)), and:
 *
 *   - `min` / `max` are SET functions: they read only WHICH entries are non-zero, so multiplicity is
 *     irrelevant and one pass over the final level answers them;
 *   - `count(x)` is NOT a set function (one per PATH with a non-null `x`) but needs exactly the
 *     multiplicity the recurrence already carries: `sum over v with non-null x of u_k(v)`;
 *   - `count(DISTINCT x)` is a set function again, over the projected VALUES.
 *
 * MEASURED CEILING before building (`foldceiling-2009.mjs`, CSR and recurrence rebuilt every rep so
 * nothing is warm, answers verified against the engine):
 *
 * ```text
 *     depth    fold          engine ms   ceiling ms     ratio   agree
 *     3 hops   min(d.n)          53.04         0.23     233.6x    YES
 *     3 hops   count(d.n)        45.87         0.15     315.2x    YES
 *     4 hops   min(e.n)         288.72         0.27    1069.4x    YES
 *     4 hops   count(e.n)       251.76         0.17    1515.0x    YES
 * ```
 *
 * **`sum` AND `avg` ARE NOW ADMITTED AS A MULTIPLICITY-WEIGHTED FOLD (item 2409), AND THE
 * ARGUMENT IS AN ERROR BOUND RATHER THAN A RE-ASSOCIATION.** This paragraph used to read:
 *
 * > Writing `sum` here as `Σ u_k(v) · value(v)` is arithmetically appealing and is a DIFFERENT
 * > COMPUTATION from adding the per-path values one at a time: f64 addition is not associative, so
 * > the two disagree in the last ulp. Byte-identity with the Rust engine is a hard invariant.
 *
 * The FIRST half is still true and is not disputed: `fl(u · x)` is not `x + x + … + x`, and no
 * reordering makes it so. What changed is the SECOND half. Item 2401 (owner ruling) replaced
 * bit-identity for `sum`/`avg` with a PRECISION contract — accurate to within `n·ε·Σ|xᵢ|`, and
 * explicitly NOT bit-identical across engines — and item 2400 freed the premise underneath it.
 *
 * **AN ERROR BOUND IS SATISFIED OR NOT REGARDLESS OF WHICH OPERATIONS PRODUCE IT, AND THE WEIGHTED
 * FORM SATISFIES IT WITH ROOM TO SPARE.** Over `V` distinct reached vertices carrying `n` paths in
 * all, each `fl(u_v · x_v)` costs ONE rounding, and the outer sum over `V` terms costs at most `V`
 * more, so the total error is bounded by `(V + 1)·ε·Σ|xᵢ|`. Since `V ≤ n`, that is INSIDE
 * `n·ε·Σ|xᵢ|` — and strictly tighter than the per-path left fold, whose own worst case is the full
 * `n·ε`. So this rung is not trading accuracy for speed; at high multiplicity it is the more
 * accurate of the two.
 *
 * **DO NOT RE-PIN THE PER-PATH SUM'S EXACT BITS AS A TEST INVARIANT.** `levels-sum.test.ts` pins
 * the BOUND, not the bits, and pins the fold's own direction for within-engine determinism
 * (`parallelism-stance`), which is the guarantee item 2400 did NOT relax. Pinning the bits would
 * rebuild this refusal in a new place.
 *
 * **`collect` IS STILL REFUSED, AND FOR A REASON NO RULING TOUCHES.** Item 2404 made its
 * element order unspecified, so order is not the blocker — but a weighted fold has no way to EMIT
 * `u_v` copies of a value without materializing the list it was supposed to avoid, so there is
 * nothing to win here. It stays on the path walk.
 *
 * **AND A NON-NUMBER BAILS AT RUN TIME RATHER THAN BEING REFUSED AT COMPILE TIME** — see
 * `WEIGHTED_BAIL`. `sum` over a column holding ANY temporal is a loud data exception on the general
 * path (item 2336: the operation is chosen by looking at the whole collection), and `u · Temporal` is
 * a silent `NaN`. Whether a property holds one is not knowable until it is read, so the fold watches
 * for it and hands the query back.
 *
 * **A CHAIN PATTERN COUNTS WALKS, WHICH IS WHY THE RECURRENCE IS EXACT — and that was MEASURED,
 * not assumed.** A quantified path carries a mode (trail/acyclic), and items 2007/2008 spent two
 * items on the fact that a walk recurrence answers the wrong question there. A multi-segment PATTERN
 * has no such restriction: the engine's `count(d.n)` over a 3-hop chain reads **625000 = 5000 × 5³
 * exactly**, matching the walk recurrence, so no edge- or vertex-distinctness rule is in play.
 *
 * IT DECLINES RATHER THAN GUESSES, and the direction matters: everything it refuses falls to the
 * existing rung, so a gap in this reader is a MISSED SPEEDUP. Only admitting something it handles
 * wrongly could change an answer, which is why the admission below is strictly narrower than
 * `detectChainProjection`'s: no relationship variable, no inline properties, no clause `WHERE`, no
 * union types, and the fold's argument must read only the FAR node.
 */
/** The evaluation environment the fold's argument reads — one binding, reused per vertex. */
type FoldEnv = { binding: Map<string, unknown>; params: Params; graph: Graph };

/**
 * The multiplicity vector after walking every level.
 *
 * THE LABEL MASK IS APPLIED PER LEVEL, which is what lets this admit a labelled chain rather than
 * depending on the label being vacuous. `(a:T)-[:E]->(b:Q)-[:E]->(c:T)` zeroes every non-`Q` entry
 * after the first step, so a filtering intermediate label narrows the walk exactly as the general
 * path would. A rung that ignored those labels would OVER-count, which is the one way this module
 * could produce a wrong answer rather than merely decline.
 */
export const levelWalk = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  // Item 2936: a start-only `WHERE` as a per-start keep. A start it drops seeds 0, so none of its walks count.
  startKeep?: (v: Vertex) => boolean,
  // Item 2999: a per-LEVEL keep (index i gates the vertex level i lands on): a middle node's `WHERE`.
  keeps?: readonly (((v: Vertex) => boolean) | undefined)[],
): {
  u: Float64Array;
  order: readonly Vertex[];
} => {
  // ONE unlabelled level from EVERY vertex (item 2811): the walk count into each vertex is its in-degree over
  // the level's type, read off the in-adjacency in O(V) instead of scattering over all E edges — and with no
  // start-label test per vertex. `u` is indexed by the `order` returned beside it, as every caller reads it.
  if (
    startKeep === undefined &&
    keeps === undefined &&
    levels.length === 1 &&
    levels[0].label === undefined &&
    vacuousOrAbsent(graph, startLabel)
  ) {
    const { off, order } = csrFor(graph, levels[0].forward, [levels[0].type]);
    const u = new Float64Array(order.length);

    for (let v = 0; v < order.length; v += 1) {
      u[v] = off[v + 1] - off[v];
    }

    return { u, order };
  }

  // Every level shares one vertex ordering: `csrFor` builds `order` from `graph.verticesById` for
  // EVERY direction and type set, so slot `i` is the same vertex in all of them.
  const first = csrFor(graph, !levels[0].forward, [levels[0].type]);
  let u = new Float64Array(first.order.length);
  let next = new Float64Array(first.order.length);

  for (let i = 0; i < first.order.length; i += 1) {
    const v = first.order[i];

    u[i] =
      (startLabel === undefined || v.labelSet.has(startLabel)) && (startKeep?.(v) ?? true) ? 1 : 0;
  }

  for (const [li, level] of levels.entries()) {
    const { off, nbr, order } = csrFor(graph, !level.forward, [level.type]);

    next.fill(0);

    for (let v = 0; v < order.length; v += 1) {
      const m = u[v];

      if (m === 0) {
        continue;
      }

      const end = off[v + 1];

      for (let k = off[v]; k < end; k += 1) {
        next[nbr[k]] += m;
      }
    }

    if (level.label !== undefined) {
      const want = level.label;

      for (let v = 0; v < order.length; v += 1) {
        if (next[v] !== 0 && !order[v].labelSet.has(want)) {
          next[v] = 0;
        }
      }
    }

    const keep = keeps?.[li];

    if (keep !== undefined) {
      for (let v = 0; v < order.length; v += 1) {
        if (next[v] !== 0 && !keep(order[v])) {
          next[v] = 0;
        }
      }
    }

    const swap = u;

    u = next;
    next = swap;
  }

  return { u, order: first.order };
};

/**
 * A `WHERE` that is EXACTLY `start <> far` / `start = far` (either operand order), item 2972: `'neq'` / `'eq'`;
 * `undefined` when there is no `WHERE`; `null` for any other `WHERE` (the caller's own gates decide those).
 */
/** The fresh far-node name a closed chain is opened with: a NUL cannot appear in a parsed identifier. */
const CLOSE_VAR = '\u0000close';

/**
 * Item 3137: `(a)-…->(a)` as `(a)-…->(<fresh>) WHERE a = <fresh>`, or `m` unchanged when the chain is not closed, or
 * `null` (decline) when it is closed in a form this does not open: a `WHERE` already present, a constrained closing
 * node (label, properties, inline `WHERE`), or the start name used anywhere else in the pattern.
 */
const openClosedChain = (m: Clause): Clause | null => {
  if (m.kind !== 'match' || m.patterns.length !== 1) {
    return m;
  }

  const [pattern] = m.patterns;
  const startVar = pattern.start.variable;
  const last = pattern.segments.at(-1);

  if (startVar === undefined || last === undefined || last.node.variable !== startVar) {
    return m;
  }

  const inner = pattern.segments.slice(0, -1);

  if (
    m.where !== undefined ||
    last.node.label !== undefined ||
    !plainNode(last.node) ||
    last.rel.variable === startVar ||
    inner.some((seg) => seg.node.variable === startVar || seg.rel.variable === startVar)
  ) {
    return null;
  }

  return {
    ...m,
    patterns: [
      {
        ...pattern,
        segments: [...inner, { ...last, node: { ...last.node, variable: CLOSE_VAR } }],
      },
    ],
    where: {
      kind: 'compare',
      op: '=',
      left: { kind: 'var', name: startVar },
      right: { kind: 'var', name: CLOSE_VAR },
    },
  };
};

/**
 * Item 3137: the clause list with its ONE closed chain opened (`openClosedChain`), or `null` when there is none, or it
 * cannot be opened, or another node variable still repeats. `compileLinear` hands every detector an EMPTY list for a
 * pattern repeating a node variable (a self-join the fast paths answer wrongly), so `(a)-[:F]->(b)-[:F]->(c)-[:F]->(a)
 * RETURN count(*)` took the general matcher at 275 ms while `… ->(z) WHERE a = z` read 28 on item 2972's rung. This list
 * is offered to `detectChainStarCount` ALONE: its `WHERE start = far` reading is the one route whose admission was
 * written for exactly this equality. Every other detector still sees the empty list.
 */
export const openClosedChainClauses = (clauses: readonly Clause[]): Clause[] | null => {
  const opened: Clause[] = [];
  let changed = false;

  for (const c of clauses) {
    const o = openClosedChain(c);

    if (o === null) {
      return null;
    }

    changed ||= o !== c;
    opened.push(o);
  }

  return changed && !repeatsNodeVariable(opened) ? opened : null;
};

/**
 * `WHERE start <> far` / `start = far` over a chain's walk counts `u` (item 2972): a walk's far vertex EQUALS its
 * start exactly when the walk is CLOSED, so per start `s` the closed walks at `s` are subtracted (`neq`) or are the
 * whole count (`eq`). The comparison is element identity, the general path's `=` / `<>` on two bound vertices, and
 * both are always bound here, so UNKNOWN cannot arise. A closed walk is enumerated over the same per-level tables
 * and label masks `levelWalk` uses, so it counts exactly the walks `u` counted.
 */
const endpointAdjust = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  u: Float64Array,
  order: readonly Vertex[],
  // Item 3398: or `{ op, keep }` — only the starts a start gate KEEPS contribute closed walks (`u` already excludes the
  // rest).
  adjust: 'eq' | 'neq' | Readonly<{ op: 'eq' | 'neq'; keep: (v: Vertex) => boolean }>,
): Float64Array => {
  const op = typeof adjust === 'string' ? adjust : adjust.op;
  const keep = typeof adjust === 'string' ? undefined : adjust.keep;
  // Item 3033: closed walks met from the last hop's side (`closed-walks.ts`), not enumerated in full.
  const closed = closedWalkCounts(graph, levels, startLabel);
  const out = op === 'neq' ? u : new Float64Array(u.length);

  for (let s = 0; s < order.length; s += 1) {
    if (
      (startLabel !== undefined && !order[s].labelSet.has(startLabel)) ||
      (keep !== undefined && !keep(order[s]))
    ) {
      continue;
    }

    out[s] = op === 'neq' ? out[s] - closed[s] : closed[s];
  }

  return out;
};

/**
 * Is this label name absent, or carried by EVERY vertex?
 *
 * `vacuousLabel` TAKES A `LabelExpr`, and the chain shape carries plain NAMES — so the expr is
 * synthesized rather than the test re-implemented. Item 1549 found a hand-rolled copy of this test
 * handling only one of `LabelExpr`'s five kinds.
 */
const vacuousOrAbsent = (graph: Graph, name: string | undefined): boolean =>
  name === undefined || vacuousLabel(graph, { kind: 'label', name });

/**
 * Is EVERY label on this chain vacuous or absent? — the rung's execution-time decline, as a pure
 * function (item 2087).
 *
 * **EXPORTED AND UNIT-TESTED BECAUSE A ROUTE CHOICE IS ANSWER-EQUIVALENT.** Both routes return
 * the same count, so a mutation round found FIVE survivors here — a decline that never fires, one
 * that always fires, one ignoring the levels, one ignoring the start, and a `vacuousOrAbsent` stuck
 * at `true`. Every one is a pure PERF change and no differential test can see it. The repo's rule for
 * exactly this ("extract the arithmetic as a pure fn and unit-test it") is the only thing that gives
 * it teeth.
 *
 * THE SEMANTICS: `true` means `countShortcut` should keep the query — all labels elide, so its
 * unfiltered CSR arm answers at 12.57 ms/rep against this rung's ~20. `false` means a label really
 * filters, where that rung falls to a per-edge tally at 94.01 and this one answers at 19.21.
 */
export const chainLabelsAllVacuous = (
  graph: Graph,
  startLabel: string | undefined,
  levels: readonly { readonly label: string | undefined }[],
): boolean =>
  vacuousOrAbsent(graph, startLabel) && levels.every((l) => vacuousOrAbsent(graph, l.label));

/**
 * `MATCH <chain of 2+ segments> RETURN count(*)` — the PATH count, straight off the level recurrence
 * (item 2087).
 *
 * **WHY THIS EXISTS: THE SIMPLER SPELLING WAS 4.58x SLOWER THAN THE HARDER ONE.**
 * `detectChainFoldLevels` next door answers `count(<far>.k)` over this same recurrence and applies the
 * label mask per level, so it admits a LABELLED chain. `count(*)` was rejected one line into its gate
 * (`agg.expr.star`) and fell to the per-edge tally the moment a label stopped being vacuous. Measured
 * at 200,000 vertices, the same chain, same answer (200,000):
 *
 * ```text
 *                      vacuous label   REAL label
 *     count(*)             12.57          94.01      <- 7.48x mode penalty
 *     count(c.k)           20.02          20.51      <- flat; it had this rung
 * ```
 *
 * So with a real label the query doing strictly LESS work (no null test per reached vertex) cost 4.58x
 * the one doing more. CLAUDE.md's "equivalent spellings must cost the same" in its sharpest form —
 * these two are not equivalent, which makes the inversion worse rather than excusable.
 *
 * `count(*)` IS `sum(u)` AND NOTHING ELSE. The recurrence's multiplicity vector after the final
 * level holds, per vertex, the number of label-satisfying paths ending there — so the total is their
 * sum. No `argFn`, no far variable, no null test: that is why this is a separate detector rather than
 * a branch in its neighbour, whose every remaining field exists to serve a projected value.
 *
 * THE START AND EVERY INTERMEDIATE LABEL ARE ALREADY HANDLED by `levelWalk` — the start as the
 * seed mask, each level's target label as a post-step zeroing. A reader checking this rung's
 * correctness should check THAT function, not this one.
 */
export const detectChainStarCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  /*
   * NOT an `AlwaysRowsFn`: the returned closure DECLINES at execution time, because vacuity is a
   * property of the graph. `undefined` rather than `null` is deliberate — it is exactly
   * `varLengthCount`'s convention, which sits one rung above for the same reason ("cannot decide at
   * COMPILE time whether a depth-4 trail's endpoint label is vacuous"), and the caller's fall-through
   * already tests `!== undefined`.
   */
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  // Item 2972: a `WHERE start <> far` / `start = far` is read off the walk counts; any other `WHERE` declines below.
  // Item 3398: ANDed with conjuncts reading only the start, which gate the starts. Item 3399: ONE segment too (the
  // closed walks are then the start's self-loops); `bare` is used only beside an endpoint comparison.
  const bare = chainShapeOf(withoutWhere(m), 1);
  const split =
    bare === null
      ? null
      : endpointWithStart(
          m,
          bare.pattern.start.variable,
          bare.pattern.segments.at(-1)?.node.variable,
        );
  const endpoint = split === null ? null : split.endpoint;
  const startGate = split?.startGate;
  const startVar = bare?.pattern.start.variable;

  /*
   * **TWO SEGMENTS MINIMUM, AND ONE SEGMENT WAS TRIED AND REFUTED (item 2088).** `hopall`
   * (`MATCH (a:P)-[:E]->(b:P) RETURN count(*)`) is a 5.35x MIXED-mode cliff whose profile is 55% label
   * test, so a one-level recurrence looked like the same win this rung took for two hops. Measured at
   * 100,000 vertices, MIXED, both arms asserted to the same answer:
   *
   * ```text
   *     FANOUT    recurrence   per-edge tally
   *       1          8.80          4.22        <- tally wins 2.09x
   *       3          9.80          7.58        <- tally wins 1.29x
   *       6         12.23         13.08        <- recurrence wins 1.07x
   * ```
   *
   * **THE RECURRENCE'S ADVANTAGE IS ABOUT HOP COUNT, NOT LABELS.** A per-edge tally over k hops
   * walks every PATH, which is superlinear in k; the recurrence is O(k·(|V|+|E|)). At ONE hop the
   * tally is already linear, so there is nothing to beat — and the recurrence additionally pays two
   * `Float64Array` allocations and two full |V| mask passes, which at FANOUT=1 is the SAME number of
   * label tests the tally does per endpoint. It only pulls ahead past FANOUT≈6 and then by 1.07x.
   */
  // Item 3126: ONE segment too, behind `oneLevelWalkWorth`'s run-time policy below.
  const shape = endpoint === 'eq' || endpoint === 'neq' ? bare : chainShapeOf(m, 1);

  if (shape === null) {
    return null;
  }

  const { levels, startLabel } = shape;
  const proj = cret.projection;

  /*
   * **`count(*)` IS NOT IN `foldedAggs`, AND THE FIRST VERSION OF THIS GATE LOOKED THERE.** A
   * folded aggregate carries an EXPRESSION to fold; a star has no argument, so `foldedAggs` is
   * `undefined` for `count(*)` and the gate declined every query it was written for. The flag that
   * means "every aggregate here is `count(*)`" is `countedGroups`, which `core.ts` derives with
   * `everyAggregateIsCountStar` over both the items AND the ORDER BY keys, and which also implies no
   * `HAVING`.
   *
   * The diagnosis was an INSTRUMENTED BUILD printing each gate's inputs, not a reading of the
   * code: timing cannot tell a declined rung from a starved one, and the field name alone looks
   * plausible either way.
   */
  // Item 3238: `countsAreBare`, not `countedGroups`: the item must BE `count(*)`, not an expression over it.
  if (!proj.aggregating || !proj.countsAreBare || proj.items.length !== 1) {
    return null;
  }

  if (proj.star || proj.distinct || ret.projection.items.length !== 1) {
    return null;
  }

  /*
   * A GROUPED count is a DIFFERENT shape and `chainGroupedLevels` owns it — `sum(u)` is one total,
   * not one per group.
   */
  /*
   * CONDITIONALLY REDUNDANT AND KEPT (item 2467). Dropping it moves NOTHING: a grouped projection
   * carries two items, so the `items.length !== 1` test above already refuses it. Measured by
   * applying the mutant alone and sweeping candidate shapes — no verdict flipped.
   *
   * It stays because it states a different fact. `items.length !== 1` is about the projection's
   * WIDTH; this is about whether a GROUP KEY exists, and a future one-column grouped form (a bare
   * `GROUP BY` whose key is not projected) would pass the width test while still needing refusal.
   */
  if ((proj.groupKeys?.length ?? 0) > 0) {
    return null;
  }

  /*
   * `SKIP`/`LIMIT` ARE REFUSED, AND `LIMIT 0` IS WHY. This rung returns its one row
   * unconditionally, so a `LIMIT 0` — which must yield NO rows — would be a wrong answer, not a slow
   * one. `ORDER BY` over a single row cannot reorder anything, but it travels with them here and
   * costs nothing to refuse alongside.
   */
  if (proj.skip !== undefined || proj.limit !== undefined || (proj.orderBy?.length ?? 0) > 0) {
    return null;
  }

  const outName = proj.items[0].name;

  return (graph: Graph, params: Params) => {
    /*
     * **AN EXECUTION-TIME DECLINE, AND IT IS WHAT MAKES THIS SAFE TO PUT ABOVE `countShortcut`.**
     * Vacuity is a property of the GRAPH, not of the query, so it cannot be decided when this rung is
     * compiled. When every label is vacuous, `effectiveLabel` elides them all and `countShortcut`
     * reaches `twoHopUnfilteredCsrCount` — **12.57 ms/rep against this rung's ~20**. Returning `null`
     * hands those queries back to it unchanged; only the non-vacuous case, which it answers with a
     * per-edge tally at **94.01**, lands here.
     *
     * This is `var-length-count.ts`'s established pattern ("the closure can test `vacuousLabel`
     * with the graph in hand and fall back"), not a new one — and `vacuousLabel` is CALLED rather
     * than re-derived, because it is the one reader that knows the compound label kinds (item 1549
     * found four of five spellings unhandled in a copy).
     */
    // An endpoint comparison has no other rung to hand back to, so it never takes the vacuity decline.
    if (
      endpoint !== 'eq' &&
      endpoint !== 'neq' &&
      chainLabelsAllVacuous(graph, startLabel, levels)
    ) {
      return undefined;
    }

    if (levels.length === 1 && !oneLevelWalkWorth(graph, levels[0])) {
      return undefined;
    }

    const keep = startKeepOf(startGate, startVar, params, graph);
    const walked = levelWalk(graph, levels, startLabel, keep);
    const u =
      endpoint === 'eq' || endpoint === 'neq'
        ? endpointAdjust(
            graph,
            levels,
            startLabel,
            walked.u,
            walked.order,
            keep === undefined ? endpoint : { op: endpoint, keep },
          )
        : walked.u;
    let total = 0;

    /*
     * AN INDEXED LOOP, AND THE LINT'S `prefer-for-of` IS DISABLED ON MEASUREMENT, not taste.
     * Summing a 200,000-element `Float64Array`, medians of 14:
     *
     *     indexed   0.122 ms
     *     for...of  1.739      <- 14.3x, the iterator protocol per element
     *     reduce    1.577
     *
     * 1.6 ms is ~8% of this query at that size, so the suggested form would give back a tenth of
     * what this rung wins. A typed array is the one case where `for...of` is not free.
     */
    // eslint-disable-next-line @typescript-eslint/prefer-for-of -- 14.3x; see the note above
    for (let i = 0; i < u.length; i += 1) {
      total += u[i];
    }

    return [{ [outName]: total }];
  };
};

/**
 * The DISTINCT values of a far-end expression, straight off the level recurrence — item 2119.
 *
 * **IT KEEPS NULL AND `foldLevel` DROPS IT, AND THAT IS NOT A STYLE DIFFERENCE.** `count(DISTINCT x)`
 * counts non-null values; `RETURN DISTINCT x` treats NULL as a present value and emits one row for it.
 * Verified on a graph with reachable far vertices variously missing the key, holding `null`, and holding
 * values:
 *
 * ```text
 *     RETURN DISTINCT c.n   ->  [{"n":null},{"n":2},{"n":1}]    three rows, null INCLUDED
 *     count(DISTINCT c.n)   ->  [{"c":2}]                        nulls EXCLUDED
 * ```
 *
 * So this cannot reuse `foldLevel`'s loop with a flag: the `cell === null` skip there is load-bearing
 * for its own semantics, and sharing it would make one of the two silently wrong. That is the same trap
 * `detectChainDistinctCount`'s header records ("`distinctRows(rows).length` would be a silent wrong
 * answer").
 *
 * MULTIPLICITY IS IRRELEVANT, exactly as for `min`/`max`: the distinct SET of a multiset is the
 * distinct set of its support, which is why this is expressible without the paths at all.
 *
 * ROW ORDER IS VERTEX ORDER, which is unspecified for a `DISTINCT` projection with no `ORDER BY`
 * (`order-is-unspecified`) — the general path's order is its own and neither is the answer.
 */
/**
 * The ONE-COLUMN arm of {@link distinctLevel}, kept separate — item 2120.
 *
 * **MEASURED: FOLDING IT INTO THE N-COLUMN LOOP COST THE ONE-COLUMN SHAPE 1.30x.** Item 2119 shipped
 * this path at 17.3 ms; widening `distinctLevel` to N columns put a per-column loop, a `cells` array and
 * a string concat on it and it read **22.5 ms, twice in each of two alternated rounds** — against a 24.1x
 * gain on the two-column spelling. One column is the commoner spelling, so it keeps its own loop
 * rather than paying for the general one.
 *
 * A SEPARATE FUNCTION, NOT A BRANCH IN THE LOOP — item 159's rule, which this repo has measured at
 * 1.6x for a per-row branch ahead of a hot body. The two are chosen ONCE per query, in `distinctLevel`.
 */
/**
 * THE PRIMITIVE ARM of {@link distinctLevelOne}: dedupes on the RAW value in a `Set`, with no key
 * string at all. Returns `null` the moment it meets an object, because from there a raw `Set` is
 * wrong — and the caller then runs the keyed arm from scratch.
 *
 * ## WHY A RAW `Set` IS EXACTLY EQUIVALENT FOR PRIMITIVES, case by case
 *
 * `valueKey` is the engine's ONE definition of distinctness, shared with `UNION`/`EXCEPT`/
 * `INTERSECT` and matched byte-for-byte by the Rust engine, so "use a `Set` instead" is a claim
 * about equivalence and not a simplification. It holds for every primitive, and the two cases its
 * own comments warn about are the two that agree most exactly:
 *
 *     -0 and 0      `valueKey` returns `n${v}` and `String(-0)` is "0", so both key `n0`.
 *                   A `Set` uses SameValueZero, where -0 and +0 are ALREADY one entry. SAME.
 *     NaN           `valueKey` returns `#NaN`. SameValueZero makes NaN equal to itself, so a
 *                   `Set` holds one entry. SAME. (`Infinity` and `-Infinity` differ in both.)
 *     string        `s${v}`, and distinct strings are distinct `Set` entries. SAME.
 *     boolean       `bT`/`bF`. SAME.
 *     null          `N`; one `Set` entry. SAME.
 *     undefined     `jundefined`, which is NOT `N` — and `undefined` is not `null` in a `Set`
 *                   either, so the pair stays split the same way. SAME.
 *     cross-type    `valueKey` prefixes by type, so `n1` and `s1` differ; `1 !== '1'` in a `Set`.
 *                   SAME.
 *     OBJECT        `valueKey` keys an element by `@id`, a list and a record by RECURSION, and a
 *                   temporal by its fields. A `Set` keys every object by IDENTITY. **DIFFERENT**,
 *                   and the only case that is — hence the bail.
 *
 * `bigint` and `symbol` are outside the value model (`bigint` is an `E_INVALID_VALUE` on ingest),
 * so they cannot reach here; they would key `j…` and compare by value in a `Set` anyway.
 *
 * ## THE BAIL RESTARTS RATHER THAN BRANCHING PER ROW
 *
 * This file's own rule, from `distinctLevelOne`'s note: *"A SEPARATE FUNCTION, NOT A BRANCH IN THE
 * LOOP — item 159's rule, which this repo has measured at 1.6x for a per-row branch ahead of a hot
 * body."* So the mode is not switched mid-loop and no accumulated state is converted: on the first
 * object this returns `null` and the caller runs the keyed arm over the whole pass again.
 *
 * The cost of that restart falls ONLY on an object-valued column, which is the rarer spelling and
 * already pays `valueKey`'s recursion per row. Converting in place instead would have needed the
 * raw values re-keyed, and `rows` cannot supply them: it stores `cell ?? null`, so a column holding
 * `undefined` would re-key as `N` and silently merge two groups that `valueKey` keeps apart.
 */
const distinctLevelOneRaw = (pass: {
  readonly u: Float64Array;
  readonly order: readonly Vertex[];
  readonly env: FoldEnv;
  readonly binding: Map<string, unknown>;
  readonly farVar: string;
  readonly name: string;
  readonly fn: CompiledExpr;
}): Row[] | null => {
  const { u, order, env, binding, farVar, name, fn } = pass;
  const seen = new Set<unknown>();
  const rows: Row[] = [];

  for (let v = 0; v < order.length; v += 1) {
    if (u[v] === 0) {
      continue;
    }

    binding.set(farVar, order[v]);

    const cell = fn(env);

    // The ONE case a raw `Set` gets wrong. `null` is a primitive here and keys fine.
    if (typeof cell === 'object' && cell !== null) {
      return null;
    }

    if (seen.has(cell)) {
      continue;
    }

    seen.add(cell);
    rows.push({ [name]: cell ?? null });
  }

  return rows;
};

const distinctLevelOne = (pass: {
  readonly u: Float64Array;
  readonly order: readonly Vertex[];
  readonly env: FoldEnv;
  readonly binding: Map<string, unknown>;
  readonly farVar: string;
  readonly name: string;
  readonly fn: CompiledExpr;
}): Row[] => {
  const { u, order, env, binding, farVar, name, fn } = pass;
  const seen = new Set<string>();
  const rows: Row[] = [];

  for (let v = 0; v < order.length; v += 1) {
    if (u[v] === 0) {
      continue;
    }

    binding.set(farVar, order[v]);

    const cell = fn(env);
    const key = valueKey(cell);

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    rows.push({ [name]: cell ?? null });
  }

  return rows;
};

const distinctLevel = (
  pass: Omit<FoldPass, 'name' | 'distinct' | 'argFn'> & {
    /*
     * N COLUMNS SINCE ITEM 2120, not one. The multi-column spelling had the SAME defect as the
     * one-column one and bigger: `RETURN DISTINCT c.n, c.k` over two hops cost **951.0 ms where one hop
     * costs 37.5 and depth zero 18.1 — for identical 5,141 rows**.
     */
    readonly cols: readonly { readonly name: string; readonly fn: CompiledExpr }[];
  },
): Row[] => {
  const { u, order, cols, env, binding, farVar } = pass;

  /*
   * THE ONE-COLUMN SPECIALIZATION, chosen ONCE here rather than per row. See `distinctLevelOne`: the
   * general loop below costs that shape 1.30x, measured.
   */
  if (cols.length === 1) {
    const one = { u, order, env, binding, farVar, name: cols[0].name, fn: cols[0].fn };

    /*
     * THE PRIMITIVE ARM FIRST (item 2424). It dedupes on the raw value and allocates NO key string,
     * which is the whole win: the keyed arm allocated exactly ONE string per element — measured at
     * 200,000 allocations for 200,000 elements, 1.01 per element, with peak memory growing n^1.78.
     *
     * Measured at N=400,000, depth 1, one shape per process, both arms rebuilt:
     *
     *     keyed       37.36 ms vacuous   37.23 ms MIXED    202,326 allocations (1.01/element)
     *     raw Set     26.01 ms           24.44 ms            2,444 allocations (0.01/element)
     *
     * `null` means it met an OBJECT, where a raw `Set` keys by identity and `valueKey` by value —
     * the keyed arm then runs the whole pass again. See `distinctLevelOneRaw` for the full
     * case-by-case equivalence argument and why it restarts rather than converting.
     */
    return distinctLevelOneRaw(one) ?? distinctLevelOne(one);
  }

  const seen = new Set<string>();
  const rows: Row[] = [];

  for (let v = 0; v < order.length; v += 1) {
    if (u[v] === 0) {
      continue;
    }

    binding.set(farVar, order[v]);

    /*
     * `valueKey` IS THE ONE DEFINITION OF DISTINCTNESS in this engine — shared with
     * `UNION`/`EXCEPT`/`INTERSECT` and matched byte-for-byte by the Rust engine. A second keying here
     * would diverge on exactly the hard values (`-0` against `0`, `NaN`, an element keyed by id).
     *
     * THE MULTI-COLUMN KEY IS `rowKeyOf`'s ALGORITHM, not a new one: `Object.values(row).map(valueKey)
     * .join('\x01')`. It is computed from the CELLS rather than by building a row first and calling
     * `rowKeyOf`, which would allocate the row even for a duplicate — and `chain-distinct-levels.test.ts`
     * asserts the ANSWERS against the general path for the values that make keying hard, because items
     * 1561 and 1562 each shipped a silent answer change in exactly this area.
     *
     * **THE `\u0001` SEPARATOR'S MUTANT SURVIVES, AND THE REASON IS WORTH KNOWING BEFORE ANYONE
     * REMOVES IT.** Dropping it changes no answer, because `valueKey` PREFIXES every value with a type
     * tag — so `('ab','c')` keys as `sabsc` and `('a','bc')` as `sasbc`, and the tag is itself the
     * boundary. It stays anyway: `rowKeyOf` joins with `\u0001`, these keys live in the same
     * conceptual space, and a future `valueKey` that dropped the prefix for some type would make the
     * separator load-bearing again with nothing to catch it. The cost is one character per extra column.
     */
    const cells: unknown[] = [];
    let key = '';

    for (const [i, col] of cols.entries()) {
      const cell = col.fn(env);

      cells.push(cell);
      key = i === 0 ? valueKey(cell) : `${key}\u0001${valueKey(cell)}`;
    }

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    /*
     * `?? null` IS DEFENSIVE AND ITS MUTANT SURVIVES — recorded rather than left unexplained. `propOf`
     * already yields NULL for an absent property, so `argFn` cannot return `undefined` for the shapes
     * this gate admits and the coalesce is unreachable. It stays because the alternative is a reader
     * having to re-derive that `argFn` can never produce `undefined`: the cost is one `??` on a path that
     * runs once per DISTINCT value, not per path.
     */
    const row: Row = {};

    for (const [i, col] of cols.entries()) {
      // `?? null` MATCHES `propOf`: an absent property is NULL in ISO GQL. Defensive for a property
      // read (which already nulls) and NOT for an arbitrary expression, which can yield `undefined`.
      row[col.name] = cells[i] ?? null;
    }

    rows.push(row);
  }

  return rows;
};

/**
 * `MATCH <chain of 2+ segments> RETURN DISTINCT <far>.<k>` — the distinct SET off the recurrence
 * (item 2119).
 *
 * **WHY: THE ROW SPELLING COST 27x ITS OWN `count(DISTINCT)` TWIN FOR THE SAME VALUES.** Both must
 * build the same distinct set; the count then reports its size, which is free on top. Measured at
 * 200,000 vertices / 600,000 edges, both answering the same 97 distinct values:
 *
 * ```text
 *     hop2  count(DISTINCT c.n)    18.8 ms    1 row     <- had this recurrence
 *     hop2  RETURN DISTINCT c.n   517.5      97 rows    <- 27x, claimed by `hop2Projection` alone
 *     hop1  RETURN DISTINCT b.n    19.7      97         <- one hop was already fine
 *     hop3  RETURN DISTINCT d.n  1610.8      97
 * ```
 *
 * So the row-returning spelling paid 27x to do strictly LESS work than its count twin. Item 2118
 * found it in the CONTROLS of an unrelated question.
 *
 * IT MUST SIT ABOVE `hop2Projection`, which claims this shape today and is the 517 ms. A narrow gate
 * above a broad rung is item 1583's own fix shape; the risk item 418 names (a branch ahead of a hot
 * dispatch costing the shape it does not claim 1.12x) is why the gate below refuses everything it has
 * not measured.
 */
export const detectChainDistinctLevels = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | null) | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;

  /*
   * ONE HOP IS ADMITTED HERE TOO (item 2423), for the reason item 2421 admitted it to the fold next
   * door: `distinctProjection` dedupes WHILE WALKING and sits behind `hop-projection.ts`'s vacuity
   * gates, so one off-label vertex costs it its arm; this pass tests the label PER VERTEX in
   * `levelWalk` and is indifferent to it. Measured at N=400,000, depth 1, both arms rebuilt:
   *
   *     distinctProjection    41.12 ms vacuous   90.88 ms with ONE off-label vertex   2.21x cliff
   *     this pass             37.88 ms vacuous   37.52 ms                             no cliff
   *
   * **2.42x on a realistic schema and 1.09x on a vacuous one, so unlike item 2421 there is no arm
   * where this loses.** It also removes the 1.80x depth-1 INVERSION item 2415 flagged under MIXED:
   * one hop now reads 37.5 against two hops' 46.4, the right way round.
   *
   * NO PRECEDENCE GATE IS NEEDED, unlike item 2421's: `clauses.ts` tests `chainDistinctLevels` at
   * line 1790 and `distinctProjection` at 1899, so this pass already wins when it is willing.
   */
  // Item 3413: a WHERE reading only the START gates the level walk's starts (`startOnlyGate`, item 3407's rule).
  const shape = m.kind === 'match' ? chainShapeOf(withoutWhere(m), 1) : null;

  if (shape === null) {
    return null;
  }

  const startGate = startOnlyGate(
    m.kind === 'match' ? m.where : undefined,
    shape.pattern.start.variable,
  );

  if (startGate === null) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const proj = cret.projection;

  /*
   * ONE COLUMN, `DISTINCT`, NOT AGGREGATING, AND NOTHING AFTER IT. Each clause is a shape this rung
   * has measured: a second column needs a joint key (the multi-column case is separately open), an
   * aggregate belongs to the fold next door, and `ORDER BY`/`SKIP`/`LIMIT` make row order decide WHICH
   * rows survive — which a vertex-order pass may not.
   */
  if (
    !proj.distinct ||
    proj.aggregating ||
    proj.star ||
    proj.items.length === 0 ||
    (proj.orderBy?.length ?? 0) > 0 ||
    proj.items.some((it) => it.isAgg) ||
    ret.projection.skip !== undefined ||
    ret.projection.limit !== undefined
  ) {
    return null;
  }

  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (farVar === undefined) {
    return null;
  }

  /*
   * **THE ITEM MUST READ ONLY THE FAR VARIABLE, AND THIS IS CHECKED RATHER THAN ASSUMED.** The pass
   * binds `farVar` and nothing else, so an item reading the START (`RETURN DISTINCT a.n`) would evaluate
   * against an unbound name — a silent wrong answer, not a decline. `foldLevel`'s neighbour states
   * this requirement in a comment and does not test it; ~~its argument comes from an aggregate whose
   * lowering already bounded it, and this one's does not~~ — **THAT EXCUSE WAS WRONG AND COST A
   * WRONG ANSWER (item 2410).** Nothing in `compileProjection` bounds an aggregate's argument to the
   * pattern's far end: `count(a.n)` lowers to a `foldedAggs` entry like any other and answered 0 over
   * 1,280,000 paths. The neighbour now runs the same test this one does.
   */
  /*
   * EVERY column must read ONLY the far variable (item 2120 widened this from one). The pass binds
   * `farVar` and nothing else, so a column reading the START would evaluate against an unbound name — a
   * silent wrong answer, not a decline.
   */
  for (const item of ret.projection.items) {
    const reads = freePredicateVars(item.expr);

    if (reads.size !== 1 || !reads.has(farVar)) {
      return null;
    }
  }

  const cols = proj.items.map((it) => ({ name: it.name, fn: it.fn }));

  const cstart =
    twoClause.cfirst.kind === 'match' ? twoClause.cfirst.patterns[0]?.start : undefined;
  const startLabelExpr = pattern.start.label;

  return (graph: Graph, params: Params) => {
    // Item 3413: a start gate an INDEX can seek is the general path's (a selective indexed gate read 0.0 ms there
    // against this pass's flat level walk, ~12 ms): decline at run time, as `hopProjection` seeds (`hopSeek`).
    if (
      startGate !== undefined &&
      hopSeek(graph, cstart, startLabelExpr, { binding: new Map(), params, graph }) !== undefined
    ) {
      return null;
    }

    const { u, order } = levelWalk(
      graph,
      levels,
      startLabel,
      startKeepOf(startGate, pattern.start.variable, params, graph),
    );
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };

    return distinctLevel({ u, order, cols, env, binding, farVar });
  };
};

/** The clause with its `WHERE` removed, for reading the SHAPE only (item 2918). */
export const withoutWhere = (m: Clause): Clause =>
  m.kind === 'match' && m.where !== undefined ? { ...m, where: undefined } : m;

/**
 * The far-only `WHERE` as a per-vertex gate (item 2918): `undefined` when there is none, `null` when it
 * reads anything but `farVar` (the rung declines), else the compiled predicate. The fold keeps a vertex
 * when `asTruth(gate) === true`, the general path's own filter rule, so UNKNOWN and FALSE both drop.
 */
const farGateOf = (m: Clause, farVar: string): CompiledExpr | undefined | null => {
  const where = m.kind === 'match' ? m.where : undefined;

  if (where === undefined) {
    return undefined;
  }

  const reads = freePredicateVars(where);

  return reads.size === 1 && reads.has(farVar) ? compileExpr(where) : null;
};

/**
 * The aggregates this rung folds, and WHY each is here (item 2409 widened the first line).
 *
 * ```text
 *   min / max        SET functions over the support   multiplicity irrelevant
 *   count(x)         one per PATH                     multiplicity IS the tally
 *   count(DISTINCT)  a set over the VALUES            multiplicity irrelevant
 *   sum / avg        Σ u_v · x_v                       multiplicity is the WEIGHT   <- item 2409
 *   collect          needs u_v copies emitted         nothing to win, refused
 * ```
 *
 * `sum`/`avg` arrive with `proj.foldedAggs` UNDEFINED, because the shared `foldFor` carries no
 * entry for them — so this rung compiles their argument itself. That is deliberate and item 2159's
 * rule: `foldFor`'s result is read by call sites (`node-scan.ts`, `core.ts`'s grouped path) which
 * infer ORDER-INSENSITIVITY from foldability, and a weighted sum is not order-insensitive in its
 * bits. Widening `foldFor` would hand this fold to every one of them unexamined.
 */
/**
 * The match's `WHERE` as a START gate and a FAR gate (item 2936): `null` declines. Item 2933's split, with the
 * start in the key's place: every walk from a start shares a start conjunct's value, so a start it drops seeds 0
 * in `levelWalk`. A pattern whose start IS its far variable (or has no start variable) keeps the far-only rule.
 */
/**
 * Item 2999: split a chain `WHERE` into conjuncts reading exactly ONE MIDDLE node (by level index: the node level `i`
 * lands on, `0 <= i < k-1`) and the rest, which stays on a copy of the clause for the start / far gate split. `null`
 * when a conjunct reads a middle node AND anything else (a cross-node conjunct no per-vertex gate can apply).
 */
const splitMiddleConjuncts = (
  m: Clause,
  pattern: PathPattern,
): { rest: Clause; middle: ReadonlyMap<number, { name: string; exprs: Expr[] }> } | null => {
  const where = m.kind === 'match' ? m.where : undefined;
  const middle = new Map<number, { name: string; exprs: Expr[] }>();
  const levelOfName = new Map<string, number>();

  for (const [i, seg] of pattern.segments.entries()) {
    const name = seg.node.variable;

    if (name !== undefined && i < pattern.segments.length - 1) {
      levelOfName.set(name, i);
    }
  }

  if (where === undefined || levelOfName.size === 0) {
    return { rest: m, middle };
  }

  const rest: Expr[] = [];

  for (const conjunct of where.kind === 'and' ? where.items : [where]) {
    const reads = freePredicateVars(conjunct);
    const onMiddle = [...reads].filter((v) => levelOfName.has(v));

    if (onMiddle.length === 0) {
      rest.push(conjunct);
      continue;
    }

    if (reads.size !== 1) {
      return null;
    }

    const [name] = onMiddle;
    const at = levelOfName.get(name)!;
    const entry = middle.get(at) ?? { name, exprs: [] };

    entry.exprs.push(conjunct);
    middle.set(at, entry);
  }

  let restWhere: Expr | undefined;

  if (rest.length === 1) {
    [restWhere] = rest;
  } else if (rest.length > 1) {
    restWhere = { kind: 'and', items: rest };
  }

  return { rest: { ...m, where: restWhere } as Clause, middle };
};

/** The per-level keeps `levelWalk` takes, one compiled conjunction per gated middle level. */
const middleKeepsOf = (
  middle: ReadonlyMap<number, { name: string; exprs: Expr[] }>,
  levelCount: number,
): ((params: Params, graph: Graph) => (((v: Vertex) => boolean) | undefined)[]) | undefined => {
  if (middle.size === 0) {
    return undefined;
  }

  const compiledAt = [...middle].map(([at, { name, exprs }]) => ({
    at,
    name,
    test: compileExpr(exprs.length === 1 ? exprs[0] : { kind: 'and', items: exprs }),
  }));

  return (params, graph) => {
    const keeps: (((v: Vertex) => boolean) | undefined)[] = Array.from({ length: levelCount });
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };

    for (const { at, name, test } of compiledAt) {
      keeps[at] = (v) => {
        binding.set(name, v);

        return asTruth(test(env)) === true;
      };
    }

    return keeps;
  };
};

/**
 * The gate plan the far folds share (items 2999 / 3000): an exact `start <> far` / `start = far` `WHERE` (item 2972's
 * closed-walk adjustment, no gates), or else the middle-node conjuncts as per-level keeps and the rest as the start /
 * far gate split. `null` when the `WHERE` is none of these.
 */
const chainGatesOf = (
  m: Clause,
  pattern: PathPattern,
  farVar: string,
  levelCount: number,
): {
  endpoint: ReturnType<typeof endpointCompareOf>;
  middleKeeps: ReturnType<typeof middleKeepsOf>;
  gates: { startGate: CompiledExpr | undefined; farGate: CompiledExpr | undefined };
} | null => {
  const endpoint = endpointCompareOf(m, pattern.start.variable, farVar);

  if (endpoint === 'eq' || endpoint === 'neq') {
    return {
      endpoint,
      middleKeeps: undefined,
      gates: { startGate: undefined, farGate: undefined },
    };
  }

  const split = splitMiddleConjuncts(m, pattern);
  const gates =
    split === null ? null : startAndFarGates(split.rest, pattern.start.variable, farVar);

  return split === null || gates === null
    ? null
    : { endpoint, middleKeeps: middleKeepsOf(split.middle, levelCount), gates };
};

const startAndFarGates = (
  m: Clause,
  startVar: string | undefined,
  farVar: string,
): { startGate: CompiledExpr | undefined; farGate: CompiledExpr | undefined } | null => {
  if (startVar === undefined || startVar === farVar) {
    const farGate = farGateOf(m, farVar);

    return farGate === null ? null : { startGate: undefined, farGate };
  }

  const gates = keyAndFarGates(m, startVar, farVar);

  return gates === null ? null : { startGate: gates.keyGate, farGate: gates.farGate };
};

/** The start gate as `levelWalk`'s per-start keep, binding the start variable in one reused binding. */
const startKeepOf = (
  gate: CompiledExpr | undefined,
  startVar: string | undefined,
  params: Params,
  graph: Graph,
): ((v: Vertex) => boolean) | undefined => {
  if (gate === undefined || startVar === undefined) {
    return undefined;
  }

  const binding = new Map<string, unknown>();
  const env: FoldEnv = { binding, params, graph };

  return (v) => {
    binding.set(startVar, v);

    return passes(gate, env);
  };
};

const WEIGHTED: ReadonlySet<string> = new Set(['sum', 'avg']);

/**
 * The item's `sum` / `avg` node when it is one this rung folds itself (no `foldedAggs` entry), else `undefined`.
 * DISTINCT is admitted since item 2934 (`WEIGHTED` holds only `sum` / `avg`, so nothing else reaches it).
 */
const weightedNodeOf = (node: Expr | undefined): Extract<Expr, { kind: 'func' }> | undefined =>
  node?.kind === 'func' && WEIGHTED.has(node.name) && !node.star && node.args.length === 1
    ? node
    : undefined;

export const detectChainFoldLevels = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  // A `RowsFn` SINCE ITEM 2409: the weighted fold bails on a non-number at run time, so this
  // rung can now decline after it has started, exactly as `chainFoldedAggregate` below it does.
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;

  /*
   * ONE HOP IS ADMITTED HERE AND NOWHERE ELSE (item 2420). At one hop the recurrence degenerates to
   * `u_1(v) = in-degree(v)`, which is exactly the multiplicity a one-hop aggregate needs, and the
   * fold is the same weighted fold item 2410 bounded — so the `< 2` floor was never justified for
   * THIS detector. What it buys is `hopAggregate`'s row-per-element materialisation: allocations
   * from 2.00 per element to a CONSTANT ~3,300 for the whole query, and peak memory from 32-67 MiB
   * to under 2.2 MiB. `rewrites.ts` takes the precedence decision and carries the full measurement
   * and the accepted 1.3x fanout-1 trade.
   */
  // A `WHERE` THAT READS ONLY THE FAR VARIABLE IS A PER-VERTEX GATE (item 2918): every path ending at a
  // vertex the gate rejects is a row the general path drops, so the fold skips that vertex and all `u_v`
  // of its paths. The shape is read WITHOUT the `WHERE` (the shared `chainShapeOf` still refuses one, for
  // its other callers), and the gate is admitted below only once `freePredicateVars` proves it reads
  // the far variable and nothing else.
  // Item 3436: a lone UNDIRECTED hop too. Item 3125's refusal protects a GROUPED tally's first-seen order; this fold
  // answers one row, which has no order (`MATCH (a:Q)-[:E]-(b) RETURN sum(b.n)` read 238 ms on `hopAggregate`).
  const shape = chainShapeOf(withoutWhere(m), 1, true);

  if (shape === null) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const proj = cret.projection;
  const folded = proj.foldedAggs?.length === 1 ? proj.foldedAggs[0] : undefined;
  /*
   * **TWO WAYS IN, AND THE SECOND ONE COMPILES ITS OWN ARGUMENT.** `min`/`max`/`count` carry a
   * `foldedAggs` entry that `compileProjection` already lowered; `sum`/`avg` do not, because
   * `foldFor` has no entry for them (see `WEIGHTED`). The AST node is the authority either way —
   * `foldedAggs[].expr` is documented as "the aggregate's own AST node" — so both paths identify the
   * aggregate by the SAME object and the item-identity test below is unchanged.
   */
  const node = ret.projection.items.length === 1 ? ret.projection.items[0].expr : undefined;
  const weighted = folded === undefined ? weightedNodeOf(node) : undefined;
  /*
   * ITEM 2634: THREE MUTANTS HERE SURVIVE AND ALL THREE ARE PROVABLY HARMLESS, which the comment
   * above is enough to see — so do not hunt a witness for any of them. Measured against 5,800
   * tests, with this rung's body reachable from **1,137** of them (the highest in the sweep so far,
   * against 124 and 3 elsewhere), and the other eight mutants of this function failing 7 to 18.
   *
   *   `foldedAggs[0]` -> `foldedAggs.at(-1)`        EQUIVALENT: the same line guards `length === 1`,
   *                                                 so both read the one element there is.
   *   `folded?.expr ?? weighted` sides swapped      EQUIVALENT: `weighted`'s FIRST conjunct is
   *                                                 `folded === undefined`, so the two can never
   *                                                 both be defined and `??` is symmetric here.
   *   `folded?.argFn ?? compileExpr(...)` -> always  COST GATE: both paths identify the aggregate by
   *   recompile                                     the SAME AST node (see above), so recompiling
   *                                                 answers identically and only costs the work the
   *                                                 cached `argFn` exists to save.
   */
  const agg = folded?.expr ?? weighted;

  if (
    !proj.aggregating ||
    proj.items.length !== 1 ||
    agg === undefined ||
    agg.star ||
    ret.projection.items.length !== 1 ||
    // The item must BE the aggregate, not an expression wrapping it — `count(x) + 1` folds the same
    // aggregate but its row value is the arithmetic (`detectChainFoldedAggregate`'s own rule).
    ret.projection.items[0].expr !== agg
  ) {
    return null;
  }

  const { name } = agg;
  const distinct = Boolean(agg.distinct);

  if (name !== 'min' && name !== 'max' && name !== 'count' && name !== 'sum' && name !== 'avg') {
    return null;
  }

  /*
   * CONDITIONALLY REDUNDANT AND KEPT (item 2467). With it dropped, `sum(DISTINCT z.k)` and
   * `avg(DISTINCT z.k)` still decline — something further in refuses them — and no candidate shape
   * flipped. What IS observable is the split it names: `count(DISTINCT far)` is admitted and the
   * other DISTINCT aggregates are not, which `chain-level-detectors.test.ts` pins directly.
   *
   * It stays because it is the only LOCAL statement of that rule: a reader extending the aggregate
   * allowlist above would otherwise have to discover the DISTINCT restriction downstream.
   */
  // `sum` / `avg` DISTINCT since item 2934: `foldLevel` adds each distinct value ONCE, unweighted.
  if (distinct && name !== 'count' && name !== 'sum' && name !== 'avg') {
    return null;
  }

  // The fold's argument must read ONLY the far node's variable, so its value is a function of the
  // reached vertex alone — which is what makes a per-vertex pass equivalent to a per-path one.
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (farVar === undefined) {
    return null;
  }

  /*
   * **CHECKED RATHER THAN ASSUMED SINCE ITEM 2410 — THE COMMENT ABOVE WAS A SILENT WRONG ANSWER
   * FOR 400 ITEMS.** `foldLevel` binds `farVar` and NOTHING else, so an aggregate over any other
   * variable evaluates against an unbound name: `MATCH (a:T)-[:E]->(b:T)-[:E]->(c:T)-[:E]->(d:T)
   * RETURN count(a.n)` answered **0** over 1,280,000 paths whose `a.n` is never null, and `min(a.n)`
   * answered `null`. Not a decline — an answer, and a fast one.
   *
   * `detectChainDistinctLevels` RIGHT ABOVE tests exactly this and its comment says why this
   * function does not: "its argument comes from an aggregate whose lowering already bounded it, and
   * this one's does not". THAT CLAIM IS FALSE. Nothing in `compileProjection` requires an
   * aggregate's argument to read the pattern's far end, and `count(a.n)` lowers to a `foldedAggs`
   * entry like any other. The sibling's own note is corrected in the same commit.
   *
   * Item 2409 then widened the hole to `sum`/`avg`, which is how it was found: those were the arm
   * being measured, and `sum(a.n)` answered `null` where the general path answers 448000.
   */
  const reads = freePredicateVars(agg);

  if (reads.size !== 1 || !reads.has(farVar)) {
    return null;
  }

  // Item 2972: `WHERE start <> far` / `start = far` adjusts the walk counts instead of gating a vertex.
  // Items 2999 / 3000: the endpoint compare, the middle-node level gates and the start / far split, in one plan.
  const plan = chainGatesOf(m, pattern, farVar, levels.length);

  if (plan === null) {
    return null;
  }

  const { endpoint, middleKeeps, gates } = plan;

  const { startGate, farGate: gate } = gates;

  const outName = proj.items[0].name;
  /*
   * ONE COMPILATION EITHER WAY. `foldedAggs` already lowered the argument for `min`/`max`/`count`;
   * reusing it keeps a single compilation per expression, which is `detectMultiHopAggregate`'s own
   * rule at its local-compile fallback. `sum`/`avg` have no entry, so the argument is compiled here —
   * `agg.args[0]` is non-undefined because the `weighted` gate above tested `args.length === 1`.
   */
  const argFn = folded?.argFn ?? compileExpr(agg.args[0]);

  return (graph: Graph, params: Params) => {
    const walked = levelWalk(
      graph,
      levels,
      startLabel,
      startKeepOf(startGate, pattern.start.variable, params, graph),
      middleKeeps?.(params, graph),
    );
    const { order } = walked;
    const u =
      endpoint === 'eq' || endpoint === 'neq'
        ? endpointAdjust(graph, levels, startLabel, walked.u, order, endpoint)
        : walked.u;
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const value = foldLevel({ u, order, name, distinct, argFn, env, binding, farVar, gate });

    /*
     * **THE BAIL HANDS THE WHOLE QUERY BACK, IT DOES NOT ANSWER PART OF IT.** A weighted `sum`
     * that met a temporal (or any non-number) has a partial total in hand, and returning it would be
     * a silently wrong answer where the general path raises a data exception — item 2159's sharpest
     * test is exactly that shape, a column numeric until its LAST row. `null` here falls through to
     * the rung below, which re-walks and answers or faults as it always did.
     */
    return value === WEIGHTED_BAIL ? null : [{ [outName]: value }];
  };
};

/**
 * Item 3012: SEVERAL far-node aggregates in one `RETURN` (`RETURN min(z.n), max(z.n), avg(z.n)`), each exactly
 * `detectChainFoldLevels`' single item: every item IS a `min` / `max` / `count` / `sum` / `avg` over an argument that
 * reads ONLY the far node. The walk counts are computed ONCE and `foldLevel` runs per item over them; a weighted
 * item's bail (a non-number) hands the WHOLE query back, as the single-item rung does. The general path built a row
 * per path (two hops, 800,000 rows, 521 ms) where each of the three items alone folds in ~3 ms.
 *
 * ~~TWO OR MORE HOPS: a one-hop multi-aggregate stays with `hopAggregate`, which this slot being set would hand away
 * (`rewrites.ts`), along with its index seeks.~~ Item 3438: ONE hop too, a lone undirected one included (item 3436's
 * rule for the single fold). The index-seek concern is answered at run time since items 3415/3416: `seekDeclining`
 * wraps this slot and declines when a gated start could seek. And the one-hop shape was not `hopAggregate`'s at all:
 * `multiHopAggregate` answered it, 126-140 ms directed and 252 undirected, against ~15 for each item folded alone.
 */
export const detectChainMultiFarFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const shape = chainShapeOf(withoutWhere(m), 1, true);
  const { projection } = ret;

  if (
    shape === null ||
    projection.items.length < 2 ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    projection.having !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (farVar === undefined) {
    return null;
  }

  const folds: { name: FoldPass['name']; distinct: boolean; argFn: CompiledExpr; out: string }[] =
    [];

  for (const [i, item] of projection.items.entries()) {
    const agg = item.expr;

    if (
      agg.kind !== 'func' ||
      agg.star ||
      agg.args.length !== 1 ||
      (agg.name !== 'min' &&
        agg.name !== 'max' &&
        agg.name !== 'count' &&
        agg.name !== 'sum' &&
        agg.name !== 'avg')
    ) {
      return null;
    }

    const distinct = Boolean(agg.distinct);
    const reads = freePredicateVars(agg);

    if (
      (distinct && agg.name !== 'count' && agg.name !== 'sum' && agg.name !== 'avg') ||
      reads.size !== 1 ||
      !reads.has(farVar)
    ) {
      return null;
    }

    folds.push({
      name: agg.name,
      distinct,
      argFn: compileExpr(agg.args[0]),
      out: cret.projection.items[i].name,
    });
  }

  const plan = chainGatesOf(m, pattern, farVar, levels.length);

  if (plan === null) {
    return null;
  }

  const { endpoint, middleKeeps, gates } = plan;
  const { startGate, farGate: gate } = gates;

  return (graph: Graph, params: Params) => {
    const walked = levelWalk(
      graph,
      levels,
      startLabel,
      startKeepOf(startGate, pattern.start.variable, params, graph),
      middleKeeps?.(params, graph),
    );
    const { order } = walked;
    const u =
      endpoint === 'eq' || endpoint === 'neq'
        ? endpointAdjust(graph, levels, startLabel, walked.u, order, endpoint)
        : walked.u;
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const row: Row = {};

    // Columns in PROJECTION order: column order is observable.
    for (const { name, distinct, argFn, out } of folds) {
      const value = foldLevel({ u, order, name, distinct, argFn, env, binding, farVar, gate });

      if (value === WEIGHTED_BAIL) {
        return null;
      }

      row[out] = value;
    }

    return [row];
  };
};

/**
 * The weighted fold met something it may not multiply — see the header's last paragraph.
 *
 * A UNIQUE OBJECT, NOT A VALUE. `null`, `NaN` and `undefined` are all legitimate answers from
 * `foldLevel` (an empty extremum answers `null`), so the sentinel must be distinguishable from every
 * one of them by identity.
 */
const WEIGHTED_BAIL: unique symbol = Symbol('chain-fold-levels weighted bail');

/**
 * The single pass over the final level — the only part that differs between the four folds.
 *
 * ONE OBJECT RATHER THAN EIGHT PARAMETERS, because the lint gate caps them at six.
 * `chain-projection.ts` records item 1803 hitting the same cap and taking the same way out, with
 * `ts-closure-size-is-load-bearing` as the second reason: this stays at module scope rather than
 * becoming a closure inside the returned function.
 */
type FoldPass = {
  readonly u: Float64Array;
  readonly order: readonly Vertex[];
  readonly name: 'min' | 'max' | 'count' | 'sum' | 'avg';
  /** Item 3143: `'identity'` when the argument IS the folded vertex — one per index, never equal, so no key. */
  readonly distinct: boolean | 'identity';
  readonly argFn: (env: FoldEnv) => unknown;
  readonly env: FoldEnv;
  readonly binding: Map<string, unknown>;
  readonly farVar: string;
  /** A far-only `WHERE`, kept per vertex when it is TRUE (item 2918). */
  readonly gate?: (env: FoldEnv) => unknown;
};

const foldLevel = (pass: FoldPass): unknown => {
  const { u, order, name, distinct, argFn, env, binding, farVar, gate } = pass;
  // Item 3048: DISTINCT keys by `objectKeyInterner` (`valueKey`'s equivalence: SameValueZero merges `0` / `-0` and
  // `NaN`), not a `valueKey` STRING per reached vertex: ~171,000 strings per `count(DISTINCT z.k)` at 200,000 nodes.
  const seen = distinct ? new Set<unknown>() : undefined;
  const distinctKey = objectKeyInterner();
  const isWeighted = name === 'sum' || name === 'avg';
  let total = 0;
  // The denominator for `avg`: the number of PATHS carrying a non-null value, which is exactly what
  // `count(x)` tallies above — so the two cannot disagree about which paths an average is over.
  let weight = 0;
  let best: unknown;
  let have = false;

  for (let v = 0; v < order.length; v += 1) {
    const mult = u[v];

    if (mult === 0) {
      continue;
    }

    binding.set(farVar, order[v]);

    if (gate !== undefined && asTruth(gate(env)) !== true) {
      continue;
    }

    const cell = argFn(env);

    // NULL IS EXCLUDED BY EVERY ONE OF THESE FOLDS, and `count(x)` is the trap: it counts
    // non-null values, so a vertex missing the property contributes nothing even though it IS
    // reached. `detectChainFoldedAggregate`'s note records the same rule for `count(DISTINCT x)`.
    if (cell === null || cell === undefined) {
      continue;
    }

    if (isWeighted) {
      /*
       * **`typeof`, NOT `Number.isFinite` — AND THE FIRST VERSION OF THIS LINE HAD IT THE
       * OTHER WAY ROUND ON A REASON THAT DOES NOT HOLD.** It read:
       *
       * > `Number.isFinite` IS THE TEST … `u · NaN` is `NaN` and `u · Infinity` is `Infinity`, which
       * > LOOK like the per-path answer and are not reliably it once a second non-finite term with
       * > the opposite sign is in play.
       *
       * `levelsum-inf-probe-2409.mjs` put that to six fixtures — `+Inf` alone, `+Inf` with
       * `-Inf`, `NaN`, and three overflow shapes including one that overflows only BY the weight —
       * and the two arms AGREE on all six. The argument is provable, not just measured: `mult` is
       * always finite and non-zero (a zero multiplicity is skipped above), so `mult · ±Inf` is
       * `±Inf` and `mult · NaN` is `NaN`, giving the weighted form the SAME non-finite term the
       * per-path form contributes; and `±Inf`/`NaN` absorb order-independently, so only the finite
       * part re-associates — which is what item 2401's bound already covers.
       *
       * SO THE STRICTER GUARD WAS A 849x FALL-THROUGH FOR NO CORRECTNESS GAIN: one `Infinity`
       * anywhere in the column would have sent the whole query down the path walk. What must still
       * bail is a NON-NUMBER — a stored Temporal makes `sum` a loud data exception rather than an
       * addition (item 2336), and `u · Temporal` is a silent `NaN`.
       */
      if (typeof cell !== 'number') {
        return WEIGHTED_BAIL;
      }

      // DISTINCT (item 2934): each distinct value ONCE and unweighted, deduped by `valueKey` as the general path's
      // `distinctByValueKey` does. That keeps the FIRST of `0` / `-0` (one key), and it does not matter: every sum
      // here and on the general path folds from an initial `0`, and `0 + -0` is `0`, so no DISTINCT sum or average
      // can come out `-0` whichever is kept. (A `-0` hand-back was written first; its mutant was EQUIVALENT.)
      if (seen !== undefined) {
        const key = distinctKey(cell);

        if (seen.has(key)) {
          continue;
        }

        seen.add(key);
        total += cell;
        weight += 1;
        have = true;

        continue;
      }

      // THE WEIGHT IS THE MULTIPLICITY, so this is `Σ u_v · x_v` and NOT `Σ x_v` — the header's
      // error bound is about exactly this line.
      total += mult * cell;
      weight += mult;
      have = true;

      continue;
    }

    if (name === 'count') {
      if (seen === undefined) {
        // MULTIPLICITY, NOT ONE PER VERTEX: `count(x)` tallies one per PATH.
        total += mult;
      } else if (distinct === 'identity') {
        // Item 3143: no `valueKey` string and `Symbol` per vertex (the interner was this row's largest frame).
        total += 1;
      } else {
        const key = distinctKey(cell);

        if (!seen.has(key)) {
          seen.add(key);
          total += 1;
        }
      }

      continue;
    }

    // MULTIPLICITY IS IRRELEVANT HERE — an extremum over a multiset is the extremum over its
    // support, which is exactly why these two are expressible without the paths.
    if (
      !have ||
      (name === 'min' ? (cell as number) < (best as number) : (cell as number) > (best as number))
    ) {
      best = cell;
      have = true;
    }
  }

  if (name === 'count') {
    return total;
  }

  if (isWeighted) {
    /*
     * **AN EMPTY `sum` IS `0` AND AN EMPTY `avg` IS `null`, AND THE TWO DISAGREEING IS THE
     * POINT.** ~~An empty `sum` is `null`, not `0` … which is what the general path answers over a
     * column where every reached vertex is null~~ — item 2410 MEASURED that claim and it is false.
     * Every other route in this engine answers `0`:
     *
     * ```text
     *     empty walk / all-null column        sum   avg   min   count
     *       one hop, scan, false filter        0    null  null    0
     *       this rung before item 2410       null   null  null    0
     * ```
     *
     * A ROUTE CHOICE MUST NOT CHANGE THE ANSWER, so `null` here was a divergence introduced by
     * item 2409 — reachable by a 2-hop chain over a column that is entirely null, which is a graph
     * property and not a query one. `avg` keeps `null` because `0/0` is not an average and that is
     * what every other route says too. Do not "tidy" these two into agreeing.
     */
    if (!have) {
      return name === 'sum' ? 0 : null;
    }

    return name === 'sum' ? total : total / weight;
  }

  // `null` FOR AN EMPTY EXTREMUM, which is what the general path answers — not `undefined`, and
  // not a sentinel. `have` distinguishes "no reached vertex had a non-null value" from "the minimum
  // happens to be falsy".
  return have ? best : null;
};

/**
 * Per vertex at chain position `at`, the number of label-satisfying walks of the whole chain THROUGH it
 * (item 2786): the start's own walk count at `at === 0`; otherwise forward walks into the vertex over
 * `levels[0..at)` times backward walks out of it over `levels[at..)` — or just the forward count at the far
 * end. Both factors mask the vertex by its own label, and `csrFor` gives every level one vertex ordering,
 * so the two vectors index the same vertices. Exported for its unit test.
 */
export const keyedWalkCounts = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  at: number,
): { f: Float64Array; order: readonly Vertex[] } => {
  if (at === 0) {
    return walksFromStart(graph, levels, startLabel);
  }

  const { u, order } = levelWalk(graph, levels.slice(0, at), startLabel);

  if (at === levels.length) {
    return { f: u, order };
  }

  const back = walksFromStart(graph, levels.slice(at), levels[at - 1].label);
  const f = new Float64Array(u.length);

  for (let v = 0; v < u.length; v += 1) {
    f[v] = u[v] * back.f[v];
  }

  return { f, order };
};

/**
 * `MATCH <chain of 2+ segments> … RETURN <start>.k, count(*)` GROUPED — from the walk counts, with
 * no row materialized (item 2013).
 *
 * **IT TAKES BOTH SPELLINGS, AND THAT IS HALF THE POINT.** `detectChainGroupedCount` opens with
 * `clauses.length !== 2`, and `LET g = a.n … GROUP BY g` parses as THREE clauses — so the explicit
 * grouping, which is the ONLY way to write it (`GROUP BY` takes a bound name) and the form item
 * 1817's realistic corpus uses, reached no rung at all: **72.08 ms against the aliased form's 24.38
 * for the same 97 groups, a 2.96x cliff** (item 2012). `groupedClauses` admits 2 OR 3 clauses and
 * `groupedProjection` resolves the key through the LET — both already exported and used by
 * `grouped-hop.ts` and `node-scan.ts`, so this rung uses the shared readers rather than a third copy.
 *
 * **AND THE KEY IS READ DIRECTLY, NOT THROUGH THE COMPILED PROJECTION, which is what makes the LET
 * form work at all.** For the 3-clause form the compiled key item evaluates the variable `g`, bound
 * by a LET clause this rung skips — so calling it would read an unbound name. `grouped-hop.ts`
 * resolves the key to a PROPERTY of one end and reads it with `propOf`; this does the same.
 *
 * `ORDER BY` AND THE WINDOW GO THROUGH THE SHARED APPLIERS (`groupedSortApplier`, `keepGroups`),
 * because about half the corpus's grouped draws are wrapped in one and refusing them would leave half
 * the family on the slow path. `having` is refused — it needs a group representative this rung does
 * not build.
 *
 * GROUP ORDER IS FIRST-SEEN AND IS A CONTRACT THE DIFFERENTIAL FUZZER CANNOT SEE
 * (`grouped-hop.ts`: "the pinned contract both engines keep"; grouped results compare as MULTISETS).
 * This walks `order`, which `csrFor` builds from `graph.verticesById` in insertion order — the same
 * order the general path visits starts in — and inserts into a `Map`, which preserves it.
 */
export const detectChainGroupedLevels = (clauses: readonly Clause[]): AlwaysRowsFn | null => {
  const shape = groupedClauses(clauses);

  if (shape === null) {
    return null;
  }

  const chain = chainShapeOf(shape.match);

  if (chain === null) {
    return null;
  }

  const letName = shape.let?.var;
  const picked = groupedProjection(shape.ret.projection, letName);

  if (picked === null || picked.having !== undefined || picked.keyCol === undefined) {
    return null;
  }

  // Resolve the key to a property of the START, through the LET when there is one.
  let keySource: Expr | undefined = picked.keyExpr;

  if (shape.let !== undefined) {
    keySource =
      picked.keyExpr.kind === 'var' && picked.keyExpr.name === letName ? shape.let.expr : undefined;
  }

  /*
   * THE KEY MAY BE ON ANY NODE OF THE CHAIN (item 2786). On the START it is the per-start walk count
   * below. Keyed on the node at position `at >= 1` — a MIDDLE landing or the FAR end — the count of a
   * vertex `x` there is (label-satisfying walks from a start TO `x`) x (walks FROM `x` to an end): the
   * forward recurrence over the first `at` levels times the backward one over the rest, each with every
   * label applied. This comment used to say a non-start key "is not a per-start quantity and this
   * recurrence cannot express it" — true of ONE recurrence, and why the middle- and far-keyed counts fell
   * to the per-path walk at 60-66 ms against 1-2 for the start key (20,000 x 6). Native item 2731 answers
   * the middle key the same way (`prefix(x) * suffix(x)`).
   */
  /*
   * A COMPUTED KEY TOO, since item 2926: any expression reading exactly ONE chain node's variable is a function
   * of that vertex alone, so every walk through it lands in the same group, exactly as with a property. It is
   * compiled and evaluated once per vertex with a NON-ZERO count (a vertex no walk reaches yields no row on the
   * general path, so its key is never evaluated there either). A plain property keeps `propOf`.
   * `MATCH (a)-…->(z) RETURN a.n % 10 AS g, count(*)` took `chainGroupedCount`'s per-path walk, ~870 ms at
   * three hops.
   */
  const startVar = chain.pattern.start.variable;
  const keyReads = keySource === undefined ? undefined : freePredicateVars(keySource);

  /*
   * NOT AN AGGREGATE (item 2935, a WRONG ANSWER item 2926 shipped). `groupedProjection` picks the one
   * non-`count(*)` item as the key, and before item 2926 the key had to be a PROPERTY READ, which no aggregate
   * is. Item 2926 admitted any expression reading one chain node, and `sum(z.n)` reads only `z`, so
   * `RETURN sum(z.n) AS s, count(*) AS c` (no grouping at all) was answered as a GROUP BY on `s`: one row per
   * value of `z.n`, where the general path answers one row. `hasAggregate` sees a nested one too.
   */
  if (
    keySource === undefined ||
    startVar === undefined ||
    keyReads?.size !== 1 ||
    hasAggregate(keySource)
  ) {
    return null;
  }

  const [keyVar] = keyReads;
  const at =
    keyVar === startVar
      ? 0
      : chain.pattern.segments.findIndex((seg) => seg.node.variable === keyVar) + 1;

  if (at <= 0 && keyVar !== startVar) {
    return null;
  }

  const propKey = keySource.kind === 'prop' ? keySource.key : undefined;
  const keyFn = propKey === undefined ? compileExpr(keySource) : undefined;
  const { keyCol, countAt } = picked;
  const countItem = shape.ret.projection.items[countAt];
  // THE ALIAS WINS WHEN THERE IS ONE — `count(*) AS c` names the column `c`, and `columnName`
  // derives a name from the EXPRESSION, which for an aggregate is not what the row is keyed by.
  const countCol = countItem.alias ?? columnName(countItem.expr);
  const applySort = groupedSortApplier(
    shape.ret.projection.orderBy ?? [],
    [keyCol, countCol],
    keyCol,
    keySource,
  );

  if (applySort === null) {
    return null;
  }

  const { skip, limit } = shape.ret.projection;

  return (graph: Graph, params: Params) => {
    const { f, order } = keyedWalkCounts(graph, chain.levels, chain.startLabel, at);
    const groups = new Map<unknown, { key: unknown; n: number }>();
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const groupId = objectKeyInterner();

    for (let v = 0; v < order.length; v += 1) {
      // A ZERO COUNT IS NOT A GROUP: a start with no matching chain contributes no row on the
      // general path either, so an empty group must never appear.
      if (f[v] === 0) {
        continue;
      }

      let kv: unknown;

      if (keyFn === undefined) {
        kv = propOf(order[v], propKey!);
      } else {
        binding.set(keyVar, order[v]);
        kv = keyFn(env);
      }

      // Item 3044: `groupId`, not `valueKey`: a primitive key IS its own Map key (SameValueZero merges `0` / `-0`
      // and `NaN`, as `valueKey` does), so the ~200,000 per-vertex key STRINGS of a three-hop keyed count are gone.
      const kk = groupId(kv);
      const seen = groups.get(kk);

      if (seen === undefined) {
        groups.set(kk, { key: kv, n: f[v] });
      } else {
        seen.n += f[v];
      }
    }

    const rows: Row[] = [];

    // Item 3244: COLUMN ORDER IS OBSERVABLE: the projection's order, not key-first (`count(*) AS c, a AS g` is `{c, g}`).
    for (const { key: kv, n } of groups.values()) {
      rows.push(countAt === 0 ? { [countCol]: n, [keyCol]: kv } : { [keyCol]: kv, [countCol]: n });
    }

    const sorted = applySort(rows);
    const from = resolveCount(skip, params) ?? 0;
    const take = resolveCount(limit, params);

    /*
     * ITEM 2632: this fast return is COPY-AVOIDING, not semantic — the slice below it is
     * `slice(0, undefined)` in exactly the case this skips, which returns the same contents. So
     * forcing it never to fire is an EQUIVALENT mutant and fails zero of 5,791 rows; do not hunt a
     * witness for it. The arithmetic AROUND it is not equivalent: the skip default, the window end
     * and the window start each fail 2-5 rows of `chain-grouped-levels-2632.test.ts`, which exists
     * because all three — and five more in this body — failed ZERO before it.
     */
    return from === 0 && take === undefined
      ? sorted
      : sorted.slice(from, take === undefined ? undefined : from + take);
  };
};

type GroupedFoldAgg = {
  readonly name: FoldPass['name'];
  readonly distinct: boolean;
  readonly argFn: (env: FoldEnv) => unknown;
};

/** `count(*)` counts every reached path: a constant non-null cell, weighted by the multiplicity. */
const PRESENT = (): unknown => true;

/** The aggregate an item IS (not one it wraps), in the shape `foldLevel` folds, or `null` to decline. */
const groupedFoldAggOf = (expr: Expr, farVar: string): GroupedFoldAgg | null => {
  if (expr.kind !== 'func') {
    return null;
  }

  const { name, distinct, star, args } = expr;

  if (star) {
    return name === 'count' && !distinct ? { name, distinct: false, argFn: PRESENT } : null;
  }

  if (
    (name !== 'count' && name !== 'sum' && name !== 'avg' && name !== 'min' && name !== 'max') ||
    args.length !== 1 ||
    (distinct && name !== 'count' && name !== 'sum' && name !== 'avg')
  ) {
    return null;
  }

  const reads = freePredicateVars(expr);

  return reads.size === 1 && reads.has(farVar)
    ? { name, distinct, argFn: compileExpr(args[0]) }
    : null;
};

/**
 * `MATCH <chain of 3+ segments> [WHERE <far only>] RETURN <far-only key> AS g, <aggregates of the far node>`
 * GROUPED, from the level walk (item 2925): each reached far vertex's path count `u_v`, partitioned by its key,
 * each group folded by `foldLevel` exactly as the ungrouped rung folds the whole level.
 *
 * WHY IT IS THE SAME ANSWER: the key and every aggregate read ONLY the far variable, so every path ending at `v`
 * lands in `v`'s group with `v`'s values. A group is therefore the multiset of its vertices' values, each `u_v`
 * times, which is what `foldLevel` folds (`Σ u_v · x_v` for `sum`, `u_v` per non-null for `count`, the support
 * for min / max / DISTINCT). Keys compare under `valueKey`'s equivalence by `objectKeyInterner` (item 2923's
 * rule, the general path's since item 2790); a group's key is its first-seen member, and group order is
 * first-seen in vertex order: both walk order, unspecified since 2026-11-22.
 *
 * WHAT IT REPLACES: `RETURN z.k AS g, sum(z.n)` over three hops reached NO rung (2.1 s, a row per path), and a
 * COMPUTED key with `count(*)` took `chainGroupedCount`'s path walk (1.1 s). `chainGroupedLevels` keeps the
 * shapes it already takes: `compileLinear` builds this rung only when that one declines.
 *
 * DECLINED: `ORDER BY` / a window / `HAVING` / `DISTINCT` / an explicit `GROUP BY` (the first cut keeps to the
 * plain grouped form), more than one key item, a key or aggregate reading any other variable, and an aggregate
 * WRAPPED in an expression. A `sum` / `avg` meeting a non-number hands the whole query back (`WEIGHTED_BAIL`).
 */
export const detectChainGroupedFoldLevels = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  // ONE when `compileLinear` has established that `groupedHopAggregate` declines the shape (item 2938), so the two
  // never both answer a one-hop group; TWO otherwise (item 2927's floor).
  minSegments = 2,
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const { projection } = ret;

  if (
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    !cret.projection.aggregating
  ) {
    return null;
  }

  // TWO SEGMENTS AND UP since item 2927 (it was three): no rung folded a far-keyed group at two hops (~500 ms).
  // NOT ONE: one hop works and wins too (a computed key 128 -> 7 ms), but it puts this rung beside
  // `groupedHopAggregate`, whose admission tests pin its exact route list; that precedence is its own item.
  const shape = chainShapeOf(withoutWhere(m), minSegments);

  if (shape === null) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (farVar === undefined) {
    return null;
  }

  let keyAt = -1;
  const aggs: (GroupedFoldAgg | undefined)[] = [];

  for (const [i, item] of projection.items.entries()) {
    const agg = groupedFoldAggOf(item.expr, farVar);

    if (agg !== null) {
      aggs.push(agg);
      continue;
    }

    // Not an aggregate this rung folds: it must be THE key — one only, reading the far node alone (and no
    // aggregate inside it, which `cret`'s `isAgg` reports).
    const reads = freePredicateVars(item.expr);

    if (keyAt !== -1 || cret.projection.items[i].isAgg || reads.size !== 1 || !reads.has(farVar)) {
      return null;
    }

    keyAt = i;
    aggs.push(undefined);
  }

  if (keyAt === -1 || aggs.length < 2) {
    return null;
  }

  // Item 2975: `WHERE start <> far` / `start = far` adjusts the walk counts (item 2972's `endpointAdjust`).
  // Items 2999 / 3000: the endpoint compare, the middle-node level gates and the start / far split, in one plan.
  const plan = chainGatesOf(m, pattern, farVar, levels.length);

  if (plan === null) {
    return null;
  }

  const { endpoint, middleKeeps, gates } = plan;

  const { startGate, farGate: gate } = gates;

  const keyFn = compileExpr(projection.items[keyAt].expr);
  const names = cret.projection.items.map((it) => it.name);
  // Item 3195: every aggregate a plain `count(*)` (`PRESENT`, not DISTINCT) is Σ u over the group: `starGroups`.
  const isKey = aggs.map((g) => g === undefined);
  const starOnly = aggs.every(
    (g) => g === undefined || (g.argFn === PRESENT && !g.distinct && g.name === 'count'),
  );

  return (graph: Graph, params: Params) => {
    const walked = levelWalk(
      graph,
      levels,
      startLabel,
      startKeepOf(startGate, pattern.start.variable, params, graph),
      middleKeeps?.(params, graph),
    );
    const { order } = walked;
    const u =
      endpoint === 'eq' || endpoint === 'neq'
        ? endpointAdjust(graph, levels, startLabel, walked.u, order, endpoint)
        : walked.u;
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const groupId = objectKeyInterner();

    if (starOnly) {
      return starGroups({ order, u, binding, env, farVar, gate, keyFn, groupId, isKey, names });
    }

    const groups = new Map<unknown, { key: unknown; at: number[] }>();

    for (let v = 0; v < order.length; v += 1) {
      if (u[v] === 0) {
        continue;
      }

      binding.set(farVar, order[v]);

      if (gate !== undefined && asTruth(gate(env)) !== true) {
        continue;
      }

      const key = keyFn(env);
      const id = groupId(key);
      let group = groups.get(id);

      if (group === undefined) {
        group = { key, at: [] };
        groups.set(id, group);
      }

      group.at.push(v);
    }

    const rows: Row[] = [];

    for (const { key, at } of groups.values()) {
      const subU = new Float64Array(at.length);
      const subOrder: Vertex[] = [];

      for (const [j, v] of at.entries()) {
        subU[j] = u[v];
        subOrder.push(order[v]);
      }

      const row: Row = {};

      for (const [i, agg] of aggs.entries()) {
        if (agg === undefined) {
          row[names[i]] = key;
          continue;
        }

        const value = foldLevel({ u: subU, order: subOrder, ...agg, env, binding, farVar });

        if (value === WEIGHTED_BAIL) {
          return null;
        }

        row[names[i]] = value;
      }

      rows.push(row);
    }

    return rows;
  };
};

type StartFoldAgg = {
  readonly name:
    | 'count'
    | 'sum'
    | 'avg'
    | 'min'
    | 'max'
    | 'countDistinct'
    | 'sumDistinct'
    | 'avgDistinct';
  readonly argFn?: (env: FoldEnv) => unknown;
};

/** The identity of an extremum's fold: no value yet. */
const identityOf = (name: StartFoldAgg['name']): number =>
  name === 'min' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;

/**
 * `walksFromStart` with an EXTREMUM in place of the sum (item 2929): `g_i(v) = min over v -> w of g_{i+1}(w)`
 * back from the far level seeded with `x(z)` (the identity where there is none), so `g_0(s)` is the extremum of
 * `x(end)` over the walks from `s`. Exact for min / max, because an extremum over a multiset is the extremum over
 * its support. A separate function rather than a mode of `walksFromStart`, whose loop is hot for every caller.
 */
const extremaFromStart = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  seed: Float64Array,
  isMin: boolean,
): Float64Array => {
  const first = csrFor(graph, !levels[0].forward, [levels[0].type]);
  const n = first.order.length;
  const none = isMin ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  // NO far-label mask, unlike `walksFromStart`: the caller seeds only vertices a label-masked forward walk
  // REACHES and leaves every other at the identity, so a far vertex with the wrong label already contributes
  // nothing (a mutant dropping the mask here was EQUIVALENT, item 2929). The middle and start masks below are not.
  let f = Float64Array.from(seed);
  let prev = new Float64Array(n);

  for (let i = levels.length - 1; i >= 0; i -= 1) {
    const level = levels[i];
    const { off, nbr, order } = csrFor(graph, !level.forward, [level.type]);
    const hereLabel = i === 0 ? startLabel : levels[i - 1].label;
    const swap = prev;

    prev = f;
    f = swap;

    for (let v = 0; v < n; v += 1) {
      let acc = none;

      if (hereLabel === undefined || order[v].labelSet.has(hereLabel)) {
        const end = off[v + 1];

        for (let k = off[v]; k < end; k += 1) {
          const x = prev[nbr[k]];

          if (isMin ? x < acc : x > acc) {
            acc = x;
          }
        }
      }

      f[v] = acc;
    }
  }

  return f;
};

/** The fold a DISTINCT aggregate becomes: its own sweep for count / sum / avg, the plain fold for min / max. */
const distinctNameOf = (name: string): string => {
  if (name === 'count' || name === 'sum' || name === 'avg') {
    return `${name}Distinct`;
  }

  return name === 'min' || name === 'max' ? name : 'unsupported';
};

/** Is this a sweep-folded DISTINCT aggregate? */
const isSweptDistinct = (name: StartFoldAgg['name']): boolean =>
  name === 'countDistinct' || name === 'sumDistinct' || name === 'avgDistinct';

/** An aggregate this rung folds from seeded walk counts, or `null`: `count(*)`, `count(x)`, `sum(x)`, `avg(x)`. */
const startFoldAggOf = (expr: Expr, farVar: string): StartFoldAgg | null => {
  if (expr.kind !== 'func' || (expr.distinct && expr.star)) {
    return null;
  }

  if (expr.star) {
    return expr.name === 'count' ? { name: 'count' } : null;
  }

  const { args } = expr;
  // `count(DISTINCT x)` since item 2930 and `sum` / `avg` DISTINCT since item 2934: folded by a per-group
  // reachability sweep, not a recurrence. `min` / `max` DISTINCT are `min` / `max` (dedup cannot move an extremum).
  const name = expr.distinct ? distinctNameOf(expr.name) : expr.name;

  if (
    (name !== 'count' &&
      name !== 'sum' &&
      name !== 'avg' &&
      name !== 'min' &&
      name !== 'max' &&
      name !== 'countDistinct' &&
      name !== 'sumDistinct' &&
      name !== 'avgDistinct') ||
    args.length !== 1
  ) {
    return null;
  }

  const reads = freePredicateVars(expr);

  return reads.size === 1 && reads.has(farVar) ? { name, argFn: compileExpr(args[0]) } : null;
};

/**
 * Seeds one far vertex's value for one aggregate; `false` hands the whole query back. A NON-NUMBER does (`sum`
 * raises there; a string min / max follows the general fold's comparison rules), and so do NaN and -0 for an
 * extremum (item 2929): the general fold keeps whichever it meets FIRST (NaN never compares, -0 equals 0), which
 * is walk order, not a value this recurrence can reproduce.
 */
const seedOne = (
  name: StartFoldAgg['name'],
  x: unknown,
  seed: { sum: Float64Array; have: Float64Array },
  v: number,
): boolean => {
  if (x === null || x === undefined || isSweptDistinct(name)) {
    return true;
  }

  if (name !== 'count') {
    if (
      typeof x !== 'number' ||
      ((name === 'min' || name === 'max') && (Number.isNaN(x) || Object.is(x, -0)))
    ) {
      return false;
    }

    seed.sum[v] = x;
  }

  seed.have[v] = 1;

  return true;
};

/** Folds one start's per-aggregate value into its group's slot: an extremum, or a sum. */
const combineInto = (
  acc: Float64Array,
  at: number,
  name: StartFoldAgg['name'],
  x: number,
): void => {
  if (name === 'min') {
    acc[at] = Math.min(acc[at], x);
  } else if (name === 'max') {
    acc[at] = Math.max(acc[at], x);
  } else {
    acc[at] += x;
  }
};

/**
 * Adds one keyed vertex `v` (walk count in `p`, `walks` out) to its group's slots, per aggregate: the walk count,
 * the folded value, the non-null count. A sum scales by `p`, the walks INTO `v`; an extremum does not (the same
 * values, more often).
 */
const accumulateVertex = (
  acc: Float64Array,
  aggs: readonly (StartFoldAgg | undefined)[],
  folded: readonly ({ sum: Float64Array | undefined; have: Float64Array } | undefined)[],
  v: number,
  p: number,
  walks: number,
): void => {
  // Indexed, not `for…of folded.entries()`: this runs per START, and the iterator and entry arrays were ~400,000
  // allocations for one three-hop query at 200,000 nodes (item 3040).
  for (let i = 0; i < folded.length; i += 1) {
    const f = folded[i];

    acc[i * 3] += p * walks;

    if (f !== undefined) {
      const { name } = aggs[i]!;
      const x = f.sum?.[v] ?? 0;

      combineInto(acc, i * 3 + 1, name, name === 'min' || name === 'max' ? x : p * x);
      acc[i * 3 + 2] += p * f.have[v];
    }
  }
};

/** A group's output cell from its `[walks, value, non-null count]` slots at `at`. */
const startFoldCell = (agg: StartFoldAgg, acc: Float64Array, at: number): unknown => {
  const [walks, value, have] = [acc[at], acc[at + 1], acc[at + 2]];

  if (agg.argFn === undefined) {
    return walks;
  }

  if (agg.name === 'count') {
    return have;
  }

  if (agg.name === 'countDistinct') {
    return value;
  }

  // `sum` / `avg` DISTINCT: `distinctCounts` wrote the distinct values' sum and their number (item 2934).
  if (agg.name === 'sumDistinct') {
    return have === 0 ? 0 : value;
  }

  if (agg.name === 'sum') {
    return have === 0 ? 0 : value;
  }

  // `null` for a group with no value: an empty extremum, and `avg`'s 0/0.
  if (have === 0) {
    return null;
  }

  return agg.name === 'avg' || agg.name === 'avgDistinct' ? value / have : value;
};

/**
 * The far vertices reachable from `starts` along the chain (item 2930): a level-by-level sweep over the same CSR
 * tables `levelWalk` pushes along, each level's label applied, each vertex taken ONCE per level (a reused `stamp`
 * array with a fresh generation per level, so nothing is cleared). Reachability, not walk counts, is all a
 * DISTINCT count needs. Returns the far indices and the next free generation.
 */
const farSetFrom = (
  graph: Graph,
  levels: readonly Level[],
  starts: readonly number[],
  stamp: Uint32Array,
  generation: number,
): { far: number[]; generation: number } => {
  let frontier = starts;
  let gen = generation;

  for (const level of levels) {
    const { off, nbr, order } = csrFor(graph, !level.forward, [level.type]);
    const next: number[] = [];

    gen += 1;

    for (const v of frontier) {
      const end = off[v + 1];

      for (let k = off[v]; k < end; k += 1) {
        const w = nbr[k];

        if (stamp[w] !== gen && (level.label === undefined || order[w].labelSet.has(level.label))) {
          stamp[w] = gen;
          next.push(w);
        }
      }
    }

    frontier = next;
  }

  return { far: frontier as number[], generation: gen };
};

/** Per aggregate with an argument, the seed vectors its group values fold from; an extremum's start at its identity. */
const seedVectors = (
  aggs: readonly (StartFoldAgg | undefined)[],
  n: number,
): ({ sum: Float64Array; have: Float64Array } | undefined)[] =>
  aggs.map((agg) => {
    if (agg?.argFn === undefined) {
      return undefined;
    }

    const sum = new Float64Array(n);

    // An extremum's seed starts at its identity, so a vertex with no value cannot win (item 2929).
    if (agg.name === 'min' || agg.name === 'max') {
      sum.fill(identityOf(agg.name));
    }

    return { sum, have: new Float64Array(n) };
  });

/**
 * Per swept DISTINCT aggregate, each REACHED far vertex's `valueKey` (the general fold's own equivalence), and for
 * `sum` / `avg` DISTINCT its number too (item 2934). Filled by the far pass.
 */
const distinctVectors = (
  aggs: readonly (StartFoldAgg | undefined)[],
  n: number,
): {
  keysAt: Map<number, Int32Array>;
  valuesAt: Map<number, Float64Array>;
} => {
  // Item 3041: each far vertex's DISTINCT key as an interned INTEGER id (`-1` for none), not a `valueKey` string per
  // vertex (item 3038's change, measurable once item 3040 made this row's peak deterministic).
  const keysAt = new Map<number, Int32Array>();
  const valuesAt = new Map<number, Float64Array>();

  for (const [i, agg] of aggs.entries()) {
    if (agg !== undefined && isSweptDistinct(agg.name)) {
      keysAt.set(i, new Int32Array(n).fill(-1));
    }

    if (agg?.name === 'sumDistinct' || agg?.name === 'avgDistinct') {
      valuesAt.set(i, new Float64Array(n));
    }
  }

  return { keysAt, valuesAt };
};

/**
 * Records one far vertex's value for a `sum` / `avg` DISTINCT (item 2934); `false` hands the query back, which a
 * non-number does (`sum` raises there). Same-key numbers are the same number except `0` / `-0`, and which of those
 * a group keeps cannot show: its sum folds from an initial `0`, as the general path's does, and `0 + -0` is `0`.
 */
const distinctValueOk = (values: Float64Array | undefined, x: unknown, v: number): boolean => {
  if (values === undefined || x === null || x === undefined) {
    return true;
  }

  if (typeof x !== 'number') {
    return false;
  }

  values[v] = x;

  return true;
};

/**
 * Each group's DISTINCT counts, written into its `acc` value slots, from one reachability sweep per group.
 *
 * KEYS ARE INTERNED TO INTEGERS FIRST, then counted per group with a generation-stamped array: at three hops a
 * group reaches nearly every vertex, and a `Set<string>` add per reached vertex per group was most of the cost
 * (588-604 ms against 110-126 at two hops, item 2930's first cut). `valueKey` stays the equivalence: two values
 * share an id exactly when they share a key.
 */
/**
 * Item 3041 (item 3038's interner): `valueKey`'s equivalence as integer ids. `valueKey` writes ANY object carrying an
 * `id` (an element, or a map with an `id` field) as `@<String(id)>`, so those intern on `String(id)` in their own table,
 * which allocates nothing for a string id; every other value interns on its `valueKey`. No other value's `valueKey`
 * begins with `@`, so the two tables cannot collide (`chain-start-grouped-fold.test.ts` pins the `bT` case).
 */
const keyIdInterner = (): { idOf: (x: unknown) => number; count: () => number } => {
  const byId = new Map<string, number>();
  const byKey = new Map<string, number>();
  let next = 0;

  return {
    idOf: (x) => {
      const asId = typeof x === 'object' && x !== null && 'id' in x;
      const table = asId ? byId : byKey;
      const k = asId ? String(x.id) : valueKey(x);
      let id = table.get(k);

      if (id === undefined) {
        id = next;
        next += 1;
        table.set(k, id);
      }

      return id;
    },
    count: () => next,
  };
};

const distinctCounts = (
  graph: Graph,
  levels: readonly Level[],
  groups: Iterable<{ acc: Float64Array; starts: number[] }>,
  idsAt: ReadonlyMap<number, Int32Array>,
  valuesAt: ReadonlyMap<number, Float64Array>,
  idCount: number,
): void => {
  // Every id array has one slot per vertex, and this runs only when there is at least one.
  const n = idsAt.values().next().value?.length ?? 0;
  const stamp = new Uint32Array(n);
  const seen = new Uint32Array(idCount);
  let generation = 0;
  let mark = 0;
  const list = [...groups];

  // Item 3034: up to `MAX_SWEPT_GROUPS` groups share ONE reachability sweep (a membership bitset per vertex) instead of
  // one sweep each; each group then reads its far set off the bits, in vertex order.
  if (list.length <= MAX_SWEPT_GROUPS) {
    const { bits, words } = groupReach(
      graph,
      levels,
      list.map((group) => group.starts),
      n,
    );

    for (const [g, group] of list.entries()) {
      const word = g >>> 5;
      const bit = 1 << (g & 31);

      for (const [i, at] of idsAt) {
        const values = valuesAt.get(i);
        let count = 0;
        let sum = 0;

        mark += 1;

        for (let z = 0; z < n; z += 1) {
          const id = (bits[z * words + word] & bit) === 0 ? -1 : at[z];

          if (id >= 0 && seen[id] !== mark) {
            seen[id] = mark;
            count += 1;
            sum += values?.[z] ?? 0;
          }
        }

        group.acc[i * 3 + 1] = values === undefined ? count : sum;
        group.acc[i * 3 + 2] = count;
      }
    }

    return;
  }

  for (const group of list) {
    const swept = farSetFrom(graph, levels, group.starts, stamp, generation);

    ({ generation } = swept);

    for (const [i, at] of idsAt) {
      const values = valuesAt.get(i);
      let count = 0;
      let sum = 0;

      mark += 1;

      for (const z of swept.far) {
        const id = at[z];

        if (id >= 0 && seen[id] !== mark) {
          seen[id] = mark;
          count += 1;
          sum += values?.[z] ?? 0;
        }
      }

      // `count(DISTINCT)` reads its count from the value slot; `sum` / `avg` DISTINCT read the sum there and the
      // count beside it (item 2934), overwriting what `accumulateVertex` left.
      group.acc[i * 3 + 1] = values === undefined ? count : sum;
      group.acc[i * 3 + 2] = count;
    }
  }
};

/** The conjunction of `items`, compiled, or `undefined` for none. */
const conjunction = (items: Expr[]): CompiledExpr | undefined => {
  if (items.length === 0) {
    return undefined;
  }

  return compileExpr(items.length === 1 ? items[0] : { kind: 'and', items });
};

/** A gate keeps the bound vertex when there is none, or when it is TRUE (UNKNOWN and FALSE drop, as `WHERE`). */
const passes = (gate: CompiledExpr | undefined, env: FoldEnv): boolean =>
  gate === undefined || asTruth(gate(env)) === true;

/**
 * The match's `WHERE` split into the conjuncts on the KEY's node and those on the FAR node (item 2933), each
 * compiled as one predicate (`undefined` when there are none), or `null` when any conjunct reads another variable,
 * two of them, or none: every walk through a key vertex shares its conjunct's value, and every walk ending at a far
 * vertex shares that one's, which is what lets each drop a whole vertex. A filter on another node changes WHICH walks
 * exist between them, which no per-vertex gate expresses.
 */
const keyAndFarGates = (
  m: Clause,
  keyVar: string,
  farVar: string,
): { keyGate: CompiledExpr | undefined; farGate: CompiledExpr | undefined } | null => {
  const where = m.kind === 'match' ? m.where : undefined;

  if (where === undefined) {
    return { keyGate: undefined, farGate: undefined };
  }

  const onKey: Expr[] = [];
  const onFar: Expr[] = [];

  for (const conjunct of where.kind === 'and' ? where.items : [where]) {
    const reads = freePredicateVars(conjunct);

    if (reads.size !== 1) {
      return null;
    }

    if (reads.has(keyVar)) {
      onKey.push(conjunct);
    } else if (reads.has(farVar)) {
      onFar.push(conjunct);
    } else {
      return null;
    }
  }

  return { keyGate: conjunction(onKey), farGate: conjunction(onFar) };
};

/**
 * `MATCH <chain of 1+ segments> RETURN <start-only key> AS g, <count / sum / avg of the far node>` GROUPED, from
 * SEEDED backward recurrences (item 2928): `walksFromStart` seeded with `x(z)` gives each start `v` the sum of
 * `x` over its walks, seeded with `[x(z) non-null]` the number of those walks with a value, and unseeded the walk
 * count. A group's `sum` is the sum of its starts' first vector, `count(x)` of the second, `count(*)` of the third,
 * and `avg` the ratio, so no path is materialized.
 *
 * WHY IT IS THE SAME ANSWER: the key reads only the start, so a start's walks all land in its group; an aggregate
 * reads only the far node, so a walk contributes `x(end)`. The general path's group is the multiset of `x(end)`
 * over the group's walks, and these are its sum, its non-null count and its row count. Floats re-associate,
 * within item 2401's contract. Keys compare under `valueKey`'s equivalence (`objectKeyInterner`).
 *
 * EVALUATION IS CONFINED TO WHAT THE GENERAL PATH EVALUATES: `x` only on far vertices some walk REACHES (a forward
 * `levelWalk` first), and the key only on starts with at least one walk. An unreachable vertex whose `x` would
 * raise therefore cannot raise here either. A non-number reaching `sum` / `avg` hands the query back (`null`), so
 * the general path raises its own error.
 *
 * `min` / `max` since item 2929, through `extremaFromStart`; `count(DISTINCT x)` since item 2930, through a
 * per-group reachability sweep (`distinctCounts`); a `WHERE` on the key's node and / or the far node since item
 * 2933 (`keyAndFarGates`). Not other DISTINCT aggregates, not a WHERE on another node, ORDER BY, window, HAVING or explicit GROUP BY yet.
 * `count(*)` ALONE is `chainGroupedLevels`', which `compileLinear` builds first.
 */
export const detectChainStartGroupedFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  // Item 3019: the fewest hops admitted — `1` only where the one-hop rungs (`groupHopShortcut`,
  // `groupedHopAggregate`) both decline, so a shape either answers keeps its route (item 2938's rule).
  minHops = 2,
  // Item 3268: every START-LABEL vertex opens its group even with no walk (the OPTIONAL form's null-filled row).
  openEmpty = false,
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const { projection } = ret;

  if (
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    !cret.projection.aggregating
  ) {
    return null;
  }

  // Item 3272: a lone UNDIRECTED hop too, where `minHops` is 1: `compileLinear` passes 1 only when both one-hop grouped
  // rungs (item 3096's undirected tally among them) declined, so the shapes they answer keep their routes.
  const shape = chainShapeOf(withoutWhere(m), minHops, minHops === 1);

  if (shape === null) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (startVar === undefined || farVar === undefined || startVar === farVar) {
    return null;
  }

  // The chain node the key reads, by position (item 2931): the start (0) or a MIDDLE node, never the far one.
  const positionOf = (name: string): number =>
    name === startVar
      ? 0
      : pattern.segments.findIndex(
          (seg, k) => k < pattern.segments.length - 1 && seg.node.variable === name,
        ) + 1;
  let keyAt = -1;
  let at = -1;
  let keyVar = startVar;
  const aggs: (StartFoldAgg | undefined)[] = [];

  for (const [i, item] of projection.items.entries()) {
    const agg = startFoldAggOf(item.expr, farVar);

    if (agg !== null) {
      aggs.push(agg);
      continue;
    }

    const reads = freePredicateVars(item.expr);

    if (keyAt !== -1 || cret.projection.items[i].isAgg || reads.size !== 1) {
      return null;
    }

    [keyVar] = reads;
    at = positionOf(keyVar);

    if (at < 0 || (at === 0 && keyVar !== startVar)) {
      return null;
    }

    keyAt = i;
    aggs.push(undefined);
  }

  if (keyAt === -1 || aggs.length < 2) {
    return null;
  }

  // Item 2980: `WHERE start <> far` / `start = far` on a START-keyed `count(*)`: each start's walk count less (or
  // only) its closed walks, item 2972's `endpointAdjust` over the backward counts. Only `count(*)` items: any other
  // aggregate is seeded by far-vertex values the adjustment does not reach.
  const endpoint = endpointCompareOf(m, startVar, farVar);
  const compared = endpoint === 'eq' || endpoint === 'neq';

  if (compared && (at !== 0 || aggs.some((agg) => agg?.argFn !== undefined))) {
    return null;
  }

  const gates = compared
    ? { keyGate: undefined, farGate: undefined }
    : keyAndFarGates(m, keyVar, farVar);

  if (gates === null) {
    return null;
  }

  const { keyGate, farGate } = gates;
  const keyFn = compileExpr(projection.items[keyAt].expr);
  const names = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const { u: reach, order } = levelWalk(graph, levels, startLabel);
    const n = order.length;
    // Per aggregate: the seed vectors its group values are built from (`count(*)` needs none).
    const seeds = seedVectors(aggs, n);

    // `count(DISTINCT x)`: each REACHED far vertex's `valueKey(x)` (the general fold's own equivalence), once.
    const { keysAt, valuesAt } = distinctVectors(aggs, n);
    const distinctIds = keyIdInterner();

    // A far-only `WHERE` (item 2933) keeps a far vertex when it is TRUE; `farOK` then seeds the walk count, so
    // `count(*)` and group membership count only the walks that end at a vertex the filter keeps.
    const farOK = farGate === undefined ? undefined : new Float64Array(n);
    const stringSeeds: (StringSeeds | undefined)[] = [];
    // Item 3040: the per-vertex loops below run over HOISTED arrays with indexed reads. `for…of` over a `Map` and over
    // `.entries()` made an iterator and an entry array per far vertex: ~800,000 arrays and ~400,000 iterators for one
    // three-hop `a.k, sum(z.n)` at 200,000 nodes (`heapStats`), the bulk of its 71 MiB warm peak.
    const keyAggs = [...keysAt.keys()];
    const keyArrays = [...keysAt.values()];

    for (let v = 0; v < n; v += 1) {
      if (reach[v] === 0) {
        continue;
      }

      binding.set(farVar, order[v]);

      if (!passes(farGate, env)) {
        continue;
      }

      farOK?.fill(1, v, v + 1);

      for (let e = 0; e < keyAggs.length; e += 1) {
        const i = keyAggs[e];
        const keys = keyArrays[e];
        const x = aggs[i]!.argFn!(env);

        keys[v] = x === null || x === undefined ? -1 : distinctIds.idOf(x);

        if (!distinctValueOk(valuesAt.get(i), x, v)) {
          return null;
        }
      }

      // Item 3271: a STRING extremum seeds by rank once every value is known (`string-extrema.ts`).
      if (!seedAggs(aggs, seeds, env, v, stringSeeds, seedOne)) {
        return null;
      }
    }

    const ranks = rankAllStrings(stringSeeds, seeds);

    if (ranks === null) {
      return null;
    }

    // THE KEY'S NODE SPLITS THE CHAIN (item 2931): a forward walk over the prefix gives each vertex at position
    // `at` its walk count IN (`prefix`, 1 for the start), and every backward recurrence runs over the suffix only,
    // from that position's label. A group's value is then `Σ prefix(m) · suffix(m)` over its vertices `m`, the
    // same split item 2786 counts a middle-keyed `count(*)` with; an extremum needs only `prefix(m) > 0`.
    const sufLevels = levels.slice(at);
    const sufLabel = at === 0 ? startLabel : levels[at - 1].label;
    const prefix = at === 0 ? undefined : levelWalk(graph, levels.slice(0, at), startLabel).u;
    // Item 3139: every backward recurrence over the suffix in ONE pass (`batchedPasses`): the walk count, and per item
    // its Σ x (a summing aggregate only) and non-null count. Bit-identical to one `walksFromStart` call each.
    const summed = (name: StartFoldAgg['name']): boolean =>
      name !== 'count' && !isSweptDistinct(name) && name !== 'min' && name !== 'max';
    const batched = batchedPasses(
      graph,
      sufLevels,
      sufLabel,
      farOK,
      seeds.map((seed, i) =>
        seed === undefined
          ? undefined
          : { sum: summed(aggs[i]!.name) ? seed.sum : undefined, have: seed.have },
      ),
    );
    const walks = compared
      ? endpointAdjust(graph, levels, startLabel, batched.first, order, endpoint)
      : batched.first;
    const folded = seeds.map((seed, i) => {
      if (seed === undefined) {
        return undefined;
      }

      const min = aggs[i]!.name === 'min';
      const sum =
        min || aggs[i]!.name === 'max'
          ? extremaFromStart(graph, sufLevels, sufLabel, seed.sum, min)
          : batched.sums[i];

      return { sum, have: batched.haves[i]! };
    });
    const groupId = objectKeyInterner();
    const groups = new Map<unknown, { key: unknown; acc: Float64Array; starts: number[] }>();
    // Per item: [walks, Σ x, non-null count]; only the slots an item reads are used.
    const width = aggs.length * 3;

    for (let v = 0; v < n; v += 1) {
      const p = prefix === undefined ? 1 : prefix[v];

      if (p === 0 || (walks[v] === 0 && !opensEmpty(openEmpty, startLabel, order[v]))) {
        continue;
      }

      binding.set(keyVar, order[v]);

      // A `WHERE` on the KEY's node alone (item 2933) drops the vertex, and with it every walk through it.
      if (!passes(keyGate, env)) {
        continue;
      }

      const key = keyFn(env);
      const id = groupId(key);
      let group = groups.get(id);

      if (group === undefined) {
        group = { key, acc: new Float64Array(width), starts: [] };

        for (const [i, agg] of aggs.entries()) {
          if (agg?.name === 'min' || agg?.name === 'max') {
            group.acc[i * 3 + 1] = identityOf(agg.name);
          }
        }

        groups.set(id, group);
      }

      if (keysAt.size > 0) {
        group.starts.push(v);
      }

      accumulateVertex(group.acc, aggs, folded, v, p, walks[v]);
    }

    if (keysAt.size > 0) {
      distinctCounts(graph, sufLevels, groups.values(), keysAt, valuesAt, distinctIds.count());
    }

    const rows: Row[] = [];

    for (const { key, acc } of groups.values()) {
      const row: Row = {};

      for (const [i, agg] of aggs.entries()) {
        row[names[i]] = rankedCell(
          ranks[i],
          agg === undefined ? key : startFoldCell(agg, acc, i * 3),
        );
      }

      rows.push(row);
    }

    return rows;
  };
};

/**
 * Item 3268: under `openEmpty` a start with NO walk still opens its group (its OPTIONAL row is null-filled, so it folds
 * nothing in: `sum` / `avg` / `min` / `max` stay null, `count(x)` 0), provided it carries the start label.
 */
const opensEmpty = (openEmpty: boolean, startLabel: string | undefined, v: Vertex): boolean =>
  openEmpty && (startLabel === undefined || v.labelSet.has(startLabel));

/** How many times a level-walk ordered page ran: a test's machine-independent evidence of the route (item 2945). */
let levelRowsRuns = 0;

/**
 * TEST ONLY: how many level-walk ordered pages have run in this process. Item 2922 first pinned the 2-hop wiring with
 * a WALL-CLOCK budget, and a sibling budget in the Gremlin suite failed CI twice on the shared runners; a route
 * choice is answer-equivalent, so its evidence must not depend on the machine (item 2887's compaction counter is
 * the precedent).
 */
export const orderedLevelRowsRunsForTest = (): number => levelRowsRuns;

/**
 * `MATCH <chain> [WHERE <far only>] RETURN <far only> ORDER BY … LIMIT n` from the LEVEL WALK (item 2920):
 * every path ending at the same far vertex yields the SAME row when the projection reads only that
 * vertex, so the page is the far vertices' rows in sort order, each repeated up to its path multiplicity
 * `u_v`, until `skip + limit` rows exist. The row-per-path sweep built ALL of them (3.2M rows at three hops
 * for a five-row page, 1806 ms).
 *
 * The vertex rows are ranked by the engine's own `sortRowsByColumns` on the plan's own sorts, keeping the
 * top `cap` vertices: the top `cap` rows always come from them, since every vertex contributes at least
 * one row. Ties between DIFFERENT vertices with equal keys may resolve either way, which the walk-order
 * contract leaves unspecified. Repeats are fresh shallow copies, so no two output rows alias. The caller
 * pages the result with the same `sortedRows` as the path sweep.
 */
export const orderedLevelRows = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  plan: SortPlan,
  cap: number,
  /** The chain lengths this caller owns: `[3, Infinity]` for `chainOrderedProjection`, `[2, 2]` for hop2's. */
  segments: readonly [min: number, max: number] = [3, Number.POSITIVE_INFINITY],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const proj = cret.projection;

  if (ret.projection.distinct || proj.star || proj.aggregating || proj.items.length === 0) {
    return null;
  }

  // `segments` is the CALLER's chain-length range, so each rung keeps its own precedence: the chain rung
  // owns three segments and up, and `hop2OrderedProjection` asks for exactly two (item 2922). One hop
  // stays with the one-hop rungs.
  const shape = chainShapeOf(withoutWhere(m), segments[0]);

  if (shape === null || shape.pattern.segments.length > segments[1]) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (farVar === undefined) {
    return null;
  }

  for (const item of ret.projection.items) {
    for (const name of freePredicateVars(item.expr)) {
      if (name !== farVar) {
        return null;
      }
    }
  }

  // Item 3093 admitted a NON-key output column (`RETURN z, z.n AS y ORDER BY y`) behind a RUN-TIME tie check that
  // declined to the general path whenever two DIFFERENT vertices tied on the keys in the page or at its cut, so the
  // page equalled the sweep's row for row. ITEM 3410 REMOVED IT: the ordering contract (CLAUDE.md, 2026-11-22) makes an
  // equal-key group a MULTISET and leaves which tied rows a LIMIT keeps to the walk (item 3310 relies on the same), and
  // the check's own stated reason was that "nothing is won". Something is: a two-hop page on a heavily tied far key
  // (`RETURN c.n ORDER BY c.k DESC LIMIT 5`, ~2,000 vertices per `k`) declined EVERY run and the sweep read 1,443 ms.
  // Tests compare pages under the contract (`fixtures/validPage.ts`), not positionally.

  const gates = startAndFarGates(m, pattern.start.variable, farVar);

  if (gates === null) {
    return null;
  }

  const { startGate, farGate: gate } = gates;
  // Item 3111: a hidden key on the far element ITSELF (unprojected) is filled from the vertex; any other element is not
  // bound here, so it declines.
  const self = elementColumn(farVar);
  const hidden = plan.sorts.filter((sort) => sort.from !== undefined);

  if (hidden.some(({ from }) => from!.col.startsWith('\u0000element:') && from!.col !== self)) {
    return null;
  }

  const window: SortPlan = { sorts: plan.sorts, skip: 0, limit: cap };

  return (graph: Graph, params: Params) => {
    levelRowsRuns += 1;
    const { u, order } = levelWalk(
      graph,
      levels,
      startLabel,
      startKeepOf(startGate, pattern.start.variable, params, graph),
    );
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const vertexRows: Row[] = [];
    const mult = new Map<Row, number>();

    for (let v = 0; v < order.length; v += 1) {
      const paths = u[v];

      if (paths === 0) {
        continue;
      }

      binding.set(farVar, order[v]);

      if (gate !== undefined && asTruth(gate(env)) !== true) {
        continue;
      }

      const row = projectRow(proj, binding, params, graph);

      // Item 3094: HIDDEN keys (`ColSort.from`) are filled before ranking, so the tie check reads them too.
      for (const { col, from } of hidden) {
        row[col] = propOf(from!.col === self ? order[v] : row[from!.col], from!.prop);
      }

      vertexRows.push(row);
      mult.set(row, paths);
    }

    const out: Row[] = [];

    const ranked = sortRowsByColumns(vertexRows, window, params);

    for (const row of ranked) {
      const times = mult.get(row) ?? 1;

      for (let k = 0; k < times && out.length < cap; k += 1) {
        out.push(k === 0 ? row : { ...row });
      }

      if (out.length >= cap) {
        break;
      }
    }

    for (const row of hidden.length === 0 ? [] : out) {
      for (const { col } of hidden) {
        delete row[col];
      }
    }

    return out;
  };
};

/** The `WHERE`'s conjuncts. */
const conjunctsOf = (where: Expr | undefined): readonly Expr[] => {
  if (where === undefined) {
    return [];
  }

  return where.kind === 'and' ? where.items : [where];
};

/**
 * A two-or-more-segment chain whose RELATIONSHIP VARIABLES are read (item 2973) — `[r:E]` segments, a `WHERE` whose
 * conjuncts each read ONE relationship variable (an edge filter), and `RETURN count(*)` or one aggregate over the
 * LAST relationship's properties — or `null`. Item 2012's `chainShapeOf` refuses any relationship variable, so these
 * fell to the path matcher: `sum(r.w)` over two hops 511 ms, two edge filters under `count(*)` 563.
 */
/**
 * Item 3392: `plainRel`, but admitting the relationship's own element `WHERE` when it CANNOT RAISE and reads ONLY that
 * relationship's variable — the segment filter a clause conjunct on it already is. `MATCH (a:Q)-[:E]->(b)-[e:E WHERE
 * e.w = 3]->(c) RETURN count(*)` read 1688 ms against the clause spelling's 182 (200,000 vertices / fanout 8).
 * A CLAUSE-LEVEL lift (`liftRelWhere`) was built first and REFUTED: it moved the filter out of the general matcher's
 * expansion, and a 2-hop row projection behind a selective start went 43 -> 1707 ms, a far `sum` 1956 -> 2388.
 */
const inlineRelOk = (rel: RelPattern): boolean =>
  (rel.properties?.length ?? 0) === 0 &&
  rel.quantifier === undefined &&
  (rel.where === undefined ||
    (rel.variable !== undefined &&
      predicateCannotRaise(rel.where) &&
      [...freePredicateVars(rel.where)].every((name) => name === rel.variable)));

/** Item 3392: each relationship's own element `WHERE` (admitted by `inlineRelOk`), as that segment's first filter. */
const inlineRelFilters = (pattern: PathPattern): Map<string, Expr[]> => {
  const filters = new Map<string, Expr[]>();

  for (const { rel } of pattern.segments) {
    if (rel.where !== undefined && rel.variable !== undefined) {
      filters.set(rel.variable, [rel.where]);
    }
  }

  return filters;
};

const edgeChainOf = (
  m: Clause,
): {
  startLabel: string | undefined;
  segments: EdgeSegment[];
  lastRel: string | undefined;
  farVar: string | undefined;
  // Item 3391: the conjuncts reading ONLY the start variable, as one per-start keep (item 2936's treatment of a start
  // filter in the vertex folds). `undefined` when there are none.
  startVar: string | undefined;
  startFilter: CompiledExpr | undefined;
} | null => {
  if (m.kind !== 'match' || m.optional || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;
  const { label: startLabel } = pattern.start;

  if (
    pattern.segments.length < 2 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    !plainNode(pattern.start) ||
    (startLabel !== undefined && startLabel.kind !== 'label')
  ) {
    return null;
  }

  // A REPEATED variable is an equality constraint a walk count cannot see: decline. Its mutant SURVIVES today because
  // an upstream lowering already declines the shape; the check stays, since dropping it would be a silent wrong answer
  // the moment that lowering changes (item 2973).
  const names = [pattern.start.variable];
  const shapes: Omit<EdgeSegment, 'filter'>[] = [];

  for (const { rel, node } of pattern.segments) {
    const { label: type } = rel;
    const { label } = node;

    if (
      !inlineRelOk(rel) ||
      !plainNode(node) ||
      (rel.direction !== 'out' && rel.direction !== 'in') ||
      type?.kind !== 'label' ||
      (label !== undefined && label.kind !== 'label')
    ) {
      return null;
    }

    names.push(node.variable, rel.variable);
    shapes.push({
      type: type.name,
      forward: rel.direction === 'out',
      label: label?.name,
      relVar: rel.variable,
    });
  }

  const named = names.filter((n): n is string => n !== undefined);

  if (new Set(named).size !== named.length || shapes.every((g) => g.relVar === undefined)) {
    return null;
  }

  // Each conjunct must read exactly one relationship variable; it filters that segment's edges. Item 3391: or ONLY the
  // start variable, which filters the starts. `MATCH (a:Q)-[:E]->(b)-[e:E]->(c) WHERE a.k < 50 AND e.w = 3
  // RETURN count(*)` fell to the path matcher: 2042 ms against 188 without the start conjunct (200,000 vertices /
  // fanout 8).
  const filters = inlineRelFilters(pattern);
  const startVar = pattern.start.variable;
  const startConjuncts: Expr[] = [];

  for (const conjunct of conjunctsOf(m.where)) {
    const reads = freePredicateVars(conjunct);
    const [only] = reads;

    if (reads.size === 1 && startVar !== undefined && only === startVar) {
      startConjuncts.push(conjunct);
      continue;
    }

    if (reads.size !== 1 || !shapes.some((g) => g.relVar === only)) {
      return null;
    }

    filters.set(only, [...(filters.get(only) ?? []), conjunct]);
  }

  const segments = shapes.map((g) => {
    const own = g.relVar === undefined ? [] : (filters.get(g.relVar) ?? []);
    const filter =
      own.length === 0
        ? undefined
        : compileExpr(own.length === 1 ? own[0] : { kind: 'and', items: own });

    return { ...g, filter, lifted: liftedSegmentFilter(own, g.relVar) };
  });

  return {
    startLabel: startLabel?.name,
    segments,
    lastRel: shapes.at(-1)?.relVar,
    farVar: pattern.segments.at(-1)?.node.variable,
    startVar,
    startFilter:
      startConjuncts.length === 0
        ? undefined
        : compileExpr(
            startConjuncts.length === 1
              ? startConjuncts[0]
              : { kind: 'and', items: startConjuncts },
          ),
  };
};

/**
 * `count(*)` or one aggregate over the LAST relationship variable, over a chain of edge segments (item 2973), from
 * forward walk counts: a kept edge adds its source's count to its far end, and the aggregate folds each kept
 * LAST-segment edge with its source's count through `foldLevel` — the same fold, and so the same null, DISTINCT and
 * weighted-bail rules, the vertex folds use, with the relationship variable bound where they bind the far node.
 * A walk recurrence is exact here for the reason this module's header measured: a chain pattern counts WALKS.
 * Only TWO OR MORE segments: the one-hop edge aggregates keep `hopAggregate`, which this slot's being set disables.
 */
export const detectChainEdgeFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const shape = edgeChainOf(m);
  const proj = cret.projection;

  if (
    shape === null ||
    !proj.aggregating ||
    proj.items.length !== 1 ||
    ret.projection.items.length !== 1 ||
    (proj.groupKeys?.length ?? 0) > 0 ||
    proj.skip !== undefined ||
    proj.limit !== undefined ||
    (proj.orderBy?.length ?? 0) > 0
  ) {
    return null;
  }

  const node = ret.projection.items[0].expr;
  const star = node.kind === 'func' && node.name === 'count' && node.star && !node.distinct;
  const agg =
    node.kind === 'func' &&
    !node.star &&
    node.args.length === 1 &&
    (node.name === 'sum' ||
      node.name === 'avg' ||
      node.name === 'min' ||
      node.name === 'max' ||
      node.name === 'count')
      ? node
      : undefined;

  if (!star && agg === undefined) {
    return null;
  }

  // Item 3422: the aggregate may read ANY segment's relationship, not only the last one's.
  const at = aggregateSegment(agg, shape.segments);

  if (at < 0) {
    return null;
  }

  const outName = proj.items[0].name;
  const argFn = agg === undefined ? undefined : compileExpr(agg.args[0]);
  const { startLabel, segments } = shape;

  if (agg !== undefined && argFn !== undefined && at < segments.length - 1) {
    return innerEdgeFold(shape, at, agg, argFn, outName);
  }

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const { order, u } = walkToLastSegment(graph, startLabel, segments, env, {
      variable: shape.startVar,
      filter: shape.startFilter,
    });
    const lastSegment = segments[segments.length - 1];

    // An unfiltered LAST segment under `count(*)` needs no edge either.
    if (argFn === undefined && lastSegment.filter === undefined) {
      let total = 0;

      for (const w of stepTableSegment(graph, u, lastSegment)) {
        total += w;
      }

      return [{ [outName]: total }];
    }

    // Item 3404: a filtered last segment under `count(*)` is a weighted edge count, not a next level.
    if (argFn === undefined) {
      return [{ [outName]: countEdgeSegment(order, u, lastSegment, env) }];
    }

    const edges: unknown[] = [];
    const weights: number[] = [];

    // Item 3405: the kept edges only (no next level), through the lifted filter.
    visitKeptEdges(order, u, lastSegment, env, (edge, w) => {
      edges.push(edge);
      weights.push(w);
    });

    const value = foldLevel({
      u: Float64Array.from(weights),
      order: edges as Vertex[],
      name: agg!.name as FoldPass['name'],
      distinct: Boolean(agg!.distinct),
      argFn,
      env,
      binding,
      farVar: shape.lastRel!,
    });

    return value === WEIGHTED_BAIL ? null : [{ [outName]: value }];
  };
};

/** Item 3422: the chain aggregate over a NON-last relationship, weighted per kept edge (`innerEdgeWeights`). */
const innerEdgeFold =
  (
    shape: NonNullable<ReturnType<typeof edgeChainOf>>,
    at: number,
    agg: Extract<Expr, { kind: 'func' }>,
    argFn: CompiledExpr,
    outName: string,
  ): RowsFn =>
  (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const { edges, weights } = innerEdgeWeights(graph, shape.startLabel, shape.segments, at, env, {
      variable: shape.startVar,
      filter: shape.startFilter,
    });
    const value = foldLevel({
      u: weights,
      order: edges as Vertex[],
      name: agg.name as FoldPass['name'],
      distinct: Boolean(agg.distinct),
      argFn,
      env,
      binding,
      farVar: shape.segments[at].relVar!,
    });

    return value === WEIGHTED_BAIL ? null : [{ [outName]: value }];
  };

/**
 * Item 2976: item 2973's edge chain GROUPED by a key reading only the FAR node — `RETURN z.k AS g, sum(r.w)` —
 * with `count(*)` or aggregates over the LAST relationship. Each kept last-segment edge carries its source's walk
 * count; it lands in its far vertex's group, and each group folds its edges through `foldLevel` exactly as the
 * ungrouped rung folds them all. The same answer because every walk ending on that edge has that far vertex, so
 * that key. Keys compare under `objectKeyInterner` (the general path's equivalence); group order is first-seen,
 * walk order, unspecified since 2026-11-22. A `sum` / `avg` meeting a non-number hands the query back.
 */
export const detectChainGroupedEdgeFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const { projection } = ret;
  const shape = edgeChainOf(m);

  if (
    shape?.farVar === undefined ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    !cret.projection.aggregating
  ) {
    return null;
  }

  const { farVar, lastRel, startLabel, segments } = shape;
  let keyAt = -1;
  const aggs: (GroupedFoldAgg | undefined)[] = [];

  for (const [i, item] of projection.items.entries()) {
    const agg = lastRel === undefined ? null : groupedFoldAggOf(item.expr, lastRel);
    const star = item.expr.kind === 'func' && item.expr.star;

    if (agg !== null || (star && lastRel === undefined)) {
      aggs.push(agg ?? { name: 'count', distinct: false, argFn: PRESENT });
      continue;
    }

    const reads = freePredicateVars(item.expr);

    if (keyAt !== -1 || cret.projection.items[i].isAgg || reads.size !== 1 || !reads.has(farVar)) {
      return null;
    }

    keyAt = i;
    aggs.push(undefined);
  }

  if (keyAt === -1 || aggs.length < 2) {
    return null;
  }

  const keyFn = compileExpr(projection.items[keyAt].expr);
  const names = cret.projection.items.map((it) => it.name);
  const lastSegment = segments[segments.length - 1];

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const { order, u } = walkToLastSegment(graph, startLabel, segments, env, {
      variable: shape.startVar,
      filter: shape.startFilter,
    });
    const groupId = objectKeyInterner();
    const groups = new Map<unknown, { key: unknown; edges: unknown[]; weights: number[] }>();

    // Item 3405: the kept edges only (no next level), through the lifted filter.
    visitKeptEdges(order, u, lastSegment, env, (edge, w) => {
      binding.set(farVar, lastSegment.forward ? edge.to : edge.from);

      const key = keyFn(env);
      const id = groupId(key);
      let group = groups.get(id);

      if (group === undefined) {
        group = { key, edges: [], weights: [] };
        groups.set(id, group);
      }

      group.edges.push(edge);
      group.weights.push(w);
    });

    binding.delete(farVar);

    const rows: Row[] = [];

    for (const { key, edges, weights } of groups.values()) {
      const row: Row = {};
      const subU = Float64Array.from(weights);

      for (const [i, agg] of aggs.entries()) {
        if (agg === undefined) {
          row[names[i]] = key;
          continue;
        }

        const value = foldLevel({
          u: subU,
          order: edges as Vertex[],
          ...agg,
          env,
          binding,
          farVar: lastRel ?? farVar,
        });

        if (value === WEIGHTED_BAIL) {
          return null;
        }

        row[names[i]] = value;
      }

      rows.push(row);
    }

    return rows;
  };
};

/** The count item of item 2979's optional chain: `count(*)` (`star`) or `count(<a chain node>)`; else `null`. */
const optionalCountOf = (expr: Expr, chainVars: ReadonlySet<string>): 'star' | 'walks' | null => {
  if (expr.kind !== 'func' || expr.name !== 'count' || expr.distinct) {
    return null;
  }

  if (expr.star) {
    return 'star';
  }

  const [arg] = expr.args;

  return expr.args.length === 1 && arg.kind === 'var' && chainVars.has(arg.name) ? 'walks' : null;
};

/**
 * Item 2979: `MATCH (a[:L]) OPTIONAL MATCH (a)-[:T]->…->(z) RETURN <key on a>, count(z)` (or `count(*)`), from the
 * start-side walk recurrence (`walksFromStart`). Each start `a` contributes its walk count `f(a)` to its key's
 * group: `count(<a chain node>)` counts the walks, since every walk row binds that node non-null and a start with
 * NO walk keeps one row whose optional variables are null; `count(*)` counts `max(f(a), 1)` for that same row. Every
 * start therefore opens its group, even at zero, as the general path's null-padded row does.
 *
 * Two segments and up: the one-hop form is `optionalGroupedHopCount`'s (item 2123). Declined: a `WHERE` on either
 * clause, a labelled optional start, a key reading anything but `a`, `DISTINCT`, any other aggregate.
 */
type OptionalChain = {
  readonly startVar: string;
  readonly label: string | undefined;
  readonly levels: readonly Level[];
  readonly chainVars: ReadonlySet<string>;
  readonly ret: Extract<Clause, { kind: 'return' }>;
  readonly cret: Extract<CClause, { kind: 'return' }>;
};

/** Item 2979's clause shape: `MATCH (a[:L]) OPTIONAL MATCH <plain chain from (a)> RETURN …`, or `null`. */
const optionalChainOf = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): OptionalChain | null => {
  const [first, opt, ret] = clauses;
  const [, , cret] = compiled;

  if (
    clauses.length !== 3 ||
    first?.kind !== 'match' ||
    first.optional ||
    first.where !== undefined ||
    first.patterns.length !== 1 ||
    opt?.kind !== 'match' ||
    !opt.optional ||
    ret?.kind !== 'return' ||
    cret?.kind !== 'return'
  ) {
    return null;
  }

  const [single] = first.patterns;
  const startVar = single.start.variable;
  const startLabel = single.start.label;

  if (
    single.segments.length !== 0 ||
    single.pathVar !== undefined ||
    startVar === undefined ||
    !plainNode(single.start) ||
    (startLabel !== undefined && startLabel.kind !== 'label')
  ) {
    return null;
  }

  const shape = chainShapeOf({ ...opt, optional: false }, 2);

  if (
    shape === null ||
    shape.pattern.start.variable !== startVar ||
    shape.pattern.start.label !== undefined
  ) {
    return null;
  }

  const chainVars = new Set(
    shape.pattern.segments
      .map((seg) => seg.node.variable)
      .filter((v): v is string => v !== undefined),
  );

  if (chainVars.has(startVar)) {
    return null;
  }

  return { startVar, label: startLabel?.name, levels: shape.levels, chainVars, ret, cret };
};

export const detectOptionalChainGroupedCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const chain = optionalChainOf(clauses, compiled);

  if (chain === null) {
    return null;
  }

  const { startVar, label, levels, chainVars, ret, cret } = chain;
  const { projection } = ret;

  if (
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== 2
  ) {
    return null;
  }

  const counts = projection.items.map((item) => optionalCountOf(item.expr, chainVars));
  const countAt = counts.findIndex((c) => c !== null);
  const keyAt = 1 - countAt;

  if (countAt === -1 || counts[keyAt] !== null) {
    return null;
  }

  const keyReads = freePredicateVars(projection.items[keyAt].expr);

  if (cret.projection.items[keyAt].isAgg || keyReads.size !== 1 || !keyReads.has(startVar)) {
    return null;
  }

  const star = counts[countAt] === 'star';
  const keyFn = compileExpr(projection.items[keyAt].expr);
  const names = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    const { f, order } = walksFromStart(graph, levels, undefined);
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const groupId = objectKeyInterner();
    const groups = new Map<unknown, { key: unknown; n: number }>();

    for (let v = 0; v < order.length; v += 1) {
      const a = order[v];

      if (label !== undefined && !a.labelSet.has(label)) {
        continue;
      }

      binding.set(startVar, a);

      const key = keyFn(env);
      const id = groupId(key);
      const add = star ? Math.max(f[v], 1) : f[v];
      const group = groups.get(id);

      if (group === undefined) {
        groups.set(id, { key, n: add });
      } else {
        group.n += add;
      }
    }

    // Columns in PROJECTION order: column order is observable (`column-order-is-observable`).
    return [...groups.values()].map(({ key, n }): Row => {
      const row: Row = {};

      for (const [i, name] of names.entries()) {
        row[name] = i === keyAt ? key : n;
      }

      return row;
    });
  };
};

/**
 * Per vertex, the number of walks of an edge chain LEAVING it (item 2981): the backward recurrence of
 * `walksFromStart`, over edge segments. A filtered segment reads each edge object and binds its relationship
 * variable for the filter; an unfiltered one steps over the cached `csrFor` table. Each position's label is applied
 * where its count is made, so a far end that fails its label contributes zero through `prev`.
 */
const walksLeavingEdgeChain = (
  graph: Graph,
  startLabel: string | undefined,
  segments: readonly EdgeSegment[],
  env: FoldEnv,
): { f: Float64Array; order: readonly Vertex[] } => {
  const { order, idx } = csrFor(graph, false, [segments[0].type]);
  const n = order.length;
  const labelAt = (i: number): string | undefined => (i === 0 ? startLabel : segments[i - 1].label);
  const lastLabel = labelAt(segments.length);
  let prev = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    prev[v] = lastLabel === undefined || order[v].labelSet.has(lastLabel) ? 1 : 0;
  }

  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const { type, forward, relVar, filter } = segments[i];
    const here = labelAt(i);
    const f = new Float64Array(n);
    const table = filter === undefined ? csrFor(graph, !forward, [type]) : undefined;

    for (let v = 0; v < n; v += 1) {
      if (here !== undefined && !order[v].labelSet.has(here)) {
        continue;
      }

      let acc = 0;

      if (table !== undefined) {
        for (let k = table.off[v], end = table.off[v + 1]; k < end; k += 1) {
          acc += prev[table.nbr[k]];
        }
      } else {
        for (const edge of (forward ? order[v].adjFrom : order[v].adjTo)?.get(type) ?? []) {
          const w = prev[idx.get(forward ? edge.to : edge.from) ?? 0];

          if (w === 0) {
            continue;
          }

          env.binding.set(relVar!, edge);

          if (asTruth(filter!(env)) === true) {
            acc += w;
          }
        }
      }

      f[v] = acc;
    }

    prev = f;
  }

  return { f: prev, order };
};

/**
 * Item 2981: item 2973's edge chain GROUPED by a key reading only the START node, with `count(*)` —
 * `MATCH (a)-[r1:E]->(b)-[:E]->(z) WHERE r1.w > 2 RETURN a.k, count(*)`. Each start's walk count
 * (`walksLeavingEdgeChain`) lands in its key's group; a start with no walk opens no group, as on the general path.
 * Group order is first-seen in vertex order, unspecified since 2026-11-22. Only `count(*)`: an aggregate over an
 * edge or the far node would need its values carried back along the recurrence.
 */
export const detectChainStartGroupedEdgeCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const { projection } = ret;
  const shape = edgeChainOf(m);
  const startVar = m.kind === 'match' ? m.patterns[0]?.start.variable : undefined;

  if (
    shape === null ||
    // Item 3391: a start conjunct is a filter this BACKWARD walk (`walksLeavingEdgeChain`) does not apply: decline.
    shape.startFilter !== undefined ||
    startVar === undefined ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== 2
  ) {
    return null;
  }

  const countAt = projection.items.findIndex(
    (item) =>
      item.expr.kind === 'func' &&
      item.expr.name === 'count' &&
      item.expr.star &&
      !item.expr.distinct,
  );
  const keyAt = 1 - countAt;

  if (countAt === -1) {
    return null;
  }

  const reads = freePredicateVars(projection.items[keyAt].expr);

  if (cret.projection.items[keyAt].isAgg || reads.size !== 1 || !reads.has(startVar)) {
    return null;
  }

  const keyFn = compileExpr(projection.items[keyAt].expr);
  const names = cret.projection.items.map((it) => it.name);
  const { startLabel, segments } = shape;

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const { f, order } = walksLeavingEdgeChain(graph, startLabel, segments, env);
    const groupId = objectKeyInterner();
    const groups = new Map<unknown, { key: unknown; n: number }>();

    for (let v = 0; v < order.length; v += 1) {
      if (f[v] === 0) {
        continue;
      }

      binding.set(startVar, order[v]);

      const key = keyFn(env);
      const id = groupId(key);
      const group = groups.get(id);

      if (group === undefined) {
        groups.set(id, { key, n: f[v] });
      } else {
        group.n += f[v];
      }
    }

    // Columns in PROJECTION order: column order is observable.
    return [...groups.values()].map(({ key, n }): Row => {
      const row: Row = {};

      for (const [i, name] of names.entries()) {
        row[name] = i === keyAt ? key : n;
      }

      return row;
    });
  };
};

/** Is this projection item the bare variable `name`, unaliased or aliased to itself? */
const bareVarItem = (item: { expr: Expr; alias?: string }, name: string): boolean =>
  item.expr.kind === 'var' && item.expr.name === name && (item.alias ?? name) === name;

/** `DISTINCT <start>, <far>` and nothing else: no `*`, no sort, no page. */
const isDistinctPair = (wp: Projection, startVar: string, farVar: string): boolean =>
  wp.distinct &&
  !wp.star &&
  wp.items.length === 2 &&
  (wp.orderBy?.length ?? 0) === 0 &&
  wp.skip === undefined &&
  wp.limit === undefined &&
  wp.items.some((item) => bareVarItem(item, startVar)) &&
  wp.items.some((item) => bareVarItem(item, farVar));

/** One plain `count(*)` and nothing else. */
export const isLoneStarCount = (rp: Projection): boolean => {
  const [only] = rp.items;

  return (
    !rp.distinct &&
    !rp.star &&
    rp.items.length === 1 &&
    rp.groupBy === undefined &&
    (rp.orderBy?.length ?? 0) === 0 &&
    rp.skip === undefined &&
    rp.limit === undefined &&
    only.expr.kind === 'func' &&
    only.expr.name === 'count' &&
    only.expr.star &&
    !only.expr.distinct
  );
};

/**
 * Item 2982: `MATCH <plain chain> WITH DISTINCT <start>, <far> RETURN count(*)` — the number of DISTINCT (start, far)
 * pairs joined by at least one walk. Per start, a level-by-level frontier deduped by an epoch stamp gives exactly the
 * far vertices some walk reaches (reachability needs no multiplicity), so the count is the sum of the final
 * frontiers' sizes: O(Σ frontier · degree) and no row, where the general path built one binding per WALK and deduped
 * them (1.2 s for 800,000 walks). Declined: a `WHERE` anywhere, any other `WITH` item, an alias, `ORDER BY` / paging,
 * and any `RETURN` but one `count(*)`.
 */
export const detectChainDistinctPairCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const [m, w, ret] = clauses;
  const [, , cret] = compiled;

  if (
    clauses.length !== 3 ||
    m === undefined ||
    w?.kind !== 'with' ||
    w.where !== undefined ||
    ret?.kind !== 'return' ||
    cret?.kind !== 'return'
  ) {
    return null;
  }

  // Item 3434: ONE hop too (`WITH DISTINCT a, b` over a single hop read 594 ms on the general path); depth is this
  // caller's policy, per `chainShapeOf`'s header, so no other detector sees one-hop shapes.
  const shape = chainShapeOf(m, 1);

  if (shape === null) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (
    startVar === undefined ||
    farVar === undefined ||
    startVar === farVar ||
    !isDistinctPair(w.projection, startVar, farVar) ||
    !isLoneStarCount(ret.projection)
  ) {
    return null;
  }

  const [{ name: outName }] = cret.projection.items;

  return (graph: Graph) => {
    const tables = levels.map((level) => csrFor(graph, !level.forward, [level.type]));
    const [{ order }] = tables;
    const n = order.length;
    // Item 3054: each level's label resolved ONCE per vertex into a mask (item 3023), not a `Set.has` per neighbour;
    // the per-start loops index arrays hoisted here, with no `.entries()` iterator or swap array per level (item 3040).
    const masks = levels.map((level) => labelMask(order, level.label));
    const startMask = labelMask(order, startLabel);
    const stamp = new Int32Array(n);
    let epoch = 0;
    let frontier: number[] = [];
    let next: number[] = [];
    let total = 0;

    for (let s = 0; s < n; s += 1) {
      if (startMask?.[s] === 0) {
        continue;
      }

      frontier.length = 0;
      frontier.push(s);

      for (let i = 0; i < tables.length; i += 1) {
        const { off, nbr } = tables[i];
        const mask = masks[i];

        epoch += 1;
        next.length = 0;

        for (const v of frontier) {
          for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
            const x = nbr[k];

            if (stamp[x] !== epoch && (mask === undefined || mask[x] === 1)) {
              stamp[x] = epoch;
              next.push(x);
            }
          }
        }

        const swap = frontier;

        frontier = next;
        next = swap;

        if (frontier.length === 0) {
          break;
        }
      }

      total += frontier.length;
    }

    return [{ [outName]: total }];
  };
};

/** A hop's direction seen from its other end. */
const flip = (direction: 'out' | 'in' | 'both'): 'out' | 'in' | 'both' => {
  if (direction === 'both') {
    return 'both';
  }

  return direction === 'out' ? 'in' : 'out';
};

/**
 * Item 2983: a plain one-pattern `MATCH` chain written BACKWARDS — `(a)-[:S]->(b)-[:T]->(z)` becomes
 * `(z)<-[:T]-(b)<-[:S]-(a)` — or `null`. Reversing a walk is a bijection between the two patterns' walks, each binding
 * the same variables to the same elements, so every row-multiset question has the same answer. Only plain hops
 * (no quantifier, no multi-hop unit, no path variable, the default `walk` selector); `chainShapeOf` checks the rest.
 */
export const reversedChainMatch = (m: Clause): Clause | null => {
  if (m.kind !== 'match' || m.optional || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;
  const { segments } = pattern;

  if (
    segments.length === 0 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    segments.some(
      (seg) =>
        seg.rel.quantifier !== undefined ||
        (seg.unitRest?.length ?? 0) > 0 ||
        seg.hopFrom !== undefined ||
        seg.hopTo !== undefined,
    )
  ) {
    return null;
  }

  const reversed = segments.map((_, j) => {
    const i = segments.length - 1 - j;

    return {
      rel: { ...segments[i].rel, direction: flip(segments[i].rel.direction) },
      node: i === 0 ? pattern.start : segments[i - 1].node,
    };
  });

  return {
    ...m,
    patterns: [{ ...pattern, start: segments[segments.length - 1].node, segments: reversed }],
  };
};

/**
 * Item 2983: a FAR-keyed group whose aggregates read the START (`RETURN z.k, min(a.n)`, `count(DISTINCT a)`) is the
 * START-keyed fold (`detectChainStartGroupedFold`, items 2928-2934) of the REVERSED chain. No far-keyed rung read the
 * start: `min(a.n)` grouped by `z.k` took 538 ms and `count(DISTINCT a)` 718 on the path matcher.
 */
export const detectReversedStartGroupedFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  // Item 3053: ONE hop under item 3019's gate (both one-hop grouped rungs decline), as the unreversed fold has it.
  minHops = 2,
): RowsFn | null => {
  const reversed = clauses.length === 2 ? reversedChainMatch(clauses[0]) : null;

  return reversed === null
    ? null
    : detectChainStartGroupedFold([reversed, clauses[1]], compiled, minHops);
};

export { chainShapeOf, walksFromStart };
export type { ChainShape };

/**
 * Item 2991: `MATCH <plain chain> WHERE <predicate reading only the START and FAR nodes> RETURN count(*)` — e.g.
 * `WHERE z.n > a.n`. Every walk between one (start, far) pair binds the same two nodes, so the count is
 * Σ over DISTINCT pairs of walks(start, far) · [predicate(start, far) is TRUE]. Per start, a level expansion over the
 * cached tables (a dense accumulator plus a touched list, reset per level) gives each reached far vertex with its
 * walk multiplicity, and the predicate is the ENGINE'S OWN compiled `WHERE`, evaluated once per distinct pair — so
 * its null, type and comparison semantics are the general path's by construction. The general path built a binding
 * per WALK and evaluated the predicate on each (468 ms for 800,000 walks).
 */
export const detectChainPairPredicateCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): AlwaysRowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const where = m.kind === 'match' ? m.where : undefined;
  const shape = where === undefined ? null : chainShapeOf(withoutWhere(m), 2);

  if (shape === null || where === undefined || !isLoneStarCount(ret.projection)) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;
  const reads = freePredicateVars(where);

  if (
    startVar === undefined ||
    farVar === undefined ||
    startVar === farVar ||
    reads.size !== 2 ||
    !reads.has(startVar) ||
    !reads.has(farVar)
  ) {
    return null;
  }

  const test = compileExpr(where);
  const [{ name: outName }] = cret.projection.items;
  // Item 3027: an ORDERING of a start value against a far value, over two hops, per middle vertex.
  const ordered =
    levels.length === 2
      ? compileOrderedPairCount(where, startVar, farVar, levels, startLabel)
      : null;

  return (graph: Graph, params: Params) => {
    const count = ordered?.(graph, params) ?? null;

    if (count !== null) {
      return [{ [outName]: count }];
    }

    const tables = levels.map((level) => csrFor(graph, !level.forward, [level.type]));
    const [{ order }] = tables;
    const n = order.length;
    // Item 3055 (item 3054's fix): labels resolved ONCE per vertex into masks, no `.entries()` iterator or swap
    // arrays per start.
    const masks = levels.map((level) => labelMask(order, level.label));
    const startMask = labelMask(order, startLabel);
    let acc = new Float64Array(n);
    let nextAcc = new Float64Array(n);
    let touched: number[] = [];
    let nextTouched: number[] = [];
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    let total = 0;

    for (let s = 0; s < n; s += 1) {
      if (startMask?.[s] === 0) {
        continue;
      }

      touched.length = 0;
      touched.push(s);
      acc[s] = 1;

      for (let i = 0; i < tables.length; i += 1) {
        const { off, nbr } = tables[i];
        const mask = masks[i];

        nextTouched.length = 0;

        for (const v of touched) {
          const w = acc[v];

          acc[v] = 0;

          for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
            const x = nbr[k];

            if (mask !== undefined && mask[x] !== 1) {
              continue;
            }

            if (nextAcc[x] === 0) {
              nextTouched.push(x);
            }

            nextAcc[x] += w;
          }
        }

        const swapAcc = acc;
        const swapTouched = touched;

        acc = nextAcc;
        nextAcc = swapAcc;
        touched = nextTouched;
        nextTouched = swapTouched;
      }

      binding.set(startVar, order[s]);

      for (const v of touched) {
        const w = acc[v];

        acc[v] = 0;
        binding.set(farVar, order[v]);

        if (asTruth(test(env)) === true) {
          total += w;
        }
      }
    }

    return [{ [outName]: total }];
  };
};

/**
 * Item 3018: `MATCH <plain chain of two or more hops> WHERE <predicate reading only the LAST HOP's two endpoints>
 * RETURN count(*)` — e.g. `WHERE b.k <> z.k` over `(a)->(b)->(z)`. Every walk's last edge `x -> z` binds both
 * variables the predicate reads, so the count is Σ over last-hop edges of (walks reaching `x`) · [predicate(x, z) is
 * TRUE]: the weights from one forward `levelWalk` over the earlier hops, the predicate the ENGINE'S OWN compiled
 * `WHERE`, evaluated once per weighted EDGE rather than per walk — on exactly the (x, z) pairs some walk binds, so a
 * raise is the general path's. The general path built a row per walk (495 ms at 800,000 two-hop walks).
 */
export const detectLastHopPairCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): AlwaysRowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const where = m.kind === 'match' ? m.where : undefined;
  const shape = where === undefined ? null : chainShapeOf(withoutWhere(m), 2);

  if (shape === null || where === undefined || !isLoneStarCount(ret.projection)) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const { segments } = pattern;
  const xVar = segments[segments.length - 2].node.variable;
  const zVar = segments[segments.length - 1].node.variable;
  const others = new Set([
    pattern.start.variable,
    ...segments.slice(0, -2).map((seg) => seg.node.variable),
  ]);
  const reads = freePredicateVars(where);

  if (
    xVar === undefined ||
    zVar === undefined ||
    xVar === zVar ||
    others.has(xVar) ||
    others.has(zVar) ||
    reads.size !== 2 ||
    !reads.has(xVar) ||
    !reads.has(zVar)
  ) {
    return null;
  }

  const test = compileExpr(where);
  const [{ name: outName }] = cret.projection.items;
  const last = levels[levels.length - 1];

  return (graph: Graph, params: Params) => {
    const { u, order } = levelWalk(graph, levels.slice(0, -1), startLabel);
    const { off, nbr } = csrFor(graph, !last.forward, [last.type]);
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    let total = 0;

    for (let x = 0; x < order.length; x += 1) {
      const w = u[x];

      if (w === 0) {
        continue;
      }

      binding.set(xVar, order[x]);

      for (let k = off[x], end = off[x + 1]; k < end; k += 1) {
        const z = nbr[k];

        if (last.label !== undefined && !order[z].labelSet.has(last.label)) {
          continue;
        }

        binding.set(zVar, order[z]);

        if (asTruth(test(env)) === true) {
          total += w;
        }
      }
    }

    return [{ [outName]: total }];
  };
};

/**
 * Item 3013: `MATCH (a)-[]->(b)-[]->(z) WHERE <start key> = <far key> RETURN count(*)` — an EQUALITY of a start-only
 * and a far-only expression, over EXACTLY two hops — without enumerating (start, far) pairs. Every walk passes ONE
 * middle vertex `b`, so the count is Σ over `b` of Σ over its starts `s` and ends `z` of [key(s) = key(z)]: tally
 * `b`'s starts by key, then add the tally entry of each end's key. O(E) with a per-middle map of a few entries, where
 * item 2991's per-pair rung (87 ms) spends ~55 ms enumerating the pairs alone (a constant-predicate floor arm).
 *
 * WHEN INTERNING IS GQL `=`: for a STRING, a BOOLEAN or a non-NaN NUMBER, `x = y` is TRUE exactly when both are the
 * same JS primitive (`===`; the numeric model is one f64, so `1` and `1.0` are one value; a cross-type pair is FALSE,
 * not an error — `cross-type-comparison-no-error`). A NULL or absent key is never TRUE and drops. ANY OTHER key value
 * (NaN, a list, a map, a temporal, an element) DECLINES AT RUN TIME, to the per-pair rung, which evaluates the
 * engine's own compiled `=`. Each key is evaluated only for a vertex some counted walk binds (a start with a middle
 * that has an end, and vice versa), the vertices the general path evaluates it on.
 */
/**
 * Item 2997: `MATCH <plain chain> RETURN <one aggregate reading only a MIDDLE node>` — `count(DISTINCT b)`, `sum(b.n)`,
 * `min(b.k)`. Every walk binds the middle variable at its position `at`, so the multiset of its values is each vertex
 * there weighted by the walks THROUGH it: prefix(v), the walks of the first `at` hops ending at `v` (`levelWalk`),
 * times suffix(v), the walks of the rest leaving `v` (`walksFromStart`, with `v`'s own position label). That weighted
 * level is exactly what `foldLevel` folds — the far folds' null, DISTINCT and weighted-bail rules, unchanged. The
 * general path built a row per walk (`count(DISTINCT b)` over two hops 245 ms). No `WHERE`; one aggregate only.
 */
export const detectChainMiddleFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  // Item 3407: a WHERE reading only the START gates the prefix walk's starts (`startKeep`), when it cannot raise: the
  // general path evaluates it only for a start with a complete walk, which a per-start keep does not know.
  const shape = m.kind === 'match' ? chainShapeOf(withoutWhere(m), 2) : null;
  const startVar = shape?.pattern.start.variable;
  const startGate = startOnlyGate(m.kind === 'match' ? m.where : undefined, startVar);

  if (startGate === null) {
    return null;
  }

  const [item] = ret.projection.items;
  const agg = item?.expr;

  if (
    shape === null ||
    ret.projection.items.length !== 1 ||
    !cret.projection.aggregating ||
    (ret.projection.orderBy?.length ?? 0) > 0 ||
    ret.projection.groupBy !== undefined ||
    agg?.kind !== 'func' ||
    agg.star ||
    agg.args.length !== 1
  ) {
    return null;
  }

  const { name } = agg;
  const distinct = Boolean(agg.distinct);

  if (
    (name !== 'min' && name !== 'max' && name !== 'count' && name !== 'sum' && name !== 'avg') ||
    (distinct && name !== 'count' && name !== 'sum' && name !== 'avg')
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const reads = freePredicateVars(agg);
  const [only] = reads;
  // Position 1..k-1: a node strictly between the ends (the ends have their own rungs).
  const at =
    pattern.segments.findIndex(
      (seg, i) => i < pattern.segments.length - 1 && seg.node.variable === only,
    ) + 1;
  const named = [
    pattern.start.variable,
    ...pattern.segments.map((seg) => seg.node.variable),
  ].filter((v) => v === only);

  if (reads.size !== 1 || only === undefined || at < 1 || named.length !== 1) {
    return null;
  }

  const argFn = compileExpr(agg.args[0]);
  const mode = distinct && agg.args[0].kind === 'var' ? 'identity' : distinct;
  const outName = cret.projection.items[0].name;

  const cstart =
    twoClause.cfirst.kind === 'match' ? twoClause.cfirst.patterns[0]?.start : undefined;
  const startLabelExpr = shape.pattern.start.label;

  return (graph: Graph, params: Params) => {
    // Item 3414: item 3407's start gate, when an INDEX can seek it, is the general path's (a selective indexed gate read
    // 0.23 ms there against this fold's flat level walk, 14.2), as item 3413 declines for the DISTINCT pass.
    if (
      startGate !== undefined &&
      hopSeek(graph, cstart, startLabelExpr, { binding: new Map(), params, graph }) !== undefined
    ) {
      return null;
    }

    const { u: prefix, order } = levelWalk(
      graph,
      levels.slice(0, at),
      startLabel,
      startKeepOf(startGate, startVar, params, graph),
    );
    // No label at the suffix's own start: the PREFIX walk already masks position `at` by its label, so a vertex
    // failing it has prefix 0 (passing it here too was a surviving mutant, i.e. redundant).
    const suffix = walksFromStart(graph, levels.slice(at), undefined).f;
    const u = new Float64Array(order.length);

    for (let v = 0; v < order.length; v += 1) {
      u[v] = prefix[v] * suffix[v];
    }

    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const value = foldLevel({ u, order, name, distinct: mode, argFn, env, binding, farVar: only });

    return value === WEIGHTED_BAIL ? null : [{ [outName]: value }];
  };
};

/** Per start: each far vertex reached by the chain with its walk multiplicity (item 2991's level expansion). */
const pairWalks = (
  graph: Graph,
  levels: readonly Level[],
  startLabel: string | undefined,
  visit: (s: number, far: number, walks: number, order: readonly Vertex[]) => void,
): void => {
  const tables = levels.map((level) => csrFor(graph, !level.forward, [level.type]));
  const [{ order }] = tables;
  const n = order.length;
  // Item 3055 (item 3054's fix): labels resolved ONCE per vertex into masks, no `.entries()` iterator or swap
  // arrays per start.
  const masks = levels.map((level) => labelMask(order, level.label));
  const startMask = labelMask(order, startLabel);
  let acc = new Float64Array(n);
  let nextAcc = new Float64Array(n);
  let touched: number[] = [];
  let nextTouched: number[] = [];

  for (let s = 0; s < n; s += 1) {
    if (startMask?.[s] === 0) {
      continue;
    }

    touched.length = 0;
    touched.push(s);
    acc[s] = 1;

    for (let i = 0; i < tables.length; i += 1) {
      const { off, nbr } = tables[i];
      const mask = masks[i];

      nextTouched.length = 0;

      for (const v of touched) {
        const w = acc[v];

        acc[v] = 0;

        for (let k = off[v], end = off[v + 1]; k < end; k += 1) {
          const x = nbr[k];

          if (mask !== undefined && mask[x] !== 1) {
            continue;
          }

          if (nextAcc[x] === 0) {
            nextTouched.push(x);
          }

          nextAcc[x] += w;
        }
      }

      const swapAcc = acc;
      const swapTouched = touched;

      acc = nextAcc;
      nextAcc = swapAcc;
      touched = nextTouched;
      nextTouched = swapTouched;
    }

    for (const v of touched) {
      visit(s, v, acc[v], order);
      acc[v] = 0;
    }
  }
};

/**
 * Item 2998: `MATCH <plain chain> [WHERE <start/far only>] RETURN <one aggregate whose argument reads BOTH ends>` —
 * `sum(a.n % 7 + z.n % 5)`, `max(z.n - a.n)`, `count(DISTINCT a.k + z.k)`. Every walk between one (start, far) pair
 * binds the same two nodes, so the argument has one value per DISTINCT pair, counted once per walk. The pairs (item
 * 2991's per-start expansion) become a weighted level for `foldLevel` ITSELF — each element a pair index, the argument
 * wrapped to bind both ends first — so the null, DISTINCT, exactness and weighted-bail rules are the far folds', not
 * a copy. The general path built a row per walk (304 ms for 800,000 walks).
 */
export const detectChainPairAggregate = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const shape = m.kind === 'match' ? chainShapeOf(withoutWhere(m), 2) : null;
  const where = m.kind === 'match' ? m.where : undefined;
  const [item] = ret.projection.items;
  const agg = item?.expr;

  if (
    shape === null ||
    ret.projection.items.length !== 1 ||
    !cret.projection.aggregating ||
    (ret.projection.orderBy?.length ?? 0) > 0 ||
    ret.projection.groupBy !== undefined ||
    agg?.kind !== 'func' ||
    agg.star ||
    agg.args.length !== 1
  ) {
    return null;
  }

  const { name } = agg;
  const distinct = Boolean(agg.distinct);

  if (
    (name !== 'min' && name !== 'max' && name !== 'count' && name !== 'sum' && name !== 'avg') ||
    (distinct && name !== 'count' && name !== 'sum' && name !== 'avg')
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;
  const reads = freePredicateVars(agg);
  const whereReads = where === undefined ? new Set<string>() : freePredicateVars(where);

  if (
    startVar === undefined ||
    farVar === undefined ||
    startVar === farVar ||
    reads.size !== 2 ||
    !reads.has(startVar) ||
    !reads.has(farVar) ||
    [...whereReads].some((v) => v !== startVar && v !== farVar)
  ) {
    return null;
  }

  const inner = compileExpr(agg.args[0]);
  const test = where === undefined ? undefined : compileExpr(where);
  const outName = cret.projection.items[0].name;

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const starts: Vertex[] = [];
    const fars: Vertex[] = [];
    const weights: number[] = [];

    pairWalks(graph, levels, startLabel, (s, v, walks, order) => {
      binding.set(startVar, order[s]);
      binding.set(farVar, order[v]);

      if (test === undefined || asTruth(test(env)) === true) {
        starts.push(order[s]);
        fars.push(order[v]);
        weights.push(walks);
      }
    });

    const PAIR = '\u0000pair';
    const argFn = (e: FoldEnv): unknown => {
      const i = binding.get(PAIR) as number;

      binding.set(startVar, starts[i]);
      binding.set(farVar, fars[i]);

      return inner(e);
    };
    const value = foldLevel({
      u: Float64Array.from(weights),
      order: weights.map((_, i) => i) as unknown as Vertex[],
      name,
      distinct,
      argFn,
      env,
      binding,
      farVar: PAIR,
    });

    return value === WEIGHTED_BAIL ? null : [{ [outName]: value }];
  };
};

/**
 * Item 3001: a START-keyed group (`RETURN a.k, count(*)`, or aggregates over the start) is the FAR-keyed grouped fold
 * of the REVERSED chain (item 2983's bijection), and that fold takes middle-node `WHERE` gates (item 2999) and a
 * start / far split. So `MATCH (a)-->(b)-->(z) WHERE b.k = 3 RETURN a.k, count(*)`, which the start-keyed fold
 * declines (it has no middle gates), rides it. 47 ms on the general path.
 */
export const detectReversedFarGroupedFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const reversed = clauses.length === 2 ? reversedChainMatch(clauses[0]) : null;

  return reversed === null
    ? null
    : detectChainGroupedFoldLevels([reversed, clauses[1]], compiled, 2);
};

/**
 * Item 3003: `MATCH <plain chain> WITH DISTINCT <expr on the start>, <expr on the far node> RETURN count(*)` — the
 * number of distinct (start key, far key) VALUE pairs over the walks (item 2982 counts element pairs). Every reached
 * (start, far) pair comes from `pairWalks`; each key is computed ONCE per vertex and interned to a small integer by
 * `valueKey` (the general path's DISTINCT equivalence), so a pair is one number in a `Set` — no per-walk binding, row
 * or string. The general path deduped a row per walk (936 ms for 800,000 walks). Declined: a `WHERE` on either clause,
 * a sort or page on the `WITH`, and an item reading both ends, neither end, or a middle node.
 */
export const detectChainDistinctKeyPairCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const [m, w, ret] = clauses;
  const [, , cret] = compiled;

  if (
    clauses.length !== 3 ||
    m?.kind !== 'match' ||
    m.where !== undefined ||
    w?.kind !== 'with' ||
    w.where !== undefined ||
    ret?.kind !== 'return' ||
    cret?.kind !== 'return' ||
    !isLoneStarCount(ret.projection)
  ) {
    return null;
  }

  const wp = w.projection;
  const shape = chainShapeOf(m, 2);

  if (
    shape === null ||
    !wp.distinct ||
    wp.star ||
    wp.items.length !== 2 ||
    (wp.orderBy?.length ?? 0) > 0 ||
    wp.skip !== undefined ||
    wp.limit !== undefined
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (startVar === undefined || farVar === undefined || startVar === farVar) {
    return null;
  }

  const sides = wp.items.map((item) => {
    const reads = freePredicateVars(item.expr);

    if (reads.size !== 1) {
      return undefined;
    }

    const [only] = reads;

    return only === startVar || only === farVar ? only : undefined;
  });

  if (!sides.includes(startVar) || !sides.includes(farVar)) {
    return null;
  }

  const startFn = compileExpr(wp.items[sides.indexOf(startVar)].expr);
  const farFn = compileExpr(wp.items[sides.indexOf(farVar)].expr);
  const [{ name: outName }] = cret.projection.items;

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const values: unknown[] = [];
    // Item 3166: item 3165's interning and direct key reads, shared with item 3007's rung.
    const keyIds = endKeyIds(
      {
        start: { expr: wp.items[sides.indexOf(startVar)].expr, variable: startVar, fn: startFn },
        far: { expr: wp.items[sides.indexOf(farVar)].expr, variable: farVar, fn: farFn },
      },
      env,
      valueInterner(values),
      values,
    );

    // Item 3025: EXACTLY two hops, per middle (item 3022's outer product): a key pair is reached exactly when its cell
    // is non-zero, so the distinct count is the number of cells — no (start, far) pair enumeration (2869 ms at 200k).
    if (levels.length === 2) {
      return [{ [outName]: twoHopKeyPairCounts(graph, levels, startLabel, keyIds).length }];
    }

    const startIds = new Map<number, number>();
    const farIds = new Map<number, number>();
    const pairs = new Set<number>();
    // Interned ids stay well under 2^26 on any graph that fits in memory, so `a * 2^26 + z` is an exact pair id.
    const SHIFT = 2 ** 26;

    pairWalks(graph, levels, startLabel, (s, v, _walks, order) => {
      let a = startIds.get(s);

      if (a === undefined) {
        a = keyIds.startKey(order[s]);
        startIds.set(s, a);
      }

      let z = farIds.get(v);

      if (z === undefined) {
        z = keyIds.farKey(order[v]);
        farIds.set(v, z);
      }

      pairs.add(a * SHIFT + z);
    });

    return [{ [outName]: pairs.size }];
  };
};

/**
 * Item 3007: `MATCH <plain chain> RETURN <key on the start>, <key on the far node>, count(*)` (any item order) — a
 * count GROUPED BY BOTH ENDS. Every walk between one (start, far) pair lands in that pair's two keys, so a group's
 * count is the sum of its pairs' walk multiplicities (`pairWalks`); each key is computed ONCE per vertex and interned
 * by `valueKey` (the general path's grouping equivalence), the group's key values its first-seen members. One hop and
 * up. The general path built a row per walk (two hops 728 ms, one hop 155). Group order is unspecified.
 */
export const detectChainTwoKeyGroupCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const { projection } = ret;
  const shape = m.kind === 'match' && m.where === undefined ? chainShapeOf(m, 1) : null;

  if (
    shape === null ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== 3
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (startVar === undefined || farVar === undefined || startVar === farVar) {
    return null;
  }

  const roles = projection.items.map((item, i) => {
    const { expr } = item;

    if (expr.kind === 'func' && expr.name === 'count' && expr.star && !expr.distinct) {
      return 'count';
    }

    const reads = freePredicateVars(expr);

    if (cret.projection.items[i].isAgg || reads.size !== 1) {
      return undefined;
    }

    const [only] = reads;

    if (only === startVar) {
      return 'start';
    }

    return only === farVar ? 'far' : undefined;
  });

  if (!roles.includes('count') || !roles.includes('start') || !roles.includes('far')) {
    return null;
  }

  const startFn = compileExpr(projection.items[roles.indexOf('start')].expr);
  const farFn = compileExpr(projection.items[roles.indexOf('far')].expr);
  const names = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env: FoldEnv = { binding, params, graph };
    const values: unknown[] = [];
    // Item 3165: primitives intern without a key string (`valueInterner`).
    const internOf = valueInterner(values);
    const startIds = new Map<number, number>();
    const farIds = new Map<number, number>();
    const groups = new Map<number, number>();
    const SHIFT = 2 ** 26;
    const emit = (id: number, n: number): Row => twoKeyRow(id, n, names, roles, values);
    // Item 3165: a plain `<end>.k` key is read straight off the vertex (`endKeyIds`).
    const keyIds = endKeyIds(
      {
        start: {
          expr: projection.items[roles.indexOf('start')].expr,
          variable: startVar,
          fn: startFn,
        },
        far: { expr: projection.items[roles.indexOf('far')].expr, variable: farVar, fn: farFn },
      },
      env,
      internOf,
      values,
    );

    // Item 3118: ONE hop off the CSR, by the same key ids.
    if (levels.length === 1) {
      return oneHopKeyPairCounts(graph, levels[0], startLabel, keyIds).map(([id, n]) =>
        emit(id, n),
      );
    }

    // Item 3022: EXACTLY two hops, per MIDDLE vertex — no (start, far) pair enumeration, which is O(pairs) and blew up
    // at scale (2955 ms at 200,000 nodes, fanout 8).
    if (levels.length === 2) {
      return twoHopKeyPairCounts(graph, levels, startLabel, keyIds).map(([id, n]) => emit(id, n));
    }

    pairWalks(graph, levels, startLabel, (s, v, walks, order) => {
      let a = startIds.get(s);

      if (a === undefined) {
        a = keyIds.startKey(order[s]);
        startIds.set(s, a);
      }

      let z = farIds.get(v);

      if (z === undefined) {
        z = keyIds.farKey(order[v]);
        farIds.set(v, z);
      }

      const id = a * SHIFT + z;

      groups.set(id, (groups.get(id) ?? 0) + walks);
    });

    return [...groups].map(([id, n]) => emit(id, n));
  };
};
