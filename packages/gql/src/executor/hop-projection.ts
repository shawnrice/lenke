import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause, CountValue, Expr, LabelExpr, Projection, RelPattern } from '../ast.js';
import { candidateCount, candidateVertexSource, expand, matchesLabel } from '../graph-queries.js';
import type { Adjacency } from '../graph-queries.js';
import { edgesOfTypes, relTypeNames } from './adjacency.js';
import { matchNodeLabelled } from './bindings.js';
import { twoClauseReturn } from './clause-shape.js';
import { distinctRows } from './clauses.js';
import type {
  AggFold,
  CClause,
  CNode,
  CompiledExpr,
  CPredicate,
  CProjection,
  CReturnItem,
  EvalEnv,
  Params,
  Row,
  CPath,
} from './core.js';
import {
  aggregateOverValues,
  compileExpr,
  compilePredicate,
  filterPredicate,
  percentileFraction,
  sortsOnOutputOnly,
} from './core.js';
import { csrAskedBefore, csrFor, csrHopRoute, csrIsBuilt } from './csr-cache.js';
import {
  flattenConjuncts,
  freePredicateVars,
  hasSubquery,
  truthCannotRaise,
} from './expr-analysis.js';
import { primedEndpointExtremum, withPrimedEndpointExtremum } from './hop-endpoint-extremum.js';
import { plainNode, plainRel } from './hop-sides.js';
import { EDGE_DRIVEN_MIN_COVERAGE, labelCoverage, vacuousLabel } from './labels.js';
import { farEndSeeksNarrower, reversePath, reverseRawPath } from './matching.js';
import { indexCandidates, seekedSeeds } from './matching.js';
import type { SortPlan } from './ordered-rows.js';
import {
  outputColumnSorts,
  pagedRows,
  sortRowsByColumns,
  sortedRows,
  unsortedPageRoute,
  withoutSortOrWindow,
} from './ordered-rows.js';
import { predicateCannotRaise, satisfies } from './predicates.js';
import { foldFor } from './projection.js';
import { projectRow } from './rows.js';
import { plainRowProjection, plainRowProjectionIgnoringDistinct } from './rows.js';
import { asTruth } from './scalars.js';
import {
  edgeSeek,
  hopSeek,
  liftedOwnPred,
  pageGroups,
  pageIsEmpty,
  rowLocal,
  sameGroupingExpr,
  valueSet,
} from './shortcuts.js';
import { propOf } from './values.js';
import { compareSort } from './values.js';
import { isNullish } from './values.js';

/** Rows for a whole `MATCH … RETURN` query, or `null` if the shape does not fit. */
/**
 * A fast-path row producer, or `null` to DECLINE at execution time and let the general clause
 * loop answer instead. The decline is graph-dependent — whether an index seek exists is not
 * knowable when the closure is built — which is why it lives here rather than in the detector.
 */
export type RowsFn = (graph: Graph, params: Params) => Row[] | null;

/**
 * A fast path that always answers. Kept separate from {@link RowsFn} so the DISTINCT detector
 * carries no decline branch: it has no end to seek and never hands the query back, and a
 * defensive `?? []` at its call site would be an untestable branch — a mutant replacing it is
 * equivalent code, which is how a test suite comes to look like it has teeth it does not.
 */
export type AlwaysRowsFn = (graph: Graph, params: Params) => Row[];

/**
 * `MATCH (a:L)-[:T]->(x) RETURN <expressions over x>` — walk the hop and build each row
 * directly, with no binding copy and no generator stack.
 *
 * ### Why this shape
 *
 * `traverse 1-hop project` is the largest absolute cost in the cross-engine bench for the
 * TypeScript engine: 807.9ms for 1,000,000 rows (806ns a row) against native's 75.7ms. The
 * split says the cost is the ROW PIPELINE, not the data:
 *
 *     RETURN x.name AS n          861ns a row
 *     RETURN 1 AS n               662ns a row   — no property read at all
 *     RETURN x.name, x.age        771ns a row   — two reads, no dearer than one
 *
 * So 77% of it is machinery that a constant projection pays in full. A CPU profile of the
 * same query puts 50.4% in generator/closure bodies, 14.4% in `generatorResume`, **7.2% in
 * the `Map` constructor** and 4.8% in `withBinding` — `withBinding` does `new Map(binding)`,
 * so a 1-hop allocates two binding maps per row before anything is projected.
 *
 * This path removes all of it: ONE binding `Map`, mutated per edge, and a direct `push`.
 * `projectRow` builds a fresh `Row` and never retains the binding, which is what makes
 * reusing one safe.
 *
 * Mirrors native's `try_fused_hop_project`, including its central restriction — there, every
 * projected item must satisfy `refs_only_slot(e, 1)`; here, every item may read only the far
 * variable. That is what lets the binding hold exactly one entry.
 *
 * ### Row ORDER is preserved, not merely permitted
 *
 * Unordered row order is unspecified in this engine (as in SQL without `ORDER BY`), so a
 * different order would not be a bug. It is matched anyway, because a gratuitous reordering
 * would churn every caller and test for nothing: the walk is `candidateVertices(startLabel)`
 * and then the per-vertex type bucket, which is exactly what the general path's
 * `candidateVertices` → `expand` does for a directed single-type hop.
 */
/**
 * Do the projected items read NOTHING but the pattern's two endpoints, and does any read the
 * start?
 *
 * `null` declines. A name that is neither endpoint cannot be served by a walk that binds only
 * those two, and `freePredicateVars` cannot tell a name it does not recognize from one it does —
 * so anything else is refused rather than guessed at. The REL variable is already refused by the
 * caller.
 */
const projectedEndsOnly = (
  items: readonly CReturnItem[] | readonly { expr: Expr }[],
  farVar: string,
  startVar: string | undefined,
  relVar: string | undefined,
): { readsStart: boolean; readsRel: boolean; readsFar: boolean } | null => {
  let readsStart = false;
  let readsRel = false;
  // REPORTED, NOT INFERRED FROM THE OTHER TWO (item 1525). `readsStart === true` does not imply
  // the far end is unread — `RETURN a.k, x.k` reads both — and a caller that wants "START ONLY"
  // needs the far end answered directly. The `farVar` arm below was previously the silent
  // fall-through that allowed a name without recording it.
  let readsFar = false;

  for (const item of items) {
    for (const name of freePredicateVars((item as { expr: Expr }).expr)) {
      if (name === startVar) {
        readsStart = true;
        continue;
      }

      // The REL variable is a third legal name (audit item 446). It is served by binding the
      // edge the walk is already holding — `expand`'s bucket loop has it — which costs one
      // `set` per edge. Reading it was previously a decline worth 646 against 192 ns/row.
      if (relVar !== undefined && name === relVar) {
        readsRel = true;
        continue;
      }

      if (name !== farVar) {
        return null;
      }

      readsFar = true;
    }
  }

  return { readsStart, readsRel, readsFar };
};

/**
 * Can this clause `WHERE` be carried into the fused walk, and does it need the start bound?
 *
 * `null` declines. It is carried only when it reads nothing but the pattern's two endpoints —
 * which are what the walk binds — AND reads the FAR one. A predicate on the START ALONE belongs
 * to item 154's seed pre-filter, which evaluates it once per start VERTEX and skips the
 * expansion entirely; carrying it here would evaluate it once per EDGE. Measured: intercepting
 * that shape cost 4.047 -> 5.228ms, so this is a measured boundary between two fast paths
 * rather than a conservative one.
 */

/**
 * Whether a carried `WHERE` is LOOP-INVARIANT — it reads no pattern variable, so its value is the
 * same for every row the walk would produce (item 1437).
 *
 * EXPORTED AND UNIT-TESTED BECAUSE THE DECISION IS ANSWER-EQUIVALENT. Admitting `WHERE true` to
 * hop projection instead of declining it to the general matcher is worth **4.18x** and changes no
 * answer anywhere, so every differential and query test passes either way — the repo's recorded
 * shape for that is to extract the arithmetic as a pure fn and test it directly rather than to
 * believe a green suite (`perf-gate-needs-its-own-test`). `loop-invariant-where.test.ts` is that
 * test; `carriedWhere` itself is not exported, and a route this cheap to get wrong should not rest
 * on a timing probe.
 *
 * Both halves are load-bearing:
 *
 *   * **no free variables** — `WHERE b.n > 5` is not invariant, and neither is `WHERE a.n > 5`.
 *   * **`rowLocal`** — a predicate can read no variable and still hold an uncorrelated subquery
 *     that FAULTS, which item 175's cheap-conjunct-first seed order exists to keep unreached.
 */
export const loopInvariantWhere = (where: Expr): boolean =>
  freePredicateVars(where).size === 0 && rowLocal(where);

/**
 * DO THE PROJECTION'S ITEMS READ THE START AND NOTHING ELSE? (item 1525.)
 *
 * This is what lets the start-driven walk project ONCE per start vertex and copy the row — every
 * row that vertex produces is then identical. It is `farDrivenHopWalk`'s template-and-copy with the
 * ends swapped.
 *
 * `readsFar` has to be false as well as `readsRel`, and that is the whole reason
 * `projectedEndsOnly` now reports it: `RETURN a.k, x.k` reads BOTH ends, and copying one template
 * for it would repeat the first far vertex's value across the whole group — a wrong answer, not a
 * slow one.
 *
 * Its own function because `detectHopProjection` sits on a complexity budget of 35 and the inline
 * conjunction put it at 36 — the same extraction this file already made for `hopOrderPlan` and
 * `projectionIsStreamable`.
 */
const itemsAreStartOnly = (p: {
  readsStart: boolean;
  readsRel: boolean;
  readsFar: boolean;
}): boolean => p.readsStart && !p.readsRel && !p.readsFar;

export const carriedWhere = (
  where: Expr | undefined,
  farVar: string,
  startVar: string | undefined,
  relVar: string | undefined,
): { needsStart: boolean; startOnly: boolean; needsRel: boolean } | null => {
  if (where === undefined) {
    return { needsStart: false, startOnly: false, needsRel: false };
  }

  const vars = [...freePredicateVars(where)];

  for (const name of vars) {
    if (name !== farVar && name !== startVar && name !== relVar) {
      return null;
    }
  }

  // A clause `WHERE` reading the REL variable is carried (audit item 447), which needs the edge
  // bound BEFORE the gate is evaluated — `relBoundFilteredHopWalk` is the only walk here that
  // does that. Refusing it cost `WHERE r.w < 100 RETURN b` 772 ns/row against the ~250 the
  // rel-bound walk reaches.
  const needsRel = relVar !== undefined && vars.includes(relVar);

  const readsStart = startVar !== undefined && vars.includes(startVar);

  // A predicate reading ONLY the start used to be refused here, so it declined to the general
  // path. That was not arbitrary: this walk did not SEED, so taking an anchored filter meant
  // scanning a whole label while the general path went straight to the index — item 177
  // measured the walk at 3966us against the general path's 49.6, and refusing it was the fix.
  //
  // The walk seeds now (`hopSeek`, below), which is the same answer items 176 and 206 reached
  // for the one- and two-hop COUNTS: a walking fast path should not decline an indexed filter,
  // it should seed from the index and keep walking. So a start-only predicate is accepted and
  // gets its own closure, which applies it PER START VERTEX instead of per row — the whole point
  // of carrying it, since the general path cannot reject a start before expanding it either.
  // A PREDICATE WITH NO FREE PATTERN VARIABLES AT ALL is loop-invariant, and declining it cost
  // **7.46x** (item 1437). `vars` is empty for `WHERE true`, `WHERE 1 = 1` and `WHERE $flag`, so
  // every test below it was false and the whole shape fell off hop projection to the general
  // matcher: `MATCH (a:P)-[:E]->(b:P) WHERE true RETURN b.n` measured **194.63 ms against the
  // identical unfiltered row's 26.08**, with `walkSegments`/`matchPattern`/`expand`/`evalLabelExpr`
  // the top frames. A REAL far predicate on the same row is only 2.41x, so the constant was 3.1x
  // worse than doing actual per-edge work — the exact shape of CLAUDE.md's rule that equivalent
  // spellings must cost the same, and the reason this is a bug rather than a missing optimization.
  //
  // It is classified START-ONLY because that walk's contract is the one an invariant predicate
  // wants: it gates a vertex BEFORE reading its adjacency, and it already carries the raise parity
  // this needs (the bucket check and `try`/`catch` below, items 139-145) — the general path
  // evaluates a clause `WHERE` once per COMPLETE match, so a start that yields no row must never
  // evaluate it. Reusing that closure keeps those five tests pointed at this case instead of
  // asking a new route to re-derive them. `needsStart` stays false: there is nothing to read.
  //
  // `rowLocal` is still required, for item 175's reason — a zero-variable predicate can still hold
  // a faulting uncorrelated subquery, and the seed gate's cheap-conjunct-first order is what keeps
  // `WHERE <false> AND <faulting subquery>` from reaching it.
  //
  // This leaves ONE evaluation PER START VERTEX where once per QUERY would do. That residual is
  // priced, not built: see `docs/reviews/CLOSED.md` item 1437.
  if (vars.length === 0) {
    return loopInvariantWhere(where)
      ? { needsStart: false, startOnly: true, needsRel: false }
      : null;
  }

  if (!vars.includes(farVar) && !readsStart && !needsRel) {
    return null;
  }

  // A start-only predicate is taken ONLY when it is row-local. `rowLocal` is item 204's
  // allowlist and what it refuses here is the subquery arms: item 175 gave the seed gate a
  // CHEAP-CONJUNCT-FIRST order precisely so `WHERE u.k = 'nope' AND <faulting subquery>` never
  // reaches the subquery, and a walk that evaluates the whole predicate at once loses that. Five
  // of its tests caught this, as raises rather than wrong rows.
  if (!vars.includes(farVar) && !needsRel && !rowLocal(where)) {
    return null;
  }

  // The start is bound only when the predicate actually reads it: the single mutated binding is
  // the allocation this path exists to avoid, so an extra `set` per vertex is not free.
  return {
    needsStart: readsStart,
    // A predicate reading the REL is not start-only however little else it reads: the start-only
    // walk gates a vertex BEFORE touching its adjacency, and there is no edge bound at that
    // point for it to read.
    startOnly: readsStart && !vars.includes(farVar) && !needsRel,
    needsRel,
  };
};

/**
 * The far node's own inline constraint, compiled — `undefined` when the node is plain, `null`
 * when it must not be carried.
 *
 * CLOSED constraints only, the same rule `inlineOf` applies: every property VALUE must have no
 * free variables and an inline `WHERE` may read nothing but the node's own variable.
 * `(v {k: u.k})` is correlated and would need the start bound per edge — the correlation problem
 * of items 121-123, not this one.
 */
/**
 * The REL mirror of {@link closedFarPred}: the inline constraint a hop PROJECTION can apply
 * per edge, `undefined` for a plain rel, or `null` to decline (item 638).
 *
 * `closedFarPred`'s own comment is this function's argument. Carrying the FAR NODE's inline
 * constraint rather than refusing it was worth 5x there — *"the two spellings of ONE question
 * differ by 5x once the clause form became fast"* — and the RELATIONSHIP was left in exactly
 * the state the far node had been in: `plainRel` refused the whole route, so
 * `-[r:E {w: $w}]->` fell to the general path at **4.34x** the clause spelling that means the
 * same thing.
 *
 * Same rule as its twin, plus a QUANTIFIER decline: a quantified rel is a walk, and this path
 * serves one hop. An inline `WHERE` needs the rel's own variable to be bound, so it requires
 * one; closed PROPERTIES do not, since `satisfies` reads them off the edge.
 */
const closedRelPred = (rel: RelPattern): CPredicate | undefined | null => {
  if (plainRel(rel)) {
    return undefined;
  }

  if (rel.quantifier !== undefined) {
    return null;
  }

  for (const c of rel.properties ?? []) {
    if (freePredicateVars(c.value).size > 0) {
      return null;
    }
  }

  if (rel.where !== undefined) {
    if (rel.variable === undefined) {
      return null;
    }

    for (const name of freePredicateVars(rel.where)) {
      if (name !== rel.variable) {
        return null;
      }
    }
  }

  // `rel.variable` AS `ownVar`, which this omitted. The loop above has just PROVED the `WHERE`
  // reads nothing but the rel's own variable — and that proof is exactly `compilePredicate`'s
  // precondition for lifting a conjunct into `eqProps`/`cmpProps`, read straight off the element
  // instead of through the binding `Map`. Not passing it meant the proof was computed, used to
  // admit the fast path, and then discarded (item 780).
  return compilePredicate(rel.properties, rel.where, rel.variable);
};

const closedFarPred = (
  node: { properties?: readonly { value: Expr }[]; where?: Expr; variable?: string },
  farVar: string,
): CPredicate | undefined | null => {
  if (plainNode(node as never)) {
    return undefined;
  }

  for (const c of node.properties ?? []) {
    if (freePredicateVars(c.value).size > 0) {
      return null;
    }
  }

  if (node.where !== undefined) {
    for (const name of freePredicateVars(node.where)) {
      if (name !== farVar) {
        return null;
      }
    }
  }

  // `farVar` AS `ownVar` — the same omission as in `closedRelPred`, and the one that was
  // MEASURED. The loop above refuses any free variable other than `farVar`, so the precondition
  // holds; without the argument `directEqProps` declines outright and an inline node `WHERE`
  // lands on the generic evaluator. Three spellings of one question, 40,000 nodes at degree 5,
  // one shape per process, min of three order-alternated rounds (item 780):
  //
  //   `->(b {age: 5})`              13.83 ms   inline props, read off the element
  //   `->(b) WHERE b.age = 5`       19.31      the clause form, a per-edge gate
  //   `->(b WHERE b.age = 5)`       20.55      THIS — admitted, then evaluated generically
  //
  // The inline node `WHERE` was the SLOWEST of the three despite being the most specific, which
  // is this repo's named defect class pointing at its own fast path. With the argument passed it
  // is 14.14 (1.45x), and `> 45` — the `cmpProps` lift of item 276 — is 22.96 to 16.34 (1.41x).
  //
  // THE NULL BOUNDARY MOVES WITH IT, which is why this is not purely a route choice: an inline
  // node `WHERE b.k = null` now settles in `satisfies`'s `eqProps` loop rather than the generic
  // evaluator. Both give the EXPRESSION reading (no rows) — `=` yields UNKNOWN, and the loop
  // rejects a null right-hand side for exactly this reason — but the two readings differ for
  // `{k: null}`, so the guard is load-bearing and now load-bearing HERE. See the test named for
  // this item.
  return compilePredicate(node.properties as never, node.where, farVar);
};

/**
 * A clause `WHERE` whose far-local conjuncts are hoisted out of the gate, leaving the rest behind
 * — a PARTIAL lift, where item 781's is all-or-nothing (item 782).
 *
 * WHY THIS IS WORTH A SEPARATE PATH. A mixed clause measured SLOWER than no predicate at all:
 * `WHERE b.age = 5 AND a.age > 1` ran 22.00 ms against 17.72 for the unfiltered hop, because the
 * gate evaluates both conjuncts per EDGE and this one rejects few rows. And the two spellings of
 * that same predicate differed — 22.00 written far-first against 24.18 written start-first —
 * because `filterPredicate` declines when no conjunct can raise, so the written order survives and
 * the user's spelling decides which conjunct short-circuits first. An equivalent-spelling gap of
 * exactly the kind this repo exists to close.
 *
 * Hoisting the far conjuncts fixes both at once (14.93 and 14.61, a 1.02x spread against 1.10x),
 * and it does something better than make the gate cheaper: what is LEFT is start-only, so
 * `carriedWhere` reports `startOnly` and the existing start-gated walk takes it — the one that
 * rejects a vertex BEFORE reading its adjacency, and which applies `farPred` itself. No walk
 * changed; the split just lets the machinery item 177 built see a shape it could not see before.
 *
 * ORDER IS WHAT MAKES IT SAFE, and the key is not ours. Hoisting reorders conjuncts, which in
 * FILTER position cannot change the row set (a row that is not cleanly TRUE is lost whatever its
 * siblings say — `filterPredicate`'s own contract) and can only change whether a row the filter
 * has already lost pays for a FAULT. `filterPredicate` ALREADY hoists every conjunct that
 * `truthCannotRaise` ahead of every one that can, by a key it shares with the Rust engine, so a
 * hoist restricted to that same key reorders nothing the engine does not also reorder. Requiring
 * it is therefore not caution, it is agreement — the file's own note says being conservative in
 * one engine is not safety but disagreement, and 41 divergences were found that way.
 *
 * It also closes a hazard that has nothing to do with faults. `freePredicateVars` does NOT report
 * a rel variable that a SUBQUERY correlates on (the paragraph in `detectHopProjection` about item
 * 420 is that bug), so partitioning conjuncts by free variables alone could hoist one that secretly
 * reads the start. `truthCannotRaise` answers false for a subquery arm, so such a conjunct never
 * enters the hoisted bucket.
 */
const splitFarConjuncts = (
  where: Expr | undefined,
  farVar: string,
  closedFar: CPredicate | undefined,
): { farPred: CPredicate; gate: CompiledExpr; residual: Expr } | undefined => {
  // The same refusal as item 781's, for the same reason: `mergeFarPreds` cannot carry a generic
  // inline predicate, so one that did not lift blocks the whole thing.
  if (where === undefined || closedFar?.where !== undefined) {
    return undefined;
  }

  const conjuncts = flattenConjuncts(where);
  const far: Expr[] = [];
  const rest: Expr[] = [];

  for (const conjunct of conjuncts) {
    const vars = [...freePredicateVars(conjunct)];

    if (vars.length === 1 && vars[0] === farVar && truthCannotRaise(conjunct)) {
      far.push(conjunct);
    } else {
      rest.push(conjunct);
    }
  }

  // Nothing to hoist, or nothing left behind — the second is item 781's whole-clause lift, which
  // is order-preserving by construction and needs no `truthCannotRaise` key.
  if (far.length === 0 || rest.length === 0) {
    return undefined;
  }

  const lifted = liftFarOnlyClause(andOf(far), farVar);

  if (lifted === undefined) {
    return undefined;
  }

  const residual = andOf(rest);

  return {
    farPred: closedFar === undefined ? lifted : mergeFarPreds(closedFar, lifted),
    // `filterPredicate` rather than `compileExpr`, because that is what compiled the gate this
    // replaces (`compileClause`), and the residual must keep its contract: a row that is not
    // cleanly TRUE is dropped, not merely one that is FALSE.
    gate: filterPredicate(residual),
    residual,
  };
};

/** One conjunct as itself, several as an `and` — the inverse of `flattenConjuncts`. */
const andOf = (items: readonly Expr[]): Expr =>
  items.length === 1 ? items[0] : { kind: 'and', items: [...items] };

/**
 * The far predicate, the gate and the carried-`WHERE` flags, preferring a SPLIT clause when the
 * residual still qualifies (item 782).
 *
 * `carriedWhere` has to be asked about the RESIDUAL rather than the original, because that is what
 * the gate will hold: the whole point of the split is that a mixed clause's leftovers are
 * start-only, and only a `carriedWhere` reading the residual reports that. It can still refuse —
 * `rowLocal` turns away a subquery `WHERE` — so a refused residual falls back to the unsplit form
 * rather than losing the fast path altogether.
 */
const hopPredicates = (
  clauseWhere: Expr | undefined,
  compiledWhere: CompiledExpr | undefined,
  closedFar: CPredicate | undefined,
  farVar: string,
  startVar: string | undefined,
  relVar: string | undefined,
): {
  farPred: CPredicate | undefined;
  gate: CompiledExpr | undefined;
  carried: { needsStart: boolean; startOnly: boolean; needsRel: boolean };
} | null => {
  const split = splitFarConjuncts(clauseWhere, farVar, closedFar);

  if (split !== undefined) {
    const carried = carriedWhere(split.residual, farVar, startVar, relVar);

    if (carried !== null) {
      return { farPred: split.farPred, gate: split.gate, carried };
    }
  }

  const carried = carriedWhere(clauseWhere, farVar, startVar, relVar);

  if (carried === null) {
    return null;
  }

  return { ...farPredAndGate(clauseWhere, compiledWhere, closedFar, farVar), carried };
};

/**
 * The far predicate and the per-edge gate, deciding between them (item 781).
 *
 * Its own function for the reason `carriedWhere` and `closedFarPred` are: `detectHopProjection`
 * sits at this file's complexity gate, and writing this inline put it at 42 against a limit of 35.
 *
 * When the clause lifts, the gate is GONE rather than merely cheaper — which also means a rung
 * keyed on `gate === undefined` can now admit a filtered query it previously refused. That is the
 * intent, and item 778's lesson is why it is said out loud: opening one gate can disqualify
 * another rung, and nothing about the gate being opened reveals it.
 */
const farPredAndGate = (
  clauseWhere: Expr | undefined,
  compiledWhere: CompiledExpr | undefined,
  closedFar: CPredicate | undefined,
  farVar: string,
): { farPred: CPredicate | undefined; gate: CompiledExpr | undefined } => {
  if (clauseWhere === undefined || compiledWhere === undefined || closedFar?.where !== undefined) {
    return { farPred: closedFar, gate: compiledWhere };
  }

  const lifted = liftFarOnlyClause(clauseWhere, farVar);

  if (lifted === undefined) {
    return { farPred: closedFar, gate: compiledWhere };
  }

  return {
    farPred: closedFar === undefined ? lifted : mergeFarPreds(closedFar, lifted),
    gate: undefined,
  };
};

/**
 * A clause `WHERE` that reads NOTHING but the far variable, compiled as a far predicate that
 * lifts entirely — or `undefined` when any part of that is untrue (item 781).
 *
 * `compilePredicate`'s `ownVar` contract is a PROOF that the expression is element-local, and this
 * establishes it the same way `closedFarPred` does for an inline constraint: every free variable
 * is the far one. The extra condition is that the result carry no generic `where`, because a
 * conjunct `directEqProps` declined gains nothing from being moved out of the gate.
 */
const liftFarOnlyClause = (where: Expr, farVar: string): CPredicate | undefined => {
  for (const name of freePredicateVars(where)) {
    if (name !== farVar) {
      return undefined;
    }
  }

  const lifted = compilePredicate(undefined, where, farVar);

  // `where` present means NOTHING lifted — `directEqProps` declines the whole chain on its first
  // unliftable conjunct — so this is the "no gain" arm rather than a partial one. The second test
  // catches a predicate that compiled to no constraint at all.
  if (lifted.where !== undefined) {
    return undefined;
  }

  return (lifted.eqProps?.length ?? 0) > 0 ||
    (lifted.cmpProps?.length ?? 0) > 0 ||
    (lifted.truthProps?.length ?? 0) > 0 ||
    (lifted.notTruthProps?.length ?? 0) > 0 ||
    (lifted.pathProps?.length ?? 0) > 0 ||
    (lifted.memberProps?.length ?? 0) > 0 ||
    (lifted.nullProps?.length ?? 0) > 0 ||
    (lifted.truthTestProps?.length ?? 0) > 0 ||
    (lifted.labelTests?.length ?? 0) > 0 ||
    (lifted.typedTests?.length ?? 0) > 0
    ? lifted
    : undefined;
};

/**
 * The far node's inline predicate followed by a lifted clause predicate, in that order.
 *
 * The order is the query's: an inline constraint is written before the clause `WHERE`, and
 * `satisfies` walks `props`, then `eqProps`, then `cmpProps`, so appending preserves it.
 *
 * `where` is deliberately NOT carried, and that is why the caller refuses an inline constraint
 * that has one: `satisfies` evaluates `where` LAST, so there is no way to keep it ahead of a
 * lifted clause conjunct. Dropping it silently would answer a different question.
 */
/**
 * Concatenate two optional lifted-predicate lists, or `undefined` when neither side has one.
 *
 * ONE MECHANISM FOR NINE FAMILIES (item 1289). Each family used to spell this out as its own
 * three-line ternary, and adding the ninth took this function over the complexity cap — which is
 * the signal that the repetition was load-bearing in the wrong way. The per-family COMMENTS are
 * what matter here and they stay; only the mechanism is shared.
 *
 * Forgetting a family is the silent-SUPERSET failure item 901 named: a dropped list simply does not
 * filter, and no correctness test on a count would see it. With one helper there is one place to
 * get it right, and a new family is one line.
 */
const mergeList = <T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined,
): readonly T[] | undefined =>
  a === undefined && b === undefined ? undefined : [...(a ?? []), ...(b ?? [])];

const mergeFarPreds = (inline: CPredicate, clause: CPredicate): CPredicate => ({
  props: inline.props,
  eqProps: mergeList(inline.eqProps, clause.eqProps),
  cmpProps: mergeList(inline.cmpProps, clause.cmpProps),
  // `memberProps` merged for the reason the `truthProps` note below gives, and it is the half of
  // item 1269 that could be a WRONG ANSWER rather than a slow one: a dropped list returns a
  // SUPERSET, and no correctness test on a count would see it.
  memberProps: mergeList(inline.memberProps, clause.memberProps),
  labelTests: mergeList(inline.labelTests, clause.labelTests),
  typedTests: mergeList(inline.typedTests, clause.typedTests),
  truthTestProps: mergeList(inline.truthTestProps, clause.truthTestProps),
  nullProps: mergeList(inline.nullProps, clause.nullProps),
  // `truthProps` is merged here because forgetting it would be the exact failure `hasPredicate`'s
  // doc records: a dropped predicate list returns a SUPERSET, and no correctness test on a
  // fixture lacking the spelling can see it. Added with the list itself (item 875) rather than
  // left for a later reader to notice.
  //
  // IT IS CURRENTLY UNREACHABLE, and that was measured rather than assumed — its mutant (delete
  // these three lines) survives. Two independent reasons, one per side of the merge. The CLAUSE
  // side cannot carry one: `splitFarConjuncts` admits a conjunct only if `truthCannotRaise`, and
  // a bare property can raise (`asTruth` on a non-boolean), so it never enters the hoisted
  // bucket — which is correct, not an oversight. The INLINE side can in principle
  // (`closedFarPred` runs the same `compilePredicate`), but the shapes that would exercise it are
  // intercepted upstream: instrumented, this function is entered 4 times across the whole GQL
  // suite and `clause.truthProps` is `undefined` every time, and three hand-built inline spellings
  // did not enter it at all. So this is a correctness precondition kept live for when the lift
  // widens, not a line any current query depends on.
  truthProps: mergeList(inline.truthProps, clause.truthProps),
  // `notTruthProps` merged for the same reason and with the same caveat as `truthProps` above
  // (item 984): forgetting a carrier here is the silent-superset failure item 901 named.
  notTruthProps: mergeList(inline.notTruthProps, clause.notTruthProps),
  // `pathProps` merged for the same reason as `truthProps` above and with the same caveat: a
  // dropped predicate list returns a SUPERSET, and no correctness test on a fixture lacking the
  // spelling can see it. Added with the list itself (item 900), not left for a later reader.
  pathProps: mergeList(inline.pathProps, clause.pathProps),
});

/**
 * Does `name` appear ANYWHERE in this AST fragment, in any position?
 *
 * A GENERIC structural walk rather than a per-variant match, for the reason `hasSubquery` in
 * the executor is written the same way: `Expr` is a wide union, and a walk enumerating its arms
 * would answer "not mentioned" for any arm added later — the unsafe direction here, since the
 * caller admits a fast path on a negative answer.
 *
 * It compares every string in the fragment against `name`, which makes it DELIBERATELY
 * over-broad: a projected string literal `'e'`, or an unrelated property key `e`, reports
 * mentioned for the rel variable `e`. The cost of a false positive is a declined fast path and
 * nothing else, while the cost of a false negative is a wrong answer — see item 444 on the
 * correlated rel variable a free-variable check could not see.
 */
const mentionsName = (node: unknown, name: string): boolean => {
  if (typeof node === 'string') {
    return node === name;
  }

  if (node === null || typeof node !== 'object') {
    return false;
  }

  // The array arm is REDUNDANT — `Object.values` on an array returns its elements, so the
  // object arm below already covers one, and mutation confirms removing this arm changes no
  // answer. It stays because it matches `hasSubquery`'s shape and avoids the `Object.values`
  // allocation on the common case; its redundancy is a property of JavaScript rather than of
  // another function here, so unlike the `m.where` clause above it cannot quietly rot.
  if (Array.isArray(node)) {
    return node.some((child) => mentionsName(child, name));
  }

  return Object.values(node as Record<string, unknown>).some((child) => mentionsName(child, name));
};

/**
 * Can this projection be emitted row by row as the walk produces them?
 *
 * The five conditions `projectedRows` fast-paths, plus `star`: anything that sorts, dedups,
 * pages or aggregates needs the whole set in hand. Extracted from `detectHopProjection` only to
 * keep it under the complexity gate — seven clauses in one `if` is seven of the budget, and item
 * 446's one extra branch put the function at 37 against a limit of 35.
 */
/**
 * The binding name a hop's ANONYMOUS end node is given (item 776). A NUL is not a valid
 * identifier character in the GQL lexer — `MATCH (a)-[:E]->(\u0000anon_far)` is rejected as an
 * unexpected character — so no query can reference this, which is what makes binding to it
 * invisible to a projection, a `WHERE`, or a correlated subquery.
 */
const ANON_FAR_VAR = '\u0000anon_far';

/**
 * The hop's endpoints and edge type, or `null` to decline — the three validations
 * `detectHopProjection` opened with, extracted to keep it under the complexity cap for the same
 * reason `projectionIsStreamable` was.
 */
/**
 * The most edge types a hop projection will union per vertex (item 1388).
 *
 * `edgesOfTypes` pays `i` membership tests on bucket `i`, so the per-vertex work is `O(k x degree)`
 * for `k` types. Two or three is what a query names and what the 1.50x Gremlin reference figure was
 * measured at; above that the general matcher's own dedupe is not obviously worse and this is
 * unmeasured, so it declines rather than guesses. Same cap and same reason as `UNION_MAX_TYPES` in
 * `shortcuts.ts` and `UNION_COUNT_MAX_LABELS` in the Gremlin twin.
 */
const HOP_MAX_TYPES = 8;

/**
 * MULTI_TYPE_PLAIN_ONLY (item 1388): must a type DISJUNCTION decline this shape?
 *
 * `hopEnds` admits a disjunction, but only the two plain walks know how to union a vertex's
 * buckets — every other route in this file reads `typeName` as THE edge type and would silently
 * answer for `types[0]` alone, which is a WRONG ANSWER rather than a slow one. So this is the
 * complement of the plain branch's own condition, and that branch is reached by construction
 * whenever this lets a disjunction past.
 *
 * ONE GUARD rather than a check inside each walk, deliberately: fourteen walks would each need a
 * branch, and item 159 measured that a branch in those inner loops costs the hot single-type shape
 * 1.6x. A single type always passes, so the single-type compile sees one comparison.
 *
 * EXTRACTED because `detectHopProjection` sits at the complexity cap and inlining this put it at 41
 * against a limit of 35 — the same reason `projectionIsStreamable` and `hopOrderPlan` are their own
 * functions. The routes left declining are priced in the item, not forgotten.
 */
const declinesDisjunction = (
  types: readonly string[],
  w: {
    rel: RelPattern;
    itemsReadRel: boolean;
    carried: { needsRel: boolean };
    relPred: unknown;
    farPred: unknown;
    gate: unknown;
    needsStart: boolean;
  },
): boolean =>
  types.length > 1 &&
  (w.rel.direction === 'both' ||
    w.itemsReadRel ||
    w.carried.needsRel ||
    w.relPred !== undefined ||
    w.farPred !== undefined ||
    w.gate !== undefined ||
    w.needsStart);

const hopEnds = (
  rel: RelPattern,
  node: { variable?: string },
  start: { label?: LabelExpr; variable?: string },
): {
  types: readonly string[];
  typeName: string;
  farVar: string;
  startLabel: LabelExpr | undefined;
  startVarName: string | undefined;
} | null => {
  // CONCRETE edge types, so the per-vertex buckets are exact. `relTypeNames` returns `undefined`
  // for an untyped hop and `null` for a shape with no bucket at all.
  //
  // A DISJUNCTION IS ADMITTED (item 1388), where this required exactly one name. `-[:E|F]->(b)
  // RETURN b.n` fell off this whole family onto the general matcher — **379.6 ms against
  // `-[:E]->`'s 38.9 over the identical 200,000 edges, 9.8x**, both answers correct. The profile
  // showed the two arms sharing no top frame at all: the single-type one ran `farDrivenHopWalk`,
  // the multi-type one `evalLabelExpr`/`edgesMatching`/`outSteps`. A routing miss, the same shape
  // as items 1379 and 1382 on the Gremlin count side.
  //
  // ONLY THE PLAIN WALKS TAKE IT. `typeName` is still `types[0]` and fourteen walks in this
  // file read it as THE type, so `detectHopProjection` declines a disjunction for every route but
  // the two plain ones — see `MULTI_TYPE_PLAIN_ONLY` there. Admitting it here and filtering there
  // keeps the single-type walks byte-for-byte, which item 159 says matters: a branch added to
  // their inner loop costs the hot shape 1.6x.
  const types = relTypeNames(rel.label);
  // An ANONYMOUS end node gets a synthesized name rather than a refusal (item 776).
  //
  // This returned `null` for `node.variable === undefined`, so `MATCH (:P)-[r:E]->() RETURN r.k`
  // fell to the general row pipeline while `->(b)` took this fast path: **83.51 ms against 19.03
  // over the same 200,000 rows, 4.4x**, both answers correct — an equivalent-spelling gap of the
  // kind item 444 closed for `-[e:E]->` against `-[:E]->` (3.7x) and item 505 for a split `MATCH`
  // (747.9 ms against 0.0). Three in this one file, all the same shape: a gate on whether a name
  // is PRESENT rather than on whether it is USED.
  //
  // Synthesizing beats threading `string | undefined` through fifty-odd uses — six walk
  // implementations do `binding.set(farVar, far)` and would each need a branch. The sentinel
  // cannot collide with a user variable because the PARSER cannot produce it: a NUL is not a
  // valid identifier character, checked rather than assumed. Nothing can read it either, so
  // `vars.includes(farVar)` is false exactly as it should be and `startOnly` resolves the same
  // way it does for a named-but-unread end.
  const farVar = node.variable ?? ANON_FAR_VAR;
  const startLabel = start.label;

  // `candidateVertices` seeds from the label bucket ONLY for a simple label; for anything else it
  // yields every vertex and leaves the filtering to its caller. Requiring a simple (or absent)
  // label keeps the seed exact without re-deriving that filtering here.
  if (
    types === undefined ||
    types === null ||
    types.length === 0 ||
    types.length > HOP_MAX_TYPES ||
    (startLabel !== undefined && startLabel.kind !== 'label')
  ) {
    return null;
  }

  return { types, typeName: types[0], farVar, startLabel, startVarName: start.variable };
};

/**
 * How a hop projection handles an `ORDER BY`: the wrapper that sorts its rows, and whether the
 * sort forces the START-DRIVEN walk. `null` declines the query.
 *
 * A SORT IS AN ORDER-SENSITIVE CONSUMER, so it rides the start-driven walk — through the flag the
 * detector already takes for exactly that reason. `forceStartDriven`'s own doc establishes the
 * premise: with a non-vacuous start label both engines read the same row sequence, "which is what
 * says the start-driven walk's order is the general path's. So an order-sensitive fold may ride
 * THIS walk, and only this one."
 *
 * The far-driven walk reorders rows deliberately (its header says so, and that it is sound only
 * because an unordered result's order is unspecified). A sort pins the SORTED order but leaves
 * TIES on arrival order, and tie order IS observable between the engines — item 605 measured TS
 * and native agreeing exactly over a fixture with 20 ties per group, on every hop spelling. So
 * sorting rows produced in the far-driven order would reorder ties away from native: a divergence
 * no timing shows, and one a differential fuzzer comparing multisets cannot see.
 */
const hopOrderPlan = (
  ret: Extract<Clause, { kind: 'return' }>,
  proj: CProjection,
  forceStartDriven: boolean,
): {
  sorted: (inner: RowsFn | null) => RowsFn | null;
  startDriven: boolean;
  /** Only the DEFERRED plan sets this — the reduced projection the walk builds rows from. */
  walkProj?: CProjection;
} | null => {
  // The COMPILED projection's item names, not a re-derivation from the AST: `proj.items[i].name`
  // is what `sortsOnOutputOnly` reads for the aggregate rungs, so both callers resolve a key
  // against the same names.
  const sorts = outputColumnSorts(
    ret,
    proj.items.map((it) => it.name),
  );

  if (sorts === null) {
    return null;
  }

  // ITEM 1776's SKIP-ONLY PAGE. Derived HERE rather than passed in, for two reasons: this function
  // already owns the order decision the page depends on, and `detectHopProjection` sits on the
  // complexity cap — the `??` alone took it to 36 against 35. `projectionIsStreamable` has already
  // admitted the shape by the time this runs, so the `null` arm is the no-page case.
  const pageSkip = unsortedPageRoute(proj) ?? 0;

  // `sorts !== undefined` FORCING THE START-DRIVEN WALK IS THE SORTED-HOP COST, and it is
  // REFUTED as a target at item 698 (re-priced at 697) — do not re-derive it. The far-driven walk
  // is cheaper and cannot be used here: it REORDERS rows deliberately, and
  // `Array.prototype.sort` is stable, so tie order would change — which is observable between the
  // engines (item 605 measured both agreeing over a fixture with 20 ties per group).
  // `ordered-rows.ts` states the rule.
  //
  // WHAT THE COST IS, measured against the HONEST floor (the unordered query PLUS a bare sort of
  // its own rows, not the unordered query alone): 0.86x of that floor at degree 1 — the engine
  // sorts more cheaply than materialising and sorting separately — and 1.58x at degree 3.
  // Comparing against the unordered row alone overstates it ~1.9x, which is items 659/660's
  // lesson and the mistake item 727 walked into from the other direction: the bench's
  // `+ order by` row looks 2.6x worse than `traverse 1-hop project` and most of that is the floor.
  /**
   * ITEM 1776's SKIP-ONLY PAGE, and it forces the START-DRIVEN walk for the SAME reason item 551's
   * order-sensitive fold does: the page INHERITS the walk's visit order, so it is only sliceable on
   * the walk whose order is the general path's. `forceStartDriven`'s doc above measures that — with
   * a non-vacuous start label both engines read `[5,2,3,4,0,0,2,1]`, which is what says the
   * start-driven walk's order IS the general path's, while the far-driven walk reorders deliberately.
   *
   * WITHOUT THE FORCE THIS WOULD BE A WRONG ANSWER, not a slow one, and it would be
   * graph-dependent: the far/start choice is made PER CALL from the start label's vacuity and the
   * fan-in, so the same compiled query would slice a far-driven order on one graph and a
   * start-driven one on another. `offset-order-equiv.mjs` measured that difference as "DIFFERS at
   * index 0, different multiset", and `skip-only-page-parity.ts` then measured the two ENGINES
   * already disagreeing on that unpaged far-driven order — so the rows would have differed from
   * native's, which is the hard invariant rather than a style question.
   *
   * It costs the far-driven walk's advantage on this one shape, and the trade is not close: the
   * page was costing **8.3x** against the unpaged rung (132.541 ms against 15.978 at 200,000 edges,
   * `page-rung-probe.mjs`'s `hopstart` arms), where the far-driven route's own win over start-driven
   * is the ~74%-at-high-fan-in margin item 1390 measured.
   */
  return {
    sorted: (inner) => pagedRows(sortedRows(inner, sorts ?? undefined), pageSkip),
    startDriven: forceStartDriven || sorts !== undefined || pageSkip !== 0,
  };
};

/**
 * A column name no output column can collide with. The key rows these name are DISCARDED — only
 * the re-projected survivors are returned — so the names need not agree with the projection's.
 */
const defKey = (i: number): string => `\u0000k${i}`;
const defCarrier = (i: number): string => `\u0000v${i}`;

/**
 * THE DEFERRED HOP ORDER (item 1063): rank on the sort keys, project only the rows emitted.
 *
 * `hopOrderPlan` refuses a WINDOW whenever any projected item could fault, because the walks
 * project every row and `sortedRows` slices after — which would raise on a row the query never
 * emits. Item 1062 fixed the single-node twin of this; the hop rung's cliff is BIGGER and uniform
 * across every walk variant, measured at 50,000 edges:
 *
 * ```text
 *   plain directed hop   10.34 ms plain item → 51.05 with `b.k + 1`      4.94x
 *   clause-WHERE filtered 16.96                 53.85                    3.17x
 *   undirected            33.83                121.91                     3.60x
 *   seeded start           1.23                  5.44                     4.42x
 *   rel-bound (`e.w`)     11.89                 57.42                     4.83x
 *   CONTROL, no window       —                  18.52  (takes the rung)
 * ```
 *
 * WHY THIS NEEDS NO CHANGE TO ANY WALK, which is the whole reason it is affordable here. The walks
 * are the hottest loops in the engine and item 159 measured that adding even a BRANCH to one costs
 * the hot shape 1.6x. So instead of teaching them to defer, this hands them a REDUCED PROJECTION:
 * one item per sort key, plus one item per ENDPOINT the real items read, each a bare
 * `binding.get(v)`. The walk's code is untouched — same `projectRow` call — it just builds a
 * two-or-three column row carrying the keys and the raw elements. The wrapper then sorts, applies
 * the window, rebuilds a binding from the carried elements and projects the real items for the
 * `cap` survivors.
 *
 * That serves ALL FIVE walk variants at once, which matters for more than coverage: a partial
 * build would make a filtered hop and an unfiltered one take different routes for the same
 * question, which is the equivalent-spelling gap item 1062's first cut created and this repo names
 * first.
 *
 * WHAT IT REFUSES:
 *
 *   - `orderNeedsOutput`. The compiled key closures must read the INPUT binding alone, which is
 *     exactly what that flag denies; a key reading an output column needs the projection it is
 *     deferring. It also subsumes the shadowing hazard `aliasDefinition` declines for.
 *   - `limit === undefined`. A `SKIP` with no `LIMIT` is not a top-k: with no cap the general path
 *     sorts and projects EVERY row and then drops the skipped ones, so it raises where a deferred
 *     arm would answer rows. Verified on both engines at item 1062.
 *   - `limit === 0`, as CORRECTNESS: `applyProjection` returns `[]` before ranking or projecting
 *     anything, so evaluating keys to emit nothing would raise where the query does not.
 *   - A PARAMETERIZED window, whose value lives in `params` while the route is chosen once.
 *
 * `startDriven` is TRUE, for `hopOrderPlan`'s own reason: the far-driven walk REORDERS rows and a
 * stable sort leaves ties on arrival order, which is observable between the engines (item 605).
 */
const deferredHopOrder = (s: {
  proj: CProjection;
  farVar: string;
  startVar: string | undefined;
  relVar: string | undefined;
  readsStart: boolean;
  readsRel: boolean;
}): {
  sorted: (inner: RowsFn | null) => RowsFn | null;
  startDriven: boolean;
  walkProj: CProjection;
} | null => {
  const { proj, farVar, startVar, relVar, readsStart, readsRel } = s;
  const { skip, limit } = proj;

  /*
   * NO WINDOW AT ALL IS ADMITTED (item 1903), the hop twin of item 1902's gate. The
   * `limit === undefined` rule is about a `SKIP` with no `LIMIT`, where the general path projects
   * every row and drops the skipped ones afterwards so a faulting item raises, while a deferred arm
   * would answer rows. With NO window nothing is discarded, so both paths evaluate every key and
   * every item and raise on the same inputs.
   *
   * AND THIS ARM PAYS MORE FOR IT THAN THE NODE ONE DOES, which is why it was measured before
   * shipping: the walk builds a REDUCED row (keys plus carriers) and the wrapper RE-PROJECTS the
   * survivors, so with no window every row is built TWICE rather than once. For a `LIMIT 10` out of
   * 800,000 rows that double build IS the win; unwindowed it is a cost the rung carries while
   * beating the general matcher. Measured 1190.77 -> 451.50 ms, 2.64x, over 800,000 rows.
   */
  const noWindow = skip === undefined && limit === undefined;
  /*
   * A `SKIP` WITH NO `LIMIT` IS ADMITTED TOO (item 1905), AND ONLY BECAUSE THE ROWS ARE
   * PROJECTED BEFORE THE SLICE. The refusal's stated reason is exact and still holds for the
   * ranking form: with no cap the general path sorts, projects EVERY row, and drops the skipped
   * ones afterwards, so an item that faults on a discarded row RAISES there — while an arm that
   * ranks and projects only the survivors would emit fewer rows than it projects and silently not
   * raise. `page-fold-fault.test.ts` caught item 1062's first cut doing exactly that.
   *
   * So this arm does what the general path does: `plan.skip` is forced to 0, every ranked row is
   * re-projected, and the slice happens AFTER. Fault parity is then identical by construction
   * rather than by argument — the same reasoning that let item 1903 admit the no-window case, which
   * is the degenerate `skip = 0` of this one.
   *
   * `limit === 0` STILL DECLINES and that is CORRECTNESS, not speed: `applyProjection` returns
   * `[]` BEFORE projecting anything, so evaluating keys to emit nothing would raise where the query
   * does not. A parameterized window still declines too — the route is chosen once while the value
   * lives in `params`.
   *
   * COST OF THE REFUSAL, at 200,000 vertices / 1,000,000 edges: the expression-keyed hop sort read
   * 448.77 ms with no window and 1290.48 with `OFFSET 3` — 2.9x — while the ALIAS spelling was
   * unaffected at 278.88, so only the expression key fell through. 43 of the 320 shapes in item
   * 1904's matrix are this case.
   */
  const skipOnly = limit === undefined && typeof skip === 'number';

  if (proj.orderBy.length === 0 || proj.orderNeedsOutput) {
    return null;
  }

  if (
    !noWindow &&
    !skipOnly &&
    (typeof limit !== 'number' || limit === 0 || (skip !== undefined && typeof skip !== 'number'))
  ) {
    return null;
  }

  const carriers: string[] = [farVar];

  if (readsStart) {
    if (startVar === undefined) {
      return null;
    }

    carriers.push(startVar);
  }

  if (readsRel) {
    if (relVar === undefined) {
      return null;
    }

    carriers.push(relVar);
  }

  const carrierCols = carriers.map((_, i) => defCarrier(i));
  const items: CReturnItem[] = [
    ...proj.orderBy.map((k, i) => ({ name: defKey(i), fn: k.fn, isAgg: false })),
    ...carriers.map((v, i) => ({
      name: carrierCols[i],
      fn: (env: EvalEnv) => env.binding.get(v),
      isAgg: false,
    })),
  ];
  // The window and the sort are cleared from the walk's copy deliberately: the wrapper applies
  // both, and a walk that paged first would truncate before the ranking.
  const walkProj: CProjection = { ...proj, items, orderBy: [], skip: undefined, limit: undefined };
  const literalSkip = skipOnly || typeof skip !== 'number' ? 0 : skip;
  const plan: SortPlan = {
    sorts: proj.orderBy.map((k, i) => ({
      col: defKey(i),
      descending: k.descending,
      nullsFirst: k.nullsFirst,
    })),
    // ZERO FOR THE SKIP-ONLY CASE, because the slice moves AFTER the re-projection — see the
    // gate above. Every other window keeps its skip here, where `sortRowsByColumns` applies it
    // before the survivors are projected, which is what makes a top-k a top-k.
    skip: literalSkip,
    limit,
  };
  /** Applied AFTER projection, so a faulting item raises exactly where the general path's does. */
  const postSkip = skipOnly ? skip : 0;
  const width = carriers.length;

  return {
    startDriven: true,
    walkProj,
    // The run-time null is passed THROUGH, as `sortedRows` does: a walk may decline per call, and
    // sorting that would answer a declined walk with an empty result.
    sorted: (inner) =>
      inner === null
        ? null
        : (graph, params) => {
            const keyed = inner(graph, params);

            if (keyed === null) {
              return null;
            }

            const picked = sortRowsByColumns(keyed, plan, params);
            const out: Row[] = [];
            // ONE binding for the re-projection, the same reuse the walks make.
            const binding = new Map<string, unknown>();

            for (const kr of picked) {
              for (let i = 0; i < width; i++) {
                binding.set(carriers[i], kr[carrierCols[i]]);
              }

              out.push(projectRow(proj, binding, params, graph));
            }

            return postSkip > 0 ? out.slice(postSkip) : out;
          },
  };
};

/**
 * Which endpoints must the WALK bind? A pure function because the answer is a route decision whose
 * mistakes are ANSWER-visible rather than slow, and item 1903 is what that cost.
 *
 * **THE FLAGS DESCRIBE THE PROJECTION THE WALK BUILDS, NOT THE QUERY'S OWN ITEMS.** With the
 * deferred arm active the walk is handed `walkProj` — the sort KEYS plus one carrier per endpoint —
 * and deriving these three from the real items' analysis was a TS-only WRONG ANSWER on four of five
 * end/key combinations: `projStartOnly` ("every row a start vertex produces is identical, so
 * project once and copy") held of `RETURN n.k AS c` and not of a reduced row carrying `m.k`, so the
 * walk never bound the far variable, every key evaluated to NULL, and the rows came back in the
 * walk's arrival order. `hop-deferred-key-parity.test.ts` is the regression cover.
 *
 * CONSERVATIVE RATHER THAN RE-ANALYSED, deliberately. `itemsAreStartOnly` reads an analysis that
 * exists only for the real AST items, and the reduced copy's items are synthetic closures with no
 * AST to analyse — so the walk is told to bind EVERY endpoint a key could name. The cost is a few
 * binding writes on a path that is already deferring its projection; the alternative is a flag that
 * describes rows the walk is not building.
 *
 * AND EACH STAYS GATED ON THE VARIABLE EXISTING: a key cannot read an endpoint the pattern does
 * not name, and `filteredHopWalk` refuses `needsStart` with no `startVar` outright.
 */
export const walkReadFlags = (s: {
  readonly deferredWalk: boolean;
  readonly readsStart: boolean;
  readonly readsRel: boolean;
  readonly startOnly: boolean;
  readonly hasStartVar: boolean;
  readonly hasRelVar: boolean;
}): { itemsReadStart: boolean; projStartOnly: boolean; itemsReadRel: boolean } =>
  s.deferredWalk
    ? {
        itemsReadStart: s.hasStartVar,
        // The reduced copy ALWAYS carries the far end, so it is never start-only.
        projStartOnly: false,
        itemsReadRel: s.hasRelVar,
      }
    : { itemsReadStart: s.readsStart, projStartOnly: s.startOnly, itemsReadRel: s.readsRel };

const projectionIsStreamable = (proj: CProjection): boolean =>
  !proj.star &&
  !proj.aggregating &&
  !proj.distinct &&
  proj.items.length > 0 &&
  // An `ORDER BY` is no longer refused here (item 607): `outputColumnSorts` admits it when every
  // key names an output column and there is NO WINDOW, and the rows are sorted on the way out.
  // A window still goes to the general path, and with no sort it must — that path is LAZY, so a
  // `LIMIT 5` short-circuits where a materializing rung scans everything (`sortOf` records that
  // as ~280x for the DISTINCT walk). The two clauses are one rule, which is why they are one
  // condition rather than two.
  // SINCE ITEM 1776 A SKIP-ONLY PAGE IS ADMITTED, and it is the one window with no laziness to
  // lose: the engine emits `N - skip` rows on either route, where a `LIMIT` lets the general path
  // stop. `unsortedPageRoute` is that whole rule and why each half of it is the way it is. The
  // route is only SOUND because `hopOrderPlan` then forces the start-driven walk for it — see
  // `pagedRows`, and `forceStartDriven`'s own doc on why that walk's order is the general path's.
  (proj.orderBy.length > 0 || unsortedPageRoute(proj) !== null);

/**
 * The REL-BOUND hop projection: the start-driven walk, binding the edge as well as the far end.
 *
 * A BUILDER returning a per-compile closure, which is the shape `farDrivenHopWalk` and
 * `filteredHopWalk` already have here — and the shape item 159 measured as the right one. A
 * shared module-scope walk called with every compile's shapes goes polymorphic at its call
 * sites and cost 1.29x; a closure built per compile keeps its own. It is also not a branch
 * inside the existing start-driven walk, because item 159 measured that adding even a branch to
 * that inner loop costs the hot unfiltered shape 1.6x.
 *
 * The only difference from that walk is one `set` per edge. The edge is already in hand: the
 * bucket loop is iterating edges and resolving a far vertex from each, so binding it costs a
 * `Map.set` on a binding that was going to be mutated anyway. That one line is worth 3.0x on
 * `RETURN r` and 3.1x on `RETURN r.w`, because the alternative was the general path.
 *
 * It must NOT be given the far-driven treatment. That walk's 2.3x comes from hoisting
 * `projectRow` to once per far VERTEX (item 167), valid only because every item it admits is a
 * pure function of the far end; an item reading the edge is not, since a far vertex's incident
 * edges differ. Hoisting here is a wrong answer, not a faster one, and the mutant that does it
 * is caught.
 */

/**
 * The walk for an UNDIRECTED hop projection, admitted only for the simplest shape:
 * far-end-only projection, no carried `WHERE`, no far predicate, no edge variable.
 *
 * ITS OWN CLOSURE, not a branch in the walks below it: each of those captures `out: boolean`
 * and indexes one of `edgesFromByLabel` / `edgesToByLabel`, and item 159 measured a branch in
 * that inner loop at 1.6x on the hot directed shape. Nothing here is reachable from a directed
 * hop — `detectHopProjection` returns `null` for `both` the moment this declines, which is what
 * the old blanket `rel.direction === 'both'` guard did for every shape.
 *
 * ORDER is the difficulty. `expand` emits, PER START VERTEX, the out-steps then the in-steps,
 * skipping a self-loop in the in-pass because a loop is indexed under BOTH maps. Row order is
 * observable for a projection, so this walk does exactly that — and that is also why item 478's
 * two-pass trick (all out-rows, then all in-rows) is confined to aggregates, where the fold
 * cannot see order.
 *
 * Measured at 200,000 nodes / 1,000,000 edges: 754 -> 357-395 ns a row. The honest comparison
 * is the START-DRIVEN directed walk at 321-330 ns a row, not the far-driven one at 116-145: an
 * undirected walk cannot be far-driven, because a far end's rows come from two buckets.
 */
/**
 * Would the general path have reached this vertex at all, for an UNDIRECTED hop? (item 1531)
 *
 * The raise-parity question of items 139/142/144/145, asked for a walk that visits each edge from
 * BOTH ends: the general path produces a row for this vertex if any incident edge — out OR in —
 * would have survived. Asking only the out side would swallow a fault the general path raises.
 *
 * Shared rather than inlined per compile, and that is safe for exactly `anyFarMatches`' reason:
 * it is reached ONLY from a fault path, so it is cold by construction and cannot make a hot call
 * site polymorphic. The GATE's own call stays inside the per-compile closure, where item 159's
 * 1.29x says it belongs.
 *
 * `farPred` is always `undefined` here — `undirectedHopWalk` declines a far predicate — so the far
 * label is the only test applied.
 */
const undirectedFaultReaches = (
  graph: Graph,
  params: Params,
  binding: Map<string, unknown>,
  v: Vertex,
  w: { typeName: string; farVar: string; farLabel: LabelExpr | undefined },
): boolean => {
  const { typeName, farVar, farLabel } = w;
  const ob = v.adjFrom?.get(typeName);

  if (
    ob !== undefined &&
    anyFarMatches(graph, params, binding, ob, { out: true, farVar, farLabel, farPred: undefined })
  ) {
    return true;
  }

  const ib = v.adjTo?.get(typeName);

  return (
    ib !== undefined &&
    anyFarMatches(graph, params, binding, ib, { out: false, farVar, farLabel, farPred: undefined })
  );
};

const undirectedHopWalk = (w: {
  startLabel: LabelExpr | undefined;
  typeName: string;
  farVar: string;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  farPred: CPredicate | undefined;
  gate: CompiledExpr | undefined;
  needsStart: boolean;
  /** The start's binding name, needed only when a projected item READS it (item 1529). */
  startVar: string | undefined;
  /** Does the carried clause `WHERE` read ONLY the start? (item 1531) */
  startOnly: boolean;
}): RowsFn | null => {
  const { startLabel, typeName, farVar, farLabel, proj, gate, farPred } = w;

  // The admission test lives HERE rather than at the call site, which keeps three conditions
  // out of `detectHopProjection` — it sits one branch under the complexity cap, and the cap is
  // right that the detector is already doing enough.
  // `needsStart` IS NO LONGER A DECLINE (item 1529). It used to be, and that put every
  // start-projecting undirected hop on the GENERAL MATCHER: `MATCH (a:P)-[:E]-() RETURN a.age`
  // measured **741.3 ns/row against the same hop's 197.7 with a far projection — 3.75x**, with
  // `outSteps`/`inSteps`/`edgesMatching`/`walkSegments` as its top frames.
  //
  // This is item 160's gap on the sibling it did not touch. Its note is still in this file:
  // "Refusing the start cost 3.5-4.7x on four shapes, including the very ordinary unfiltered
  // `MATCH (u:L)-[:E]->(v) RETURN u.name`" — and the same refusal survived here because items
  // 1408, 1409, 1414, 1430, 1431, 1432 and 1248 all worked this walk without ever asking what it
  // refuses. Item 1410's heading is the pattern: "the row that covered one never covered the
  // other".
  //
  // A far predicate still declines: it has no place to go in a walk that visits each edge from both
  // ends.
  //
  // A START-ONLY GATE NO LONGER DOES (item 1531). It used to, and that cost **5.47x**:
  // `MATCH (a:P)-[:E]-(x) WHERE a.age > 5 RETURN x.age` measured 1083.4 ns/row against the
  // unfiltered 198.2, with `inSteps`/`outSteps`/`edgesMatching` on top — the general matcher.
  // Adding a selective filter made the query five times slower, which is item 1437's class of bug.
  //
  // It is admissible because the TWO-PASS arm's start IS the vertex it is iterating, so the gate is
  // evaluated once per vertex BEFORE its adjacency is read — the same contract `filteredHopWalk`'s
  // start-only closure has. A gate reading anything else still declines: `startOnly` is
  // `carriedWhere`'s answer and it is false for a far-reading or rel-reading predicate.
  const gateStart = w.gate !== undefined && w.startOnly ? w.startVar : undefined;

  // A FAR PREDICATE IS NOW ADMITTED TOO (item 1533), and it was the last decline left in this
  // walk. It cost **5.70x**: `MATCH (a:P)-[:E]-(x) WHERE x.age > 5 RETURN x.age` measured
  // 1130.1 ns/row against the unfiltered 198.2 — a more selective query running nearly six times
  // slower, on the general matcher.
  //
  // It needs no raise-parity machinery, unlike the start-only GATE above, and that asymmetry is the
  // point: a far predicate is evaluated once per COMPLETE match, which is exactly what the general
  // path does, so applying it per edge here is the same number of evaluations in the same places.
  // `filteredHopWalk` applies `farPred` per edge with no try/catch for that reason. The gate is
  // different only because it is evaluated BEFORE the adjacency, where the general path would not
  // have evaluated it at all.
  if (w.gate !== undefined && gateStart === undefined) {
    return null;
  }

  // Bound only when a projected item reads it, so the shapes that do not pay no `set` at all —
  // items 803/835's rule. `needsStart` cannot be true with `startVar` undefined (it is derived from
  // an item READING that name), and the test keeps the types honest rather than asserting.
  const sv = w.needsStart ? w.startVar : undefined;
  // Closure-invariant, so it is computed once rather than re-tested per vertex — and it keeps the
  // returned closure under its complexity gate.
  const gated = gate !== undefined && gateStart !== undefined;

  if (w.needsStart && sv === undefined) {
    return null;
  }

  return (graph, params) => {
    const rows: Row[] = [];
    const binding = new Map<string, unknown>();
    // A VACUOUS FAR LABEL IS DROPPED, ONCE PER CALL (item 1408), which every sibling walk in this
    // file already did and this one did not. `matchesLabel` dereferences the far vertex to read its
    // labels, and item 1066 priced that deref as the dominant cost of a hop once the far set stops
    // being cache-resident — 9.3x over a 50,000-wide far pool against a 100-wide one. A label every
    // vertex carries cannot reject anything, so the test buys nothing and costs that deref.
    //
    // This walk paid it TWICE per vertex, in the out-pass and the in-pass. A windowed profile of
    // `MATCH (a:P)-[:E]-(b:P) RETURN b.n` put `evalLabelExpr` at **24.6%**, `get labels` 8.3% and
    // `matchesLabel` 2.8% — **35.7% on a label that rejects nothing**, which is why this row read
    // 503 ns a row against the far-driven walk's 192.
    //
    // Per CALL, not per compile, because vacuity is a property of the graph — the same reason the
    // start-driven walk computes it there (items 195, 198, 1066).
    const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;
    /**
     * ONE PASS OVER THE EDGE INDEX when neither label filters (item 1431).
     *
     * The two-pass walk below iterates every VERTEX twice — once for `adjFrom`, once for `adjTo` —
     * paying 2 x `vertexCount` iterations and 2 x `vertexCount` `Map.get`s to produce two rows per
     * edge. `graph.edgesByLabel.get(type)` is ONE `Set` holding exactly those edges in insertion
     * order, so a single sequential pass produces the same row multiset.
     *
     * Item 1430 priced it before it was built: **~10x the hand-written two-pass floor and ~12.5x
     * the engine**, at both localities, with the row contents verified by an order-independent
     * digest rather than by row count alone. `countOnly` (both passes, no rows) cost 116-220 ns a
     * row where the edge pass did the walk AND built the rows in 26-43.
     *
     * THE GATE IS BOTH LABELS BEING FREE, and it is deliberately the strictest useful one. An
     * edge pass enumerates EDGES, so each one yields a row with `from` as start and another with
     * `to` as start — where the two-pass walk gets its start side free from
     * `candidateVertexSource`. Applying a real start label here means a `matchesLabel` per
     * ENDPOINT per edge, which is the deref item 1066 priced at 9.3x over a wide far pool. A
     * narrowing label also makes the vertex source genuinely smaller, which is what the existing
     * walk is good at. So a label that filters keeps the old route.
     *
     * Per CALL, not per compile: vacuity is a property of the graph (items 195, 198, 1066), and
     * `vacuousLabel` is FALSE for `undefined`, so the absent case needs its own test.
     *
     * Row ORDER changes. That is allowed and already relied on: GQL row order is unspecified,
     * `farDrivenHopWalk` reorders deliberately, and `hopOrderPlan` forces start-driven under
     * `ORDER BY`. A SELF-LOOP still yields exactly one row, as the two-pass walk's in-pass skip
     * guarantees today.
     */
    const startFree = startLabel === undefined || vacuousLabel(graph, startLabel);
    const farFree = farLabel === undefined || vacuousLabel(graph, farLabel);

    // AND THE EDGE PASS CANNOT CARRY THE GATE. It enumerates EDGES, so each one yields two rows
    // with DIFFERENT starts — a gate would have to be evaluated per ROW, which is neither the
    // once-per-vertex contract above nor cheaper than the two-pass walk. Falling back is sound: the
    // edge pass only ever runs when both labels are free, which the two-pass arm handles anyway.
    if (startFree && farFree && w.gate === undefined && farPred === undefined) {
      const edges = graph.edgesByLabel.get(typeName);

      if (edges === undefined) {
        return rows;
      }

      // TWO LOOPS, SELECTED ONCE. The start-binding variant needs a `set` per ROW, and item 159
      // measured a branch in this file's hot inner loop at 1.6x on the unfiltered shape — so the
      // shapes that read no start keep a loop that is byte-for-byte what it was.
      if (sv !== undefined) {
        for (const edge of edges) {
          // Each edge yields a row from BOTH ends, so the start and far swap between the two —
          // which is the same pairing the two-pass walk below produces from its out- and in-pass.
          binding.set(sv, edge.from);
          binding.set(farVar, edge.to);
          rows.push(projectRow(proj, binding, params, graph));

          // A SELF-LOOP yields exactly ONE row, as the two-pass walk's in-pass skip guarantees.
          if (edge.from !== edge.to) {
            binding.set(sv, edge.to);
            binding.set(farVar, edge.from);
            rows.push(projectRow(proj, binding, params, graph));
          }
        }

        return rows;
      }

      for (const edge of edges) {
        binding.set(farVar, edge.to);
        rows.push(projectRow(proj, binding, params, graph));

        if (edge.from !== edge.to) {
          binding.set(farVar, edge.from);
          rows.push(projectRow(proj, binding, params, graph));
        }
      }

      return rows;
    }

    for (const v of candidateVertexSource(graph, startLabel)) {
      // Once per VERTEX, not per row: `v` is the start for both the out- and the in-pass.
      if (sv !== undefined) {
        binding.set(sv, v);
      }

      // THE GATE, PER VERTEX AND BEFORE THE ADJACENCY (item 1531) — the whole reason a start-only
      // predicate belongs on this walk rather than on the general matcher.
      //
      // `gate` and `gateStart` are both closure-invariant, so the test costs one property read on
      // the shapes that carry no filter. The CALL stays here rather than in a shared helper: item
      // 159 measured a shared module-scope walk at 1.29x because its call sites go polymorphic
      // across compiles, and a compiled gate differs per query.
      if (gated) {
        binding.set(gateStart, v);

        let held: boolean;

        try {
          held = asTruth(gate({ binding, params, graph })) === true;
        } catch (e) {
          // RAISE PARITY (items 139, 142, 144, 145), and for THIS walk the question spans BOTH
          // directions: the general path reaches an undirected hop's vertex if any incident edge —
          // out or in — would have produced a row. Asking only the out side would swallow a fault
          // that the general path raises. `farPred` is `undefined` here (declined above), so the
          // far label is the only test `anyFarMatches` applies.
          if (undirectedFaultReaches(graph, params, binding, v, { typeName, farVar, farLabel })) {
            throw e;
          }

          continue;
        }

        if (!held) {
          continue;
        }
      }

      const outBucket = v.adjFrom?.get(typeName);

      if (outBucket !== undefined) {
        for (const edge of outBucket) {
          const far = edge.to;

          if (fl !== undefined && !matchesLabel(far, fl)) {
            continue;
          }

          binding.set(farVar, far);

          // The LABEL first, then the predicate: the cheaper test rejects more for less, and the
          // order is unobservable because both keep only a clean TRUE (item 259).
          if (farPred !== undefined && !satisfies(far, farPred, binding, params, graph)) {
            continue;
          }

          rows.push(projectRow(proj, binding, params, graph));
        }
      }

      const inBucket = v.adjTo?.get(typeName);

      if (inBucket === undefined) {
        continue;
      }

      for (const edge of inBucket) {
        // The self-loop the out-pass already emitted — `expand` skips it here and so must this,
        // or an undirected hop over a loop yields two rows where the general path yields one.
        if (edge.from === edge.to) {
          continue;
        }

        const far = edge.from;

        if (fl !== undefined && !matchesLabel(far, fl)) {
          continue;
        }

        binding.set(farVar, far);

        if (farPred !== undefined && !satisfies(far, farPred, binding, params, graph)) {
          continue;
        }

        rows.push(projectRow(proj, binding, params, graph));
      }
    }

    return rows;
  };
};

const relBoundHopWalk = (spec: {
  startLabel: LabelExpr | undefined;
  typeName: string;
  out: boolean;
  farVar: string;
  relVar: string | undefined;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  /** No far predicate, no carried clause `WHERE`, and no item reading the start. */
  unfiltered: boolean;
}): RowsFn | null => {
  const { startLabel, typeName, out, farVar, relVar, farLabel, proj, unfiltered } = spec;

  // The DECLINE lives here rather than at the call site, which keeps `detectHopProjection` under
  // the complexity gate — the inline form put it at 39 against a limit of 35. `filteredHopWalk`
  // binds no edge, so a far predicate, a carried clause `WHERE` or a start-reading item must
  // decline rather than be served by a walk that applies none of them; the mutant dropping this
  // is caught by one test. An anonymous rel cannot have been read in the first place.
  if (relVar === undefined || !unfiltered) {
    return null;
  }

  return (graph, params) => {
    const rows: Row[] = [];
    // ONE binding, mutated per edge, now holding TWO entries instead of one.
    const binding = new Map<string, unknown>();
    // The vacuous-far-label drop, per call (item 1409). See `undirectedHopWalk` for the full
    // argument; here it is worth more, because this walk tests PER EDGE rather than per far
    // vertex: a windowed profile of `MATCH (a:P)-[r:E]->(b:P) RETURN r.w` put `evalLabelExpr` at
    // 29.2%, `matchesLabel` 7.9% and `get labels` 7.3% — **44.4% on a label that rejects nothing**.
    const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;

    for (const v of candidateVertexSource(graph, startLabel)) {
      const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

      if (bucket === undefined) {
        continue;
      }

      // REJECTED, WITH ITS NUMBERS (item 1522): skipping the far resolve and the `binding.set`
      // when the far end is ANONYMOUS and unlabelled. `farVar` is `node.variable ?? ANON_FAR_VAR`,
      // NUL-prefixed and unspellable by the parser, so for `-[r:E]->()` nothing can read the far
      // binding — item 803's "the binding is never read, so writing it is dead work", which
      // `shortcuts.ts` applies at two sites. The `RETURN *` hazard was cleared first by MEASUREMENT
      // (`mapToRow` copies every binding with no NUL filter, but star runs 780.6 ns/row against
      // this walk's 236.4, so it is on the general path and cannot reach here).
      //
      // The guard works and does not pay. 1,000,000 edges at FANOUT=5, three processes per arm,
      // alternated, medians — and both spellings are THIS walk, so neither is an unrelated row:
      //
      //             RETURN r          RETURN r.w
      //   PRE        236.4 ns/row      346.2 ns/row
      //   one loop   209.5  (1.13x)    402.0  (-16%)
      //   two loops  228.4  (1.03x)    395.5  (-14%)
      //
      // The REGRESSION is robust to the implementation and the GAIN is not: hoisting the test into
      // two separately-selected loops removed the branch from the skipping body, lost most of the
      // win, and kept the loss. `RETURN r.w` is at least as common a shape as `RETURN r`, so the
      // trade is negative either way.
      //
      // This is `pull`'s toll in a new place (`pull-alignment-is-load-bearing`, items 1413-1466): a
      // memory-bound loop charges more for an added test than the skipped work returns. The ~65% of
      // `RETURN r.w` that is `propOf` + `get properties` is the reason it is this sensitive, and
      // item 1392 already closed that read as a cold-object dereference with no lever in it.
      //
      // AND THE OTHER CURE — giving this shape the FAR-DRIVEN route — IS STRUCTURALLY
      // UNREACHABLE (item 1523). The gap is bigger than item 1521 measured: one property per row,
      // far-driven against start-driven, is `RETURN x.k` 132.0 ns/row against `RETURN r.w` 339.2,
      // **2.57x**, so the ROUTE dominates rather than the thing being read. But `farDrivenHopWalk`
      // is fast for a reason that excludes an edge: it takes `n = unionCount(buckets)` from bucket
      // SIZES, calls `projectRow` ONCE per far vertex, and pushes the template plus `n - 1` spread
      // copies — it never iterates the edges at all, which is why a far-side property read is
      // nearly free (`RETURN x` 129.5 against `RETURN x.k` 132.0, a 2.5 ns difference amortized
      // over the degree).
      //
      // A projection that reads `r` needs a DISTINCT edge in each of those `n` rows, so the
      // template-and-copy collapses and the walk must iterate the bucket — which is exactly the
      // work this start-driven walk already does. The two routes are not two implementations of one
      // traversal; the fast one answers a question that does not mention the edge.
      //
      // So the 1.86x (`RETURN r` against `RETURN x`) and the 2.57x (`RETURN r.w` against
      // `RETURN x.k`) are both EXPLAINED and both without a cure on either route: trimming this
      // walk is refuted above, and fusing into the other one is impossible by construction.
      for (const edge of bucket) {
        const far: Vertex = out ? edge.to : edge.from;

        if (fl !== undefined && !matchesLabel(far, fl)) {
          continue;
        }

        binding.set(farVar, far);
        binding.set(relVar, edge);
        rows.push(projectRow(proj, binding, params, graph));
      }
    }

    return rows;
  };
};

/**
 * The REL-BOUND FILTERED hop projection: the start-driven filtered walk, binding the edge.
 *
 * Item 446 bound the edge for the UNFILTERED shape only, so a far predicate, a carried clause
 * `WHERE` or a start-reading item still declined when the rel was read. `WHERE r.w < 100 RETURN
 * b` stayed at 772 ns/row and the `spelling-probe` group added there reported it at 2.7x. This
 * closes that half.
 *
 * Three things it deliberately does NOT do, each for a reason already measured here:
 *
 *   - **No far-driven variant.** That walk hoists `projectRow` to once per far VERTEX (item
 *     167), which an item reading the edge invalidates — a far vertex's incident edges differ.
 *     Hoisting is a wrong answer here, not a faster one.
 *   - **No start-only gating.** The start-only walk evaluates the gate BEFORE touching a
 *     vertex's adjacency (item 164's order, worth 52ns against 34 a vertex), and at that point
 *     there is no edge bound for the gate to read. A start-only predicate therefore keeps
 *     `startOnly` false whenever it reads the rel, and the combination of a start-only `WHERE`
 *     with a rel-reading ITEM declines outright rather than being gated per edge.
 *   - **It keeps the far-seek decline.** `cfar` narrower than the start source by `SEEK_MARGIN`
 *     means the general path can seek the far end, and item 177 measured 89x for declining in
 *     that region. The check is per call, so the inner loop pays nothing for it.
 */
const relBoundFilteredHopWalk = (w: {
  startLabel: LabelExpr | undefined;
  typeName: string;
  out: boolean;
  farVar: string;
  relVar: string | undefined;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  farPred: CPredicate | undefined;
  /** The rel's own inline constraint, applied per EDGE through `satisfies` (item 638). */
  relPred: CPredicate | undefined;
  gate: CompiledExpr | undefined;
  startVar: string | undefined;
  startOnly: boolean;
  cfar: CNode | undefined;
}): RowsFn | null => {
  const { startLabel, typeName, out, farVar, relVar, farLabel, proj } = w;
  const { farPred, relPred, gate, startVar, startOnly, cfar } = w;

  // A START-ONLY GATE IS NOW ADMITTED, BUT ONLY WITHOUT A REL CONSTRAINT (item 1532).
  //
  // The decline cost **3.17x**: `MATCH (a:P)-[r:E]->() WHERE a.age > 5 RETURN r.w` measured
  // 1082.8 ns/row against the unfiltered 341.9, with `expand` 35.2% and `walkSegments` 8.1% — the
  // general matcher. A more selective query running three times slower is item 1437's class of bug.
  //
  // This walk iterates VERTICES, so a start-only gate has a once-per-vertex place to go — which is
  // what the note above says the start-only CLOSURE lacks for a rel-reading item. Both are true:
  // that closure cannot serve this shape, and this walk can gate it.
  //
  // `relPred` MUST BE ABSENT, and that is a correctness bound rather than caution. The raise
  // parity asks "would the general path have reached this vertex?", and `anyFarMatches` answers it
  // from the far label and far predicate ONLY — it does not apply a rel constraint. With a
  // `relPred` that rejects every edge the general path produces no row for the vertex, so a fault
  // must be SUPPRESSED, where `anyFarMatches` would say "reached" and rethrow. Admitting that
  // combination needs a rel-aware parity check; the shape measured above carries no rel
  // constraint, so this takes the half that is sound and leaves the other declining.
  const gateStart = startOnly && relPred === undefined ? startVar : undefined;

  if (startOnly && gateStart === undefined) {
    return null;
  }

  // AN ANONYMOUS REL IS ADMITTED since item 639 — `-[:E {w: $w}]->` carries a constraint with
  // no variable to bind it to, and refusing it left that spelling at 3.77x the clause form
  // (item 638 measured it and recorded it open).
  //
  // Nothing that needs the edge BOUND can reach here without a name: `itemsReadRel` and
  // `carried.needsRel` are both decided from `rel.variable`, so when it is absent neither the
  // projection nor the gate can read the edge, and only `relPred` — which `satisfies` applies
  // to the edge OBJECT — remains.
  //
  // The key is hoisted rather than branched on per edge. A `!== undefined` test inside this
  // loop is exactly what item 159 measured at 1.6x on the hot shape, and the empty string
  // cannot collide with a real binding because a GQL identifier is never empty.
  const relKey = relVar ?? '';

  return (graph, params) => {
    if (cfar !== undefined) {
      const env: EvalEnv = { binding: new Map<string, unknown>(), params, graph };
      let narrowest = Infinity;

      for (const candidate of indexCandidates(graph, cfar, env)) {
        narrowest = Math.min(narrowest, candidate.count);
      }

      if (narrowest * SEEK_MARGIN < candidateCount(graph, startLabel)) {
        return null;
      }
    }

    const rows: Row[] = [];
    const binding = new Map<string, unknown>();
    // The vacuous-far-label drop, per call (item 1409) — the rel-bound walk's filtered half needs
    // its own, because it is a separate closure from the unfiltered one above. Profiled at
    // **32.0%** of this row (`evalLabelExpr` 19.2%, `get labels` 7.7%, `matchesLabel` 5.1%).
    const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;

    for (const v of candidateVertexSource(graph, startLabel)) {
      // THE GATE BEFORE THE ADJACENCY (item 164's order, 52 ns against 34 a vertex), which is
      // why this sits above the bucket read. The CALL stays in this per-compile closure: item 159
      // measured a shared module-scope walk at 1.29x from call-site polymorphism, and a compiled
      // gate differs per query.
      if (gateStart !== undefined && gate !== undefined) {
        binding.set(gateStart, v);

        let held: boolean;

        try {
          held = asTruth(gate({ binding, params, graph })) === true;
        } catch (e) {
          // Raise parity (items 139, 142, 144, 145). `relPred` is `undefined` here — the guard
          // above requires it — so the far label and far predicate are the whole question, which
          // is exactly what `anyFarMatches` answers.
          const b = (out ? v.adjFrom : v.adjTo)?.get(typeName);

          if (
            b !== undefined &&
            anyFarMatches(graph, params, binding, b, { out, farVar, farLabel, farPred })
          ) {
            throw e;
          }

          continue;
        }

        if (!held) {
          continue;
        }
      }

      const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

      if (bucket === undefined) {
        continue;
      }

      if (startVar !== undefined) {
        binding.set(startVar, v);
      }

      for (const edge of bucket) {
        const far: Vertex = out ? edge.to : edge.from;

        if (fl !== undefined && !matchesLabel(far, fl)) {
          continue;
        }

        binding.set(farVar, far);
        // BEFORE the gate, which is the whole point: the gate may read the rel variable.
        binding.set(relKey, edge);

        // The REL gate first: it needs neither endpoint, and in the shape this was built for
        // it is the selective one. Same ordering choice as the tally's (item 637).
        if (relPred !== undefined && !satisfies(edge, relPred, binding, params, graph)) {
          continue;
        }

        if (farPred !== undefined && !satisfies(far, farPred, binding, params, graph)) {
          continue;
        }

        if (gate !== undefined && asTruth(gate({ binding, params, graph })) !== true) {
          continue;
        }

        rows.push(projectRow(proj, binding, params, graph));
      }
    }

    return rows;
  };
};

/**
 * The narrower of two edge seeds, or whichever one exists, or `undefined`.
 *
 * EXPORTED AND EXTRACTED because the choice is ANSWER-EQUIVALENT: both candidates are supersets of
 * the answer — `relSeekedHopWalk` re-applies every predicate afterwards — so picking the wider one
 * is slower and never wrong, and a mutant flipping `<=` to `>=` passed all 2,840 tests. That is
 * `perf-gate-needs-its-own-test` exactly: extract the arithmetic as a pure function and unit-test
 * it, because no result can.
 *
 * Both sets come from the same edge index, so comparing sizes is comparing like with like.
 */
export const narrowerSeed = (
  a: ReadonlySet<Edge> | undefined,
  b: ReadonlySet<Edge> | undefined,
): ReadonlySet<Edge> | undefined => {
  if (a === undefined) {
    return b;
  }

  if (b === undefined) {
    return a;
  }

  return a.size <= b.size ? a : b;
};

/**
 * The EDGE-DRIVEN twin of {@link relBoundFilteredHopWalk}: when a declared edge index can answer
 * the rel's own equality, drive from the SEEDED EDGES rather than from every vertex's adjacency
 * (item 1038).
 *
 * Item 1035 gave the COUNT walks this seed through `tallyEdges`; this path had none, and item 1037
 * priced the consequence at 130-180x. Three rounds, 100,000 edges, one `amount` = 0.1%:
 *
 * ```text
 *   E().has('amount',500).values('amount')      0.061  0.049  0.055 ms   <- the ceiling
 *   MATCH ()-[e:PAID {amount: 500}]->() RETURN  7.198  7.871  8.723
 *   MATCH ()-[e:PAID]->() WHERE e.amount = 500  9.952  7.613  9.065
 *   the same clause on a value NO edge carries  6.718  5.846  7.785      <- 0 rows
 * ```
 *
 * **The zero-row arm is why this is a seed and not a cheaper filter.** With nothing to return the
 * walk still cost 5.8-7.8 ms, so ~6-7 of those ms are invariant to the row count: 100,000 edges
 * visited to produce 100 rows. Row construction is the remaining ~1-2.
 *
 * BOTH SPELLINGS OR NEITHER. `relPred` (the INLINE constraint) and `relLifted` (the lifted clause
 * `WHERE`, the projection's twin of item 1034's lift) are both offered to `edgeSeek`. Seeding only
 * one would take it to ~0.06 ms and leave the other at ~8 — converting a gap SHARED by two
 * spellings into a gap BETWEEN them, which is the defect class CLAUDE.md names. Item 1037 measured
 * the two as overlapping (7.198-8.723 against 7.613-9.952), so there is no already-fast side to
 * copy either.
 *
 * ROW ORDER CHANGES, AND THAT IS SOUND. The vertex-driven walk emits in vertex-creation order and
 * this one in index order. Row order without `ORDER BY` is unspecified — the differential fuzzer
 * compares row MULTISETS for exactly this reason, and `sorted()` wraps any caller that asked for
 * an order.
 *
 * ITS OWN CLOSURE, not a branch in the twin. Items 159 and 1033 each measured what a branch in one
 * of these inner loops costs: 1.6x on the hot unfiltered shape, and ~2x on three unrelated
 * controls. The twin is left byte-for-byte unchanged and acts as the control for this change.
 */
const relSeekedHopWalk = (w: {
  startLabel: LabelExpr | undefined;
  typeName: string;
  out: boolean;
  farVar: string;
  relVar: string | undefined;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  farPred: CPredicate | undefined;
  relPred: CPredicate | undefined;
  relLifted: CPredicate | undefined;
  gate: CompiledExpr | undefined;
  startVar: string | undefined;
  startOnly: boolean;
  /** The SCANNING twin, to delegate to when the index declines the seed.
   *
   *  Not a `return null`: a runtime `null` from a {@link RowsFn} hands the query to the GENERAL
   *  row pipeline, so declining that way would turn an unselective indexed key — the case
   *  `edgeSeek`'s margin exists to refuse — into a pessimization against the very walk this is an
   *  alternative to. Delegating keeps the decline free. */
  fallback: RowsFn | null;
}): RowsFn | null => {
  const { startLabel, typeName, out, farVar, relVar, farLabel, proj } = w;
  const { farPred, relPred, relLifted, gate, startVar, startOnly, fallback } = w;

  if (startOnly) {
    return null;
  }

  // Nothing to seed from. Decided per COMPILE, so the twin pays nothing for this rung existing.
  if (relPred === undefined && relLifted === undefined) {
    return null;
  }

  // Hoisted for the twin's reason (item 159): a `!== undefined` test in the loop is what that
  // item measured at 1.6x, and a GQL identifier is never empty so the sentinel cannot collide.
  const relKey = relVar ?? '';

  return (graph, params) => {
    const binding = new Map<string, unknown>();
    const env: EvalEnv = { binding, params, graph };
    // ONE type here, always: this walk is reached only through a named `typeName`, where
    // `tallyEdges` can be handed a list. So the type residual below is a single comparison.
    const seeded = edgeSeek(graph, undefined, relPred, [typeName], env);
    const lifted = edgeSeek(graph, undefined, relLifted, [typeName], env);
    const best = narrowerSeed(seeded, lifted);

    // The index declined (no indexed key, or a seek wider than `TALLY_SEEK_MARGIN` allows), so
    // the scanning twin answers — see `fallback` above for why this is not a `return null`.
    if (best === undefined) {
      return fallback === null ? null : fallback(graph, params);
    }

    const rows: Row[] = [];

    for (const edge of best) {
      // The index bucket is keyed by the PROPERTY and knows nothing about the label, so the type
      // is re-applied — the same residual `edgesOfTypesIn` applies on the count side.
      if (!edge.labels.has(typeName)) {
        continue;
      }

      const near: Vertex = out ? edge.from : edge.to;
      const far: Vertex = out ? edge.to : edge.from;

      // Both endpoint labels, which the vertex-driven twin gets for free from its source: it
      // walks the start label's bucket, so only the FAR label needs a check there.
      if (startLabel !== undefined && !matchesLabel(near, startLabel)) {
        continue;
      }

      if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
        continue;
      }

      if (startVar !== undefined) {
        binding.set(startVar, near);
      }

      binding.set(farVar, far);
      // BEFORE the gate, which may read the rel variable — the twin's ordering, for its reason.
      binding.set(relKey, edge);

      // Every predicate is RE-APPLIED. A seed is a superset: the index answers one equality and
      // the rest of the constraint is still outstanding, so dropping any of these would be a
      // wrong answer rather than a faster one.
      if (relPred !== undefined && !satisfies(edge, relPred, binding, params, graph)) {
        continue;
      }

      if (farPred !== undefined && !satisfies(far, farPred, binding, params, graph)) {
        continue;
      }

      if (gate !== undefined && asTruth(gate(env)) !== true) {
        continue;
      }

      rows.push(projectRow(proj, binding, params, graph));
    }

    return rows;
  };
};

/**
 * The REL-BOUND route: the three walks that bind the edge, in cost order.
 *
 * Split out of `detectHopProjection` for the reason several other guards in this file are — item
 * 1038's seeded rung took that function to a complexity of 38 against a limit of 35, the same wall
 * `relVariableHidden` and `hopPredicates` were extracted at. It decides a route ONCE PER COMPILE,
 * where the walk it selects runs once per edge, so the extra frame is free.
 */
const relBoundRoute = (r: {
  startLabel: LabelExpr | undefined;
  typeName: string;
  out: boolean;
  farVar: string;
  relVar: string | undefined;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  farPred: CPredicate | undefined;
  relPred: CPredicate | undefined;
  gate: CompiledExpr | undefined;
  clauseWhere: Expr | undefined;
  startVar: string | undefined;
  startOnly: boolean;
  needsStart: boolean;
  cfar: CNode | undefined;
  /** Does the query carry an `ORDER BY` this path will sort on the way out?
   *
   *  It decides whether the SEEDED walk may be used, and the reason is the one `hopOrderPlan`
   *  gives for refusing the far-driven walk under a sort: `Array.prototype.sort` is STABLE, so a
   *  sort pins the sorted order and leaves TIES on arrival order — and tie order is observable
   *  between the engines (item 605 measured TS and native agreeing exactly over a fixture with 20
   *  ties per group, on every hop spelling). The seeded walk arrives in INDEX order, so sorting
   *  its rows would reorder ties away from native: a divergence no timing shows and one a
   *  differential fuzzer comparing multisets cannot see. */
  sortedQuery: boolean;
}): RowsFn | null => {
  const { startLabel, typeName, out, farVar, relVar, farLabel, proj, farPred } = r;
  const { relPred, gate, clauseWhere, startVar, startOnly, needsStart, cfar } = r;
  const { sortedQuery } = r;
  const bound = needsStart ? startVar : undefined;
  const unfiltered =
    farPred === undefined && gate === undefined && !needsStart && relPred === undefined;
  // THE PROJECTION'S TWIN OF ITEM 1034's REL LIFT. `gate` is a compiled expression with nothing an
  // index can seek, so without this the CLAUSE spelling could never seed while its inline twin
  // could — see the seeded walk on why that is worse than neither seeding.
  const relLifted =
    clauseWhere === undefined
      ? undefined
      : liftedOwnPred(clauseWhere, freePredicateVars(clauseWhere), relVar);
  // Built ONCE and used twice — as the seeded walk's runtime fallback and as the route taken when
  // nothing is seedable at all — so a compile never holds two copies of this closure.
  const scanning = relBoundFilteredHopWalk({
    startLabel,
    typeName,
    out,
    farVar,
    relVar,
    farLabel,
    proj,
    farPred,
    relPred,
    gate,
    startVar: bound,
    startOnly,
    cfar,
  });

  return (
    relBoundHopWalk({
      startLabel,
      typeName,
      out,
      farVar,
      relVar,
      farLabel,
      proj,
      unfiltered,
    }) ??
    // THE SEEDED WALK BEFORE THE SCANNING ONE (item 1038). It declines per compile when neither rel
    // predicate offers an indexed equality, and delegates per call when the index declines the
    // seed, so the twin takes the query unchanged in both cases. Under an `ORDER BY` it is skipped
    // outright — see `sortedQuery`.
    (sortedQuery
      ? null
      : relSeekedHopWalk({
          startLabel,
          typeName,
          out,
          farVar,
          relVar,
          farLabel,
          proj,
          farPred,
          relPred,
          relLifted,
          gate,
          startVar: bound,
          startOnly,
          fallback: scanning,
        })) ??
    scanning
  );
};

/**
 * Is the hop's relationship variable mentioned somewhere this path cannot SEE?
 *
 * Item 444 declined every mention of the rel variable. Item 446 serves a mention instead, by
 * binding the edge — but only a mention `freePredicateVars` can report, because that is what
 * `projectedEndsOnly` and `carriedWhere` decide with. The one construct it cannot report is a
 * SUBQUERY: it adds an inner pattern's own binding names to its bound set, so an inner
 * `-[r:T]->` CORRELATING on an already-bound `r` is indistinguishable from one binding `r`
 * freshly, and neither is reported free. That is the wrong answer item 444 found —
 * `MATCH (p:U)-[r:T]->(q) RETURN COUNT { MATCH (p)-[r:T]->(z) }` must be 1 per row, not `p`'s
 * degree.
 *
 * So a mention is HIDDEN when a subquery is present, and the pair of checks is deliberately
 * asymmetric: `mentionsName` is over-broad (it compares every string, so a literal `'r'`
 * counts) and `hasSubquery` is over-broad too, and both err toward declining. With no
 * subquery anywhere, `freePredicateVars` is complete over this fragment and every read of the
 * rel variable is visible, which is the condition item 446's binding relies on.
 *
 * Split out of `detectHopProjection` to keep it under the complexity gate, which the inline
 * form pushed to 36 against a limit of 35 — the same split several other guards in this file
 * have, and for the same reason.
 */
const relVariableHidden = (
  relVar: string | undefined,
  projection: Projection,
  where: Expr | undefined,
): boolean =>
  relVar !== undefined &&
  (mentionsName(projection, relVar) || mentionsName(where, relVar)) &&
  (hasSubquery(projection) || hasSubquery(where));

/**
 * `MATCH (a:L) OPTIONAL MATCH (a)-[:T]->(x) RETURN …` — the left-outer hop's PROJECTION.
 *
 * One row per match, or ONE null-filled row for an anchor with none. Item 510 gave the count
 * its rung; the projection had none either, and every detector refuses `optional` on its first
 * check, so it fell to the general row pipeline at 848ns a row against the non-optional
 * two-clause spelling's 169 once item 507 fused that one (audit item 511). Native pays ~1.15x
 * for the same shape, so the gap is entirely the missing rung.
 *
 * The walk is start-driven by construction — the null-fill is per ANCHOR, so the anchors have
 * to be the outer loop — which also means the row ORDER is the anchor bucket's, exactly as the
 * non-optional rung's is. Row order without `ORDER BY` is unspecified.
 *
 * Narrow on purpose, and each refusal is a position this walk cannot answer:
 *
 *   - an aggregate, `DISTINCT`, `GROUP BY`, `HAVING` or `ORDER BY` in the projection — this
 *     emits rows, it does not fold or reorder them;
 *   - `SKIP`/`LIMIT`, which the general path pages correctly and this would have to re-derive;
 *   - a clause `WHERE` on either side, a rel VARIABLE, `both`, inline properties, or a
 *     constrained anchor — the same list item 510's count rung refuses, for the same reasons.
 */
/** The anchor-and-optional-hop shape `detectOptionalHopProjection` walks, or `null`. */
/**
 * Does the RETURN clause read this name? — item 1850.
 *
 * THE RETURN IS THE ONLY POSSIBLE READER HERE, and that is a property of `optionalHopShape`'s
 * other refusals rather than an assumption: both clauses' `WHERE`s are refused outright
 * (`m.where !== undefined`, `om.where !== undefined`), and `plainRowProjection` refuses a `star`
 * projection, which would bind every name in scope. So nothing but these expressions can mention
 * the edge variable.
 *
 * A SUBQUERY ANYWHERE REFUSES, because `freePredicateVars` does not see inside one — the same
 * guard `nameIsUnread` makes in `rewrites.ts`, restated here rather than imported because that
 * module imports THIS one and the cycle is the larger cost.
 *
 * THE SORT KEYS ARE SEARCHED AND THAT IS UNREACHABLE TODAY — a mutant removing them SURVIVES
 * (item 1850), and the reason is worth stating so the line is not later read as load-bearing or
 * deleted as dead. Two gates get there first: the unordered rung refuses any `orderBy` at all
 * (`plainRowProjection`), and the ordered one (item 1849) refuses a sort key that does not name an
 * OUTPUT COLUMN — so `ORDER BY e.w` is already declined by `outputColumnSorts`, and a key that
 * DOES name an output column is reachable through `projection.items`, which is searched above.
 * The line stays because it costs nothing and the day either gate relaxes it becomes the guard
 * that matters; `groupBy`/`having` are included for the same reason.
 */
const returnReadsName = (ret: Extract<Clause, { kind: 'return' }>, name: string): boolean => {
  const { projection } = ret;
  const exprs: Expr[] = [
    ...projection.items.map((it) => it.expr),
    ...(projection.orderBy ?? []).map((o) => o.expr),
    ...(projection.groupBy ?? []),
    ...(projection.having === undefined ? [] : [projection.having]),
  ];

  if (exprs.some(hasSubquery)) {
    return true;
  }

  return exprs.some((e) => freePredicateVars(e).has(name));
};

const optionalHopShape = (
  m: Clause,
  om: Clause,
  ret: Extract<Clause, { kind: 'return' }>,
): {
  startVar: string;
  startLabel: LabelExpr | undefined;
  farVar: string;
  farLabel: LabelExpr | undefined;
  types: string[] | undefined;
  out: boolean;
} | null => {
  if (
    m.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    om.kind !== 'match' ||
    !om.optional ||
    /**
     * THE *OPTIONAL* CLAUSE'S OWN `WHERE` STAYS REFUSED, and it is not the same question as the
     * anchor's. A `WHERE` on the OPTIONAL MATCH filters the HOP, and a hop filtered to nothing must
     * still leave its anchor with a NULL row — so it changes what `matched` means, not merely which
     * starts are considered. The ANCHOR's `WHERE` (item 1851) only narrows the starts, which is
     * exactly what the loop below already does one vertex at a time.
     */
    om.where !== undefined ||
    om.patterns.length !== 1
  ) {
    return null;
  }

  const [anchor] = m.patterns;
  const startVar = anchor.start.variable;

  if (
    anchor.segments.length !== 0 ||
    anchor.pathVar !== undefined ||
    startVar === undefined
    // INLINE PROPERTIES AND A NODE `WHERE` ON THE ANCHOR ARE NO LONGER REFUSED (item 1851):
    // both compile into the node's `pred`, which the walk now tests. See the detector.
  ) {
    return null;
  }

  const [hop] = om.patterns;
  const [far] = hop.segments;

  if (hop.pathVar !== undefined || hop.segments.length !== 1 || far === undefined) {
    return null;
  }

  const { rel, node } = far;
  const farVar = node.variable;
  const types = relTypeNames(rel.label);

  if (
    hop.start.variable !== startVar ||
    /**
     * AN UNREAD EDGE VARIABLE IS ADMITTED SINCE ITEM 1850, where it used to refuse outright.
     * Naming an edge nothing reads cost **9.4x for IDENTICAL rows** — 57.6 ms against 6.1, 80,000
     * rows either way — because the binding alone dropped this rung. `dropUnreadEdgeVar` does not
     * reach it: that pass requires a QUANTIFIED segment and only scans the FIRST clause, and this
     * binding is unquantified on the second. Widening the pass instead was tried and REVERTED — it
     * broke the "name a rel variable to force the general matcher" device that six other test
     * files use as their oracle, which would have silently made those comparisons vacuous.
     */
    (rel.variable !== undefined && returnReadsName(ret, rel.variable)) ||
    rel.direction === 'both' ||
    rel.properties !== undefined ||
    rel.where !== undefined ||
    rel.quantifier !== undefined ||
    farVar === undefined ||
    farVar === startVar ||
    (node.properties !== undefined && node.properties.length > 0) ||
    node.where !== undefined ||
    types === null
  ) {
    return null;
  }

  return {
    startVar,
    startLabel: anchor.start.label,
    farVar,
    farLabel: node.label,
    types,
    out: rel.direction === 'out',
  };
};

/**
 * Is this projection exactly ONE property read off the FAR variable — `RETURN b.n AS n` — so the
 * walk can build its row with a direct read instead of the generic `projectRow` (item 1636)?
 *
 * THE AST, NOT THE COMPILED ITEM. `CReturnItem.fn` is an opaque `CompiledExpr`; the AST's
 * `{ kind: 'prop', variable, key }` is inspectable. The ROW KEY still comes from the COMPILED item's
 * `name`, which is where the alias rule already lives — re-deriving "alias ?? the source text" here
 * is how the two spellings drift apart.
 *
 * EXPORTED FOR ITS OWN TEST. A route choice is ANSWER-EQUIVALENT, so a mutant that makes this
 * decline everything — or admits a shape it should refuse — passes every differential test by
 * construction. Four of ten mutants survived the differential file for exactly that reason; the unit
 * test on this function is the only instrument that can fail on them. Same remedy as items
 * 1630/1631.
 *
 * PRICED AT 41.5% OF THE ROW, and that figure is itself a correction. Item 1447 built this,
 * reached it, measured ~0% and reverted; its probe recorded 18.9% available. Item 1635 found the
 * whole arc had been measured at `FANOUT=1` — one edge per node — and at `FANOUT=5` the two arms the
 * split rests on swap order: the projection half is 215.1 ns of a 518.7 ns row.
 */
export const farPropRow = (
  astProj: Projection,
  proj: CProjection,
  farVar: string,
): { readonly rowKey: string; readonly key: string } | undefined => {
  if (!plainRowProjection(astProj) || astProj.items.length !== 1 || proj.items.length !== 1) {
    return undefined;
  }

  const [item] = astProj.items;
  const [citem] = proj.items;

  if (item.expr.kind !== 'prop' || item.expr.variable !== farVar || citem.isAgg) {
    return undefined;
  }

  return { rowKey: citem.name, key: item.expr.key };
};

export const detectOptionalHopProjection = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  if (clauses.length !== 3) {
    return null;
  }

  const [m, om, ret] = clauses;
  const [cm, , cret] = compiled;

  if (cret?.kind !== 'return' || cret.projection.aggregating || ret.kind !== 'return') {
    return null;
  }

  /**
   * THE ANCHOR PREDICATE — item 1851.
   *
   * `MATCH (a:T) WHERE <pred> OPTIONAL MATCH …` used to decline this rung outright, costing
   * **8.3x for IDENTICAL rows**: 47.4 ms against 5.7, 80,000 rows either way, measured with
   * `WHERE true` so the two spellings ask exactly the same question.
   *
   * IT IS READ OFF THE COMPILED *NODE*, NOT THE CLAUSE, and the first attempt at this got it
   * wrong: `item 285`'s `pushWhereIntoNode` moves a conjunct reading exactly one of the clause's
   * own pattern variables INTO that node, so the compiled clause's `where` is `undefined` while the
   * AST's is not. Gating on `cm.where` therefore refused every shape it was meant to admit — and
   * the whole suite stayed green, because declining is answer-equivalent. The route probe is what
   * showed it.
   *
   * Reading the node also closes the INLINE spelling (`MATCH (a:T {n: 2}) OPTIONAL MATCH …`) with
   * the same code, since `pred` is where both end up.
   *
   * IT IS SOUND BECAUSE OF *WHERE* IT RUNS. At this point the general path has bound the anchor
   * variable and nothing else — the far variable is bound by the OPTIONAL clause that follows — so
   * testing the anchor against a binding holding only the anchor is the same evaluation the
   * general path makes, in the same place. No restriction on the predicate's CONTENT is needed.
   */
  /**
   * NO `start.properties` TEST, AND THAT IS MEASURED RATHER THAN ASSUMED. `liftStartProps` runs
   * BEFORE the detectors, so `MATCH (a:T {k: 1})` arrives here with `m.where` set and
   * `start.properties` already gone — a props check is unreachable, and a mutant deleting one
   * SURVIVED (item 1851). A node-level `WHERE` (`MATCH (a:T WHERE a.k = 1)`) is NOT lifted and
   * does still arrive on the node, so that test is live and has its own case.
   */
  const anchorPattern = m.kind === 'match' ? m.patterns[0] : undefined;
  const anchorFiltered =
    m.kind === 'match' && (m.where !== undefined || anchorPattern?.start.where !== undefined);
  const cAnchor = cm?.kind === 'match' ? cm.patterns[0]?.start : undefined;

  // A filtered anchor with no compiled node to test it with would silently DROP the filter.
  if (anchorFiltered && cAnchor === undefined) {
    return null;
  }

  const shape = optionalHopShape(m, om, ret);

  if (shape === null || !plainRowProjection(ret.projection)) {
    return null;
  }

  const { startVar, startLabel, farVar, farLabel, types, out } = shape;

  return (graph, params) => {
    const rows: Row[] = [];
    const binding = new Map<string, unknown>();
    // The vacuous-far-label drop, per call (item 1410). The OPTIONAL-MATCH hop is its own detector,
    // so the drop every walk in this file has had since item 1066 never reached it: a windowed
    // profile of `MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:P) RETURN b.n` put `evalLabelExpr` at
    // 14.0%, `get labels` 7.7% and `matchesLabel` 3.4% — **25.1% on a label that rejects nothing**.
    //
    // It is also the one place where dropping a vacuous label cannot change `matched`, and so
    // cannot change which starts get a NULL row — a vacuous label rejects nothing by definition, so
    // every edge that set `matched` still sets it. That is worth stating because this walk's output
    // depends on the far test in a way the others' does not.
    const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;

    // Item 2828: SEEK a filtered anchor (a scan was 2.4-2.8 ms for one indexed anchor); seeds skip the label bucket.
    const seeded =
      anchorFiltered && cAnchor ? seekedSeeds(graph, cAnchor, new Map(), params) : undefined;

    for (const v of seeded?.filter((x) => matchesLabel(x, startLabel)) ??
      candidateVertexSource(graph, startLabel)) {
      binding.set(startVar, v);

      /**
       * A REJECTED ANCHOR EMITS NOTHING AT ALL, not a NULL-filled row. The `OPTIONAL` applies to
       * the HOP, not to the anchor: a start the predicate rejects is not a match in the first
       * place, so it gets no row of any kind.
       *
       * THE LABEL IS PASSED AS `undefined` because `candidateVertexSource` has already filtered
       * by it — `matchNodeLabelled` exists for exactly this, and re-testing would pay for the label
       * twice on every anchor.
       *
       * AND THE WHOLE CHECK IS BEHIND `anchorFiltered`, settled at COMPILE time, so a query with
       * no anchor predicate runs the loop it ran before: `executor-edits-perturb` records a new
       * branch in a hot walk costing unrelated rows up to 16%.
       */
      if (
        anchorFiltered &&
        cAnchor !== undefined &&
        matchNodeLabelled(binding, cAnchor, v, params, graph, undefined) === null
      ) {
        continue;
      }

      let matched = false;

      for (const edge of edgesOfTypes(out ? v.adjFrom : v.adjTo, types)) {
        const landed = out ? edge.to : edge.from;

        if (fl !== undefined && !matchesLabel(landed, fl)) {
          continue;
        }

        matched = true;
        binding.set(farVar, landed);
        rows.push(projectRow(cret.projection, binding, params, graph));
      }

      if (!matched) {
        // The whole difference from the non-optional rung: the anchor survives with the
        // landing variable NULL.
        binding.set(farVar, null);
        rows.push(projectRow(cret.projection, binding, params, graph));
      }
    }

    return rows;
  };
};

/**
 * `MATCH <anchor> OPTIONAL MATCH <hop> RETURN <items> ORDER BY <output columns>` — item 1849.
 *
 * THE THIRD MODIFIER CLIFF FOUND ON THIS RUNG, and the largest. `detectOptionalHopProjection`
 * gates on `plainRowProjection`, which refuses an `orderBy`, so adding an `ORDER BY` to an
 * OPTIONAL hop dropped it to the general matcher: **2081 ns a row against the unordered shape's
 * 111 — 18.7x**, at 20,000 vertices. The two siblings are measured and recorded as still open: an
 * edge VARIABLE (`-[e:E]->` reading `e.w`) costs 1045 ns a row and an outer clause `WHERE` 1028,
 * both ~9.4x, and neither is a sort problem.
 *
 * IT REUSES THE BASE DETECTOR'S WHOLE GATE by handing it the same clauses with the sort
 * stripped — item 1827's trick, now at its third call site. Restating the gate here would be a
 * second place for the two to disagree about which shapes are admissible, and that disagreement
 * would be a wrong ROUTE rather than a wrong answer, so nothing would fail loudly.
 *
 * SORTING IS SOUND ON TOP OF THIS WALK and that is not inherited from the chain case. Row order
 * is unspecified (item 198), so the rung may emit in its own order and be sorted afterwards — but
 * only because `outputColumnSorts` refuses a sort key that does not name an OUTPUT COLUMN, and
 * because the window is refused outright above. With a `SKIP`/`LIMIT` the order would decide WHICH
 * rows survive, and the OPTIONAL walk's NULL-filled rows make that especially visible.
 *
 * TWO MUTANTS SURVIVE HERE AND BOTH ARE DEFENSIVE, recorded so the zeroes are not later read as
 * load-bearing (item 1849's mutation run):
 *
 *   - stripping the sort from the COMPILED clause as well as the AST one. The base detector reads
 *     the compiled clause only for `projection.aggregating`, so the compiled strip changes nothing
 *     HERE. It is kept because it mirrors the chain and hop-2 call sites exactly — one trick, one
 *     shape — and because a base detector that later consulted the compiled `orderBy` would
 *     otherwise decline silently.
 *   - the shared `withoutSortOrWindow` dropping its window clearing. Unreachable from this rung,
 *     because a window is refused above before the strip is ever called.
 *
 * A mutant that survives for a stated reason is a different thing from one nobody tried.
 */
export const detectOptionalOrderedProjection = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  if (clauses.length !== 3) {
    return null;
  }

  const [, , ret] = clauses;

  if (ret.kind !== 'return') {
    return null;
  }

  const { projection } = ret;

  /**
   * A WINDOW IS NO LONGER REFUSED HERE (item 1852) — `outputColumnSorts` decides it instead.
   *
   * The refusal was mine at items 1827/1849 and the reasoning was "with a `SKIP`/`LIMIT` the order
   * decides WHICH rows survive". That is true and it is NOT a reason to refuse here: the sort is by
   * OUTPUT COLUMNS and the window is applied to the sorted result, and `detectNodeProjection` and
   * `detectHopProjection` have shipped exactly this behaviour at depth 0 and 1 since items 1062 and
   * 701. Refusing it only at depth 2 and up made a `LIMIT` cost **10.1x the same query without
   * one** — and 8x the FULL SORT it is a prefix of, which is the giveaway that nothing about the
   * work justified it.
   *
   * `outputColumnSorts` carries the real conditions, unchanged: a window rides a sort only when no
   * projected item can FAULT (item 610 — the general path projects only the survivors, so an item
   * that raises on a discarded row never raises there), and a PARAMETERISED window declines because
   * the value lives in `params` while this decision is cached across bindings. `sortRowsByColumns`
   * then applies `skip`/`limit` itself, including item 701's bounded top-k heap.
   */
  /*
   * CONDITIONALLY REDUNDANT AND KEPT (item 2470) — the third member of this family to get the same
   * verdict, after `chain-projection.ts` at 2468 and `hop2-projection.ts` at 2469. Dropped, it moves
   * no verdict: `outputColumnSorts` below has no sort to resolve and refuses. Kept as the early exit,
   * so an ordered-projection detector declines on a stated precondition rather than downstream.
   */
  if ((projection.orderBy?.length ?? 0) === 0) {
    return null;
  }

  const cols = projection.items.map((item, i) => item.alias ?? `__col${i}`);
  const plan = outputColumnSorts(ret, cols);

  // `undefined` is "no sort" (impossible here, the orderBy is non-empty) and `null` is a DECLINE:
  // a key that does not name an output column cannot be answered by sorting the rung's rows.
  if (plan === undefined || plan === null) {
    return null;
  }

  return sortedRows(
    detectOptionalHopProjection(
      clauses.map((c, i) => (i === 2 ? withoutSortOrWindow(c) : c)),
      compiled.map((c, i) => (i === 2 ? withoutSortOrWindow(c) : c)),
    ),
    plan,
  );
};

export const detectHopProjection = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  /**
   * Force the START-driven walk even where the far-driven one would be chosen (item 551).
   *
   * The two walks visit rows in DIFFERENT orders, which item 419 records as the reason only an
   * order-independent aggregate may ride this walk. Measured on an 8-edge fixture with crossed
   * edges and NO start label, so the far-driven walk fits:
   *
   * ```text
   *   MATCH (a)-[:K]->(b) RETURN b.age AS k   ts [0,0,1,2,2,3,4,5]   native [5,2,3,4,0,0,2,1]
   * ```
   *
   * Row order without an `ORDER BY` is unspecified (item 198), so that is legal for a PROJECTION
   * — but a `collect` folds in that order and the order IS its answer. With a non-vacuous start
   * label the same query reads `[5,2,3,4,0,0,2,1]` in both engines, which is what says the
   * start-driven walk's order is the general path's. So an order-sensitive fold may ride THIS
   * walk, and only this one.
   */
  forceStartDriven = false,
): RowsFn | null => {
  if (clauses.length !== 2) {
    return null;
  }

  const [m, ret] = clauses;
  const [, cret] = compiled;

  if (
    m.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    ret.kind !== 'return' ||
    cret.kind !== 'return'
  ) {
    return null;
  }

  const [cm] = compiled;

  if (cm.kind !== 'match') {
    return null;
  }

  const [pattern] = m.patterns;

  // No path variable: `p = (a)-[:T]->(x)` has to build a Path per row.
  if (pattern.pathVar !== undefined || pattern.segments.length !== 1) {
    return null;
  }

  const { start } = pattern;
  const [seg] = pattern.segments;
  const { rel, node } = seg;

  // `both` would visit a self-loop from both ends, and a quantifier needs the general
  // matcher.
  //
  // A NAMED but UNMENTIONED relationship is admitted (audit item 444). This check was here and
  // documented as "defensive, not load-bearing" — and defensive cost 3.7x: `MATCH (a:P)-[e:E]->(b)
  // RETURN count(b.k)` measured 4.6ms against 1.25ms for the identical query spelled `-[:E]->`,
  // over 20,000 nodes and 40,000 edges, isolated one case per process. `-[e:E]->` and `-[:E]->`
  // are the SAME question when `e` is unread, which makes that an equivalent-spelling gap of the
  // exact kind this repo exists to close.
  //
  // But the guard WAS load-bearing, and not for the reason its own comment gave. Removing it
  // outright broke `a REL VARIABLE bound OUTSIDE correlates on that edge, not the degree`:
  // `MATCH (p:U)-[r:T]->(q) RETURN COUNT { MATCH (p)-[r:T]->(z) }` must answer 1 — that one
  // edge — and answered 2, `p`'s degree. The claim that "the projection guard rejects any item
  // that reads a name other than the far variable" is false for a SUBQUERY: `freePredicateVars`
  // descends into one, but it adds the inner pattern's own binding names to its bound set first,
  // so an inner `-[r:T]->` that CORRELATES on an already-bound `r` is indistinguishable from one
  // that binds `r` freshly, and neither is reported free. So `projectedEndsOnly` saw an item
  // reading neither endpoint and admitted it. That is the second comment in this file to be
  // refuted by running the thing it described (item 420 was the first).
  //
  // So the rel variable's name must not be MENTIONED anywhere in the two places that could
  // observe it — the RETURN projection and the clause `WHERE`. Of those two, mutation shows
  // only the PROJECTION half has teeth: dropping it fails two tests, while dropping the
  // `m.where` half changes no answer, and still changes none with `carriedWhere`'s
  // neither-endpoint refusal ALSO removed. What actually refuses a subquery `WHERE` on this
  // path is `rowLocal`, whose own comment says the arms it exists to refuse are the subquery
  // ones. The clause stays anyway, and this paragraph is the reason: the projection half proves
  // a free-variable analysis cannot see this correlation, so a later relaxation of `rowLocal`
  // — wanting subquery `WHERE`s on the fast path is a reasonable thing to want — would reopen
  // exactly the hole this item found. Defence in depth, named as such instead of described as
  // the guard, which is the mistake the paragraph above is about.
  //
  // `mentionsName` is a generic
  // structural walk for exactly the reason `hasSubquery` in the executor is one: `Expr` is a
  // wide union and a walk enumerating its arms would answer "not mentioned" for any arm added
  // later, which is the unsafe direction. It compares every string in the AST, so an unrelated
  // string literal `'e'` also declines — a false decline costs a fast path and nothing else.
  //
  // What remains inert about an unmentioned `e` is that every OTHER way of reading it is refused
  // by name already: `plainRel` rejects a rel with inline properties, an inline `WHERE` or a
  // quantifier; `projectedEndsOnly` rejects a projected item naming anything but the two
  // endpoints; `carriedWhere` rejects a clause `WHERE` that does. So `count(e.w)` still declines
  // — correctly, since the walk never binds an edge. The path VARIABLE check above stays: a
  // `pathVar` has to build a `Path` per row whether or not it is projected.
  //
  // A path MODE (`SIMPLE`/`ACYCLIC`/`WALK`/`TRAIL`) is deliberately NOT rejected: this
  // engine applies those restrictors per repetition, so on a single non-quantified hop they
  // are no-ops — measured against the general path including the `ACYCLIC`-with-a-self-loop
  // case, which is the one that could have differed. A path SELECTOR (`ANY SHORTEST`) raises
  // on a non-var-length pattern in both paths.
  // `both` is admitted ONLY by `undirectedHopWalk` below, and only for the simplest shape. It
  // is refused here for every other path because each of them indexes ONE of
  // `edgesFromByLabel` / `edgesToByLabel` through a captured `out: boolean`.
  // A rel's inline constraint is CARRIED (item 638), not refused — see `closedRelPred`. Only
  // the edge-bound walk can apply it, which is forced below; every other walk here refuses it.
  const relPred = closedRelPred(rel);

  if (relPred === null) {
    return null;
  }

  if (relVariableHidden(rel.variable, ret.projection, m.where)) {
    return null;
  }

  if (!plainNode(start)) {
    return null;
  }

  const ends = hopEnds(rel, node, start);

  if (ends === null) {
    return null;
  }

  const { types, typeName, farVar, startLabel, startVarName } = ends;
  const proj: CProjection = cret.projection;

  if (!projectionIsStreamable(proj)) {
    return null;
  }

  // A projected item may read EITHER endpoint. Reading the far end alone keeps the binding at
  // one entry; reading the start has it bound once per outer vertex, which is what that guard's
  // own comment said would be needed and cheap. A name that is neither still declines, which is
  // the safety that matters — `freePredicateVars` cannot tell a name it does not recognize from
  // one it does, and the REL variable is already refused above.
  //
  // Refusing the start cost 3.5-4.7x on four shapes, including the very ordinary unfiltered
  // `MATCH (u:L)-[:E]->(v) RETURN u.name`: 20.0ms against 5.7ms for the same query projecting
  // `v.name` instead, with no semantic difference between them (audit item 160).
  const projected = projectedEndsOnly(ret.projection.items, farVar, startVarName, rel.variable);

  // THE ORDER DECISION is extracted into `hopOrderPlan` — `detectHopProjection` sits at the
  // complexity cap and this file's own precedent is to extract rather than grow it
  // (`projectionIsStreamable` says the same). Its decline shares this return with `projected`'s
  // for the same reason: one statement instead of two.
  const plainOrder = hopOrderPlan(ret, proj, forceStartDriven);

  if (projected === null) {
    return null;
  }

  // THE DEFERRED ARM is asked only once the plain one has refused, and it re-makes every decline
  // the plain one would (item 1063). It needs `projected` — which endpoints the real items read —
  // so it is resolved here rather than inside `hopOrderPlan`.
  const order =
    plainOrder ??
    deferredHopOrder({
      proj,
      farVar,
      startVar: startVarName,
      relVar: rel.variable,
      readsStart: projected.readsStart,
      readsRel: projected.readsRel,
    });

  if (order === null) {
    return null;
  }

  const { sorted, startDriven: startDrivenForOrder } = order;
  // The projection the WALK builds rows from: the real one, or the deferred arm's reduced copy.
  const walkProj = order.walkProj ?? proj;

  /*
   * **THESE THREE FLAGS DESCRIBE THE PROJECTION THE WALK BUILDS, WHICH IS `walkProj` — AND
   * DERIVING THEM FROM `projected` WAS A WRONG ANSWER (item 1903).** `projected` analyses the
   * REAL items; the deferred arm hands the walk a REDUCED copy whose items are the SORT KEYS plus
   * one carrier per endpoint. Those read whatever the keys read, which `projected` has never seen.
   *
   * What it cost, on the shipped engine, with a start-only projection and a key reading the other
   * end — `MATCH (n:Q)-[:R]->(m:Q) RETURN n.k AS c ORDER BY m.k LIMIT 3`:
   *
   *     TS      [{c:1},{c:2},{c:3}]      <- WRONG
   *     native  [{c:3},{c:2},{c:1}]          and TS's own general path (`OFFSET 0`) agrees
   *
   * `projStartOnly` says "every row a start vertex produces is IDENTICAL, so project once and
   * copy" — true of `n.k AS c`, false of a reduced row carrying `m.k`. So the walk never bound the
   * far variable, every key evaluated to NULL, the sort became a no-op and the rows came back in
   * arrival order. Four of five end/key combinations diverged from native, `ORDER BY e.w LIMIT 3`
   * among them, which is an ordinary "top 3 by edge weight" query.
   *
   * CONSERVATIVE RATHER THAN RE-ANALYSED, deliberately: `itemsAreStartOnly` reads a `projected`
   * analysis that only exists for the real AST items, and the reduced copy's items are synthetic
   * closures with no AST to analyse. So when the deferred arm is active the walk is told to bind
   * EVERY endpoint a key could name. The cost is a few binding writes on a path that is already
   * deferring its projection; the alternative is a flag that describes the wrong rows.
   *
   * AND EACH IS STILL GATED ON THE VARIABLE EXISTING. A key cannot read an endpoint the pattern
   * does not name, and `filteredHopWalk` refuses `needsStart` with no `startVar` outright.
   */
  const { itemsReadStart, projStartOnly, itemsReadRel } = walkReadFlags({
    deferredWalk: order.walkProj !== undefined,
    readsStart: projected.readsStart,
    readsRel: projected.readsRel,
    startOnly: itemsAreStartOnly(projected),
    hasStartVar: startVarName !== undefined,
    hasRelVar: rel.variable !== undefined,
  });

  // A clause `WHERE` is CARRIED rather than refused, as long as it reads nothing but the
  // pattern's two endpoints — which are exactly what the walk binds. Refusing it sent the
  // query to the general path, making a FILTERED hop 3x the cost of the same hop UNFILTERED
  // (24.3ms against 8.1ms over 20,000 edges) even though the filter cut 20,000 rows to 207.
  // A filter that makes a query slower is a declined fast path, not the cost of filtering
  // (audit item 159).
  //
  // The predicate is the COMPILED clause `WHERE` the general path uses, not a re-derivation,
  // and it is applied at the same point: once per row, after both endpoints are bound. So the
  // evaluation count and the elements evaluated are unchanged — which is what items 139/142
  // require of a fast path.
  const startVar = startVarName;

  // The FAR node's own inline constraint — `(v {score: 5})` or `(v WHERE v.score = 5)` — is
  // carried rather than refused. Leaving it out made the two spellings of ONE question differ
  // by 5x once the clause form became fast (2.5ms against 13ms), which is the gap this repo is
  // named after. `satisfies` is the general path's own node check and needs no allocation,
  // because the single mutated binding already holds the far end.
  //
  // CLOSED constraints only, the same rule `inlineOf` applies: every property VALUE must have
  // no free variables and an inline `WHERE` may read nothing but the node's own variable.
  // `(v {score: u.score})` is correlated and would need the start bound per edge — that is the
  // correlation problem of items 121-123, not this one.
  const closedFar = closedFarPred(node, farVar);

  if (closedFar === null) {
    return null;
  }

  // THE CLAUSE SPELLING TAKES THE SAME ROUTE AS THE INLINE ONE (item 781).
  //
  // Item 780 made an inline `->(b WHERE b.k = 5)` lift into `eqProps`, read straight off the
  // element, and that left the CLAUSE twin as the slow spelling of the three — 21.07 ms against
  // 14.24 for the inline `WHERE` and 13.83 for `->(b {k: 5})`. The clause form compiles to `gate`,
  // a general `CompiledExpr` evaluated per edge through the binding `Map`, which is exactly the
  // cost item 780 removed from the other spelling.
  //
  // So when the whole clause `WHERE` reads nothing but the far variable, compile it as a far
  // PREDICATE instead and drop the gate. `compilePredicate` already takes the proof as `ownVar`;
  // the only new thing here is noticing that a clause `WHERE` can satisfy it too. Measured
  // 21.07 -> 13.90 (1.52x), and an AND of two far-local conjuncts 22.49 -> 14.93 (1.51x), both
  // converging with the inline spellings.
  //
  // THE SECOND REFUSAL IS THE LOAD-BEARING ONE. `mergeFarPreds` carries `props`, `eqProps` and
  // `cmpProps` and NOT `where`, because there is no position left in `satisfies` that would keep
  // a generic inline predicate ahead of a lifted clause one. So an inline constraint that did not
  // lift must block the whole lift — merging would DROP it and answer a different question. The
  // other two are weaker than they look and the comments say which is which, so a later reader
  // does not spend a tick re-deriving it:
  //
  //   - `liftFarOnlyClause` refusing a clause that does not lift ENTIRELY is a NO-GAIN refusal,
  //     not a correctness one. `directEqProps` is all-or-nothing, so "did not lift entirely"
  //     means nothing lifted at all, and the predicate would land in `farPred.where` — the same
  //     generic evaluator the gate already is. Every walk here sets `binding.set(farVar, far)`
  //     BEFORE its `farPred` check, so it would still answer correctly; it would just not be
  //     faster.
  //   - a clause reading the START or the REL is left to `carried`, which has the walks that bind
  //     them. That refusal is structural: this predicate is handed only the far element.
  const preds = hopPredicates(m.where, cm.where, closedFar, farVar, startVar, rel.variable);

  if (preds === null) {
    return null;
  }

  const { farPred, gate, carried } = preds;
  // The start is bound when the carried predicate reads it OR a projected item does.
  const needsStart = carried.needsStart || itemsReadStart;

  const out = rel.direction === 'out';
  const farLabel: LabelExpr | undefined = node.label;

  // TWO closures, chosen once at compile time, and the unfiltered one is byte-for-byte what
  // this path was before any filter was carried. The shape of this split was measured three
  // ways, because the hot UNFILTERED hop notices all of them (2.5ms over 20,000 edges):
  //
  //   filter checks folded into the single existing loop   1.6x slower
  //   two MODULE-SCOPE walks taking a spec object          1.29x slower
  //   two closures built per compile (this)                flat
  //
  // The middle one is the interesting failure: `ts-closure-size-is-load-bearing` says to keep a
  // walk at module scope, and that is right about closure SIZE — but a shared module-scope walk
  // is called with every compile's shapes, so its call sites go polymorphic, while a closure
  // built per compile keeps its own. Destructuring the spec into locals did not recover it.
  // Here each returned closure holds ONE loop and its own captured constants, which is what
  // both effects want (audit item 159).
  // The PLAIN walk is for the far-end-only case and is byte-for-byte what it was before any of
  // this; item 159 measured that adding even a branch to its inner loop costs the hot shape
  // 1.6x. A start-reading projection goes to the FILTERED walk instead, which already binds the
  // start per vertex — it pays two always-false predicate checks per edge, which is nothing
  // against the 3.5x it gains.
  // A projected item reading the REL variable needs the edge BOUND, which only the walk below
  // does (audit item 446). Two consequences, and the first is a correctness one:
  //
  //   - The FAR-DRIVEN walk is unusable. Its 2.3x comes from hoisting `projectRow` to once per
  //     far VERTEX, valid only because every admitted item is a pure function of the far end
  //     (item 167). An item reading the edge is not: a far vertex's incident edges differ, so
  //     hoisting would emit one edge's values for all of them. It is not a slower option here,
  //     it is a wrong one.
  //   - `filteredHopWalk` does not bind the edge either, so a far predicate, a carried clause
  //     `WHERE` or a start-reading item still DECLINES when the rel is read. That is the other
  //     half of this target and it is not built: `WHERE r.w < 100 RETURN b` measured 814 ns/row
  //     and stays there.
  //
  // So the rel-bound walk is start-driven, and it is its own closure rather than a branch in
  // the existing one, because item 159 measured that adding even a branch to that inner loop
  // costs the hot unfiltered shape 1.6x.
  // A rel read from EITHER the projected items or the carried clause `WHERE` needs the edge
  // bound. The unfiltered walk is preferred because it is the cheaper one; the filtered walk
  // takes everything else and declines the shapes neither can serve.
  // AN UNDIRECTED HOP (item 480): its own walk, and nothing below can see `both` — every
  // walk there captures ONE direction through `out: boolean`. See `undirectedHopWalk`.
  if (
    declinesDisjunction(types, { rel, itemsReadRel, carried, relPred, farPred, gate, needsStart })
  ) {
    return null;
  }

  if (rel.direction === 'both') {
    // `undirectedHopWalk` has no rel-bound form, so a carried rel constraint must decline here
    // rather than be dropped — a dropped predicate is a wrong answer, not a slow one.
    if (relPred !== undefined) {
      return null;
    }

    return sorted(
      undirectedHopWalk({
        startLabel,
        typeName,
        farVar,
        farLabel,
        proj: walkProj,
        farPred,
        gate,
        needsStart,
        startVar,
        startOnly: carried.startOnly,
      }),
    );
  }

  if (itemsReadRel || carried.needsRel || relPred !== undefined) {
    // `sorted(...)`, LIKE EVERY OTHER RETURN IN THIS FUNCTION (item 1039). Without it this route
    // DROPPED the `ORDER BY` and a following `LIMIT` outright — `RETURN e.tag AS a ORDER BY e.tag
    // DESC LIMIT 2` returned three rows in insertion order where native returned two in
    // descending order. A wrong answer, and a cross-engine one; see the item for why the
    // differential fuzzers could not see it.
    return sorted(
      relBoundRoute({
        startLabel,
        typeName,
        out,
        farVar,
        relVar: rel.variable,
        farLabel,
        proj: walkProj,
        farPred,
        relPred,
        gate,
        clauseWhere: m.where,
        startVar,
        startOnly: carried.startOnly,
        needsStart,
        cfar: compiledFarNode(cm),
        sortedQuery: startDrivenForOrder,
      }),
    );
  }

  if (farPred === undefined && gate === undefined && !needsStart) {
    // The START-driven walk, byte-for-byte what it was: item 159 measured that adding even a
    // branch to this inner loop costs the hot shape 1.6x.
    const startDriven = (graph: Graph, params: Params): Row[] => {
      const rows: Row[] = [];
      // ONE binding, mutated per edge. This is the allocation the profile found.
      const binding = new Map<string, unknown>();
      // A VACUOUS FAR LABEL IS DROPPED, ONCE PER CALL (item 1066). `matchesLabel` dereferences the
      // far vertex to read its labels, and that deref is the dominant cost of a hop when the far
      // set is large enough not to be cache-resident: holding the scan, the edges and the row
      // count all fixed and varying ONLY how many distinct vertices the edges point into moved
      // `RETURN b.k AS c` 9.3x (14.16 ms over a 50,000-wide far pool against 1.52 over a
      // 100-wide one). A label every vertex carries cannot reject anything, so testing it buys
      // nothing and costs that deref. The same test already guards the DEDUP walk's far resolve
      // (`planFor`, items 215/217, where the label test alone measured 189ns a vertex); this is
      // that decision applied to the walks that project.
      //
      // Per CALL, not per compile, because vacuity is a runtime property of the graph — the same
      // reason the far-driven choice below is made here (items 195, 198). It costs the inner loop
      // nothing: it replaces a variable rather than adding a branch.
      const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;

      for (const v of candidateVertexSource(graph, startLabel)) {
        const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

        if (bucket === undefined) {
          continue;
        }

        for (const edge of bucket) {
          const far: Vertex = out ? edge.to : edge.from;

          if (fl !== undefined && !matchesLabel(far, fl)) {
            continue;
          }

          binding.set(farVar, far);
          rows.push(projectRow(walkProj, binding, params, graph));
        }
      }

      return rows;
    };

    // THE MULTI-TYPE TWIN, its own closure so `startDriven` above stays byte-for-byte (item 1388).
    //
    // BUILT INSIDE THE `types.length > 1` BRANCH, not beside `startDriven`. Constructed
    // unconditionally it is a closure the single-type path allocates per compile and never calls,
    // and the first A/B read that control at **-3.6% (33/64, chance)** — unsupported as a sign, but
    // `ts-closure-size-is-load-bearing` is about exactly this and the allocation buys nothing. The
    // single-type compile now never sees it.
    //
    // Its only difference from `startDriven` is the edge source: the vertex's buckets are unioned
    // with item 1377's earlier-buckets dedupe and item 1384's largest-bucket-first sort, so an edge
    // carrying two of the named types yields exactly ONE row — which is what the general matcher it
    // replaces did, verified at 20,000 rows for `:E`, `:E|F` and `:F|E` alike before any of this
    // was built.
    //
    // A HAND WALK, not `edgesOfTypes` (item 1391). Delegating to that generator put
    // `edgesOfManyTypes` at **17.8% of a windowed profile** of this row — a frame the single-type
    // arm has no equivalent of, because it iterates one `Set` directly. Same lever item 1389 took
    // on the Gremlin side, where removing two generator-delegation layers was worth **25.1%**, and
    // `edgesOfTypes`' own doc already prices a generator frame at 8.4 ns an edge (item 324). The
    // dedupe and the sort are DUPLICATED from `edgesOfManyTypes` rather than called — change the
    // rule in one and change it in the other.
    //
    // ~~NO FAR-DRIVEN FORM~~ — there is one, built at item 1390 behind `farDrivenPaysForMultiType`,
    // because the hoist LOSES at low fan-in (86.1 ms against 69.3 at in-degree 1) and wins 74% at
    // in-degree 133. This walk is what the gate falls back to.
    if (types.length > 1) {
      const startDrivenMany = (graph: Graph, params: Params): Row[] => {
        const rows: Row[] = [];
        const binding = new Map<string, unknown>();
        const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;
        const ts = types as string[];

        // A HAND WALK, not `edgesOfTypes` (item 1391). Delegating to that generator put
        // `edgesOfManyTypes` at 17.8% of a windowed profile of this row — a frame the single-type
        // arm has no equivalent of, because it iterates one `Set` directly. The dedupe and the sort
        // are DUPLICATED from `edgesOfManyTypes` rather than called; change the rule in one and
        // change it in the other.
        const buckets: ReadonlySet<Edge>[] = [];

        for (const v of candidateVertexSource(graph, startLabel)) {
          const byType = out ? v.adjFrom : v.adjTo;

          if (byType === undefined) {
            continue;
          }

          buckets.length = 0;

          for (const t of ts) {
            const bucket = byType.get(t);

            if (bucket !== undefined && bucket.size > 0) {
              buckets.push(bucket);
            }
          }

          if (buckets.length > 1) {
            buckets.sort((x, y) => y.size - x.size);
          }

          for (let i = 0; i < buckets.length; i += 1) {
            for (const edge of buckets[i]) {
              if (i > 0 && inEarlier(buckets, i, edge)) {
                continue;
              }

              const far: Vertex = out ? edge.to : edge.from;

              if (fl !== undefined && !matchesLabel(far, fl)) {
                continue;
              }

              binding.set(farVar, far);
              rows.push(projectRow(walkProj, binding, params, graph));
            }
          }
        }

        return rows;
      };

      // THE SAME PER-CALL CHOICE the single-type branch makes below (item 1390). The far-driven
      // walk cannot apply a START label - it iterates the far end - so it runs only where no
      // vertex could fail that label, and an ORDER BY forces the start-driven arm.
      // BUILT LAZILY, ON FIRST USE. Constructed eagerly it is a closure that every multi-type
      // compile allocates and the DECLINING path never calls — and the A/B read the gate-declines
      // control at **-3.7% (23/64, away from chance in the regression direction)**. That is the same
      // defect item 1388 fixed for `startDrivenMany`, reintroduced one item later, which is why the
      // control is in this A/B at all: the route that wins 74% at high fan-in must cost nothing at
      // the fan-in where it is refused.
      let farDrivenMany: ((graph: Graph, params: Params) => Row[]) | undefined;
      const manyTypes = types;

      return sorted((graph, params) => {
        if (startDrivenForOrder || !(startLabel === undefined || vacuousLabel(graph, startLabel))) {
          return startDrivenMany(graph, params);
        }

        let edges = 0;

        for (const t of manyTypes) {
          edges += graph.edgesByLabel.get(t)?.size ?? 0;
        }

        // The far end of an `out` hop is the edge's TARGET, so the vertices this walk can produce
        // rows for are the keys of the REVERSE index.
        const endpoints = (out ? graph.edgesToByLabel : graph.edgesFromByLabel).size;

        if (!farDrivenPaysForMultiType(edges, endpoints)) {
          return startDrivenMany(graph, params);
        }

        farDrivenMany ??= farDrivenHopWalk({
          types,
          typeName,
          out,
          farVar,
          farLabel,
          proj: walkProj,
        });

        return farDrivenMany(graph, params);
      });
    }

    // BUILT LAZILY, ON FIRST USE — the same rule the multi-type arm above states: constructed
    // eagerly it is a closure every compile allocates and the declining path never calls, which
    // item 1388 measured as a real cost on the control (-3.7%).
    //
    // DECLARED BEFORE THE FAR-DRIVEN WALK so that walk's no-CSR fallback can reach it (item 2443).
    let edgeDriven: ((graph: Graph, params: Params) => Row[]) | undefined;

    const buildEdgeDriven = (): ((graph: Graph, params: Params) => Row[]) => {
      edgeDriven ??= edgeDrivenHopWalk({
        typeName,
        out,
        farVar,
        farLabel,
        startLabel,
        proj: walkProj,
      });

      return edgeDriven;
    };

    /*
     * THE FAR-DRIVEN WALK'S FALLBACK IS NOW THE EDGE-DRIVEN WALK, NOT ITS OWN ADJACENCY COUNT
     * (item 2443). It is reached only when `csrHopRoute` has already declined, so the win is on
     * exactly the workload the second-ask policy declines for — one write per read, where item 2442
     * measured 36.19 ms against 14.35, a 2.52x loss that the warm case (8.54 on the CSR) hides.
     *
     * SOUND BECAUSE OF WHERE IT IS CALLED FROM, which is the part to keep straight. The far-driven
     * walk runs only under the vacuity gate below, so when this thunk fires the start label excludes
     * nobody and the edge-driven walk — which DOES apply a start label, per edge — answers
     * identically. Item 2442's ablation confirmed that on the rows: 200,011 interleaved and 200,000
     * warm in all twelve cells. The coverage check is belt-and-braces for a future caller, since a
     * vacuous label is coverage 1.0.
     */
    const farDrivenNoCsr = (graph: Graph, params: Params): Row[] =>
      edgeDrivenBeatsNoCsrFallback(labelCoverage(graph, startLabel))
        ? buildEdgeDriven()(graph, params)
        : startDriven(graph, params);

    const farDriven = farDrivenHopWalk({
      types,
      typeName,
      out,
      farVar,
      farLabel,
      proj: walkProj,
      noCsr: farDrivenNoCsr,
    });

    // Which walk is chosen is a PER-CALL decision, not a per-row one, so the branch costs the
    // inner loop nothing. The far-driven walk cannot apply a START label — it COUNTS adjacency and
    // never visits an edge — so it runs only where no vertex could fail that label.
    return sorted((graph, params) => {
      if (startDrivenForOrder) {
        return startDriven(graph, params);
      }

      if (startLabel === undefined || vacuousLabel(graph, startLabel)) {
        return farDriven(graph, params);
      }

      /*
       * THE MIDDLE GROUND (item 1940). The start label excludes somebody, so the counting walk
       * is out — but falling to the start-driven walk costs 245 ns a row against an edge pass's 34.
       * Coverage decides: this arm is O(|E|) whatever the label excludes, while `startDriven`
       * iterates the label BUCKET and is sub-linear when the label is selective, so a BOOLEAN gate
       * here would be a 25x regression at 1% coverage (item 1938). The threshold is item 1939's
       * swept crossover band (0.18-0.35 across 1:1-5:1 fanout and 50k-200k vertices) plus headroom.
       */
      const coverage = labelCoverage(graph, startLabel);

      if (coverage === undefined || coverage < EDGE_DRIVEN_MIN_COVERAGE) {
        return startDriven(graph, params);
      }

      return buildEdgeDriven()(graph, params);
    });
  }

  // `walkProj === proj` IS LOAD-BEARING. The deferred ORDER BY arm hands back a REDUCED copy of
  // the projection (`order.walkProj`), whose items are not the AST's, so the detector would be
  // reading one projection and the walk building from another. Item 1447 carried this same guard.
  const farProp = walkProj === proj ? farPropRow(ret.projection, proj, farVar) : undefined;

  const filtered = filteredHopWalk({
    farProp,
    forceStartDriven: startDrivenForOrder,
    startLabel,
    typeName,
    out,
    farVar,
    farLabel,
    proj: walkProj,
    farPred,
    gate,
    startOnly: carried.startOnly,
    projStartOnly,
    cstart: cm.patterns[0].start,
    startVar: needsStart ? startVar : undefined,
    // The COMPILED far node carries both the inline equalities and the seed hints lifted from
    // the clause `WHERE`, which are the two things `indexCandidates` reads — so one value
    // answers "could the far end seek?" for both spellings.
    cfar: compiledFarNode(cm),
  });

  const farDrivenPredicated = farDrivenPredicatedApplies({
    farPred,
    gate,
    needsStart,
    typeCount: types.length,
    closedFar,
    clauseWhere: m.where,
  });

  return sorted(
    predicatedHopRoute({
      filtered,
      applies: farDrivenPredicated,
      startLabel,
      startDrivenForOrder,
      typeName,
      out,
      farVar,
      farLabel,
      proj: walkProj,
      farPred,
    }),
  );
};

/**
 * The per-call choice between {@link farDrivenPredicatedHopWalk} and the start-driven
 * `filteredHopWalk` it replaces (item 1781).
 *
 * ITS OWN FACTORY, not an inline closure, because inline it put `detectHopProjection` at a
 * complexity of 37 against this file's limit of 35 — and because the file's other walks are
 * factories for the measured reason `filteredHopWalk`'s header gives: a second hot loop built
 * inside the detect function costs the first one (`ts-closure-size-is-load-bearing`), while a
 * SHARED module-scope walk goes polymorphic across compiles. A factory is the arrangement that
 * avoids both.
 *
 * THE FAR-DRIVEN WALK IS BUILT LAZILY, ON FIRST USE. A closure that every compile allocates and
 * the declining path never calls read the gate-declines control at **-3.7%, away from chance**
 * (the defect item 1388 fixed for `startDrivenMany` and item 1390 reintroduced one item later). A
 * route that wins where it applies has to cost nothing where it is refused.
 *
 * AND THE CHOICE IS PER CALL, NOT PER COMPILE, because vacuity is a property of the GRAPH. The
 * far-driven walk never visits a start vertex, so it cannot apply a START label and runs only when
 * no vertex could fail one; and a sort or a page forces the start-driven arm, because an
 * order-sensitive consumer inherits the walk's order (item 1777).
 */
const predicatedHopRoute = (w: {
  filtered: RowsFn;
  applies: boolean;
  startLabel: LabelExpr | undefined;
  startDrivenForOrder: boolean;
  typeName: string;
  out: boolean;
  farVar: string;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  farPred: CPredicate | undefined;
}): RowsFn => {
  const { filtered, applies, farPred, startLabel, startDrivenForOrder } = w;

  // THE DECLINE LIVES HERE, NOT AT THE CALL SITE, and that is a complexity-cap decision rather
  // than a stylistic one: an `if` around the call put `detectHopProjection` at 37 against this
  // file's limit of 35, which is the same cap that made `hopPredicates`, `farPredAndGate` and
  // `farDrivenPredicatedApplies` their own functions. Returning the start-driven walk unchanged
  // also means a declining compile allocates nothing beyond what it allocated before this item.
  //
  // `farPred !== undefined` is re-tested rather than asserted: `applies` already implies it, but a
  // boolean does not narrow the variable for the compiler, and a non-null assertion would be a
  // claim maintained by hand across any future edit to the gate.
  if (!applies || farPred === undefined) {
    return filtered;
  }

  // BOTH BUILT LAZILY, ON FIRST USE — item 1388's measured rule for this file: a closure every
  // compile allocates and the declining path never calls read -3.7% on the gate-declines control.
  let farDrivenWalk: ((graph: Graph, params: Params) => Row[]) | undefined;
  let startTestedWalk: ((graph: Graph, params: Params) => Row[]) | undefined;

  return (graph, params) => {
    if (startDrivenForOrder) {
      return filtered(graph, params);
    }

    if (startLabel === undefined || vacuousLabel(graph, startLabel)) {
      farDrivenWalk ??= farDrivenPredicatedHopWalk({ ...w, farPred });

      return farDrivenWalk(graph, params);
    }

    /*
     * THE MIDDLE GROUND (item 1951), and it is item 1940's lever one route over. The start label
     * excludes somebody, so the template-and-copy walk above is out — but falling to `filtered`
     * means the predicate goes from once per FAR VERTEX to once per EDGE, which item 1951 measured
     * as the bulk of a 5.02x. This arm keeps the predicate hoist and the whole-bucket short-circuit
     * and pays a per-edge start-label test instead of the fold.
     *
     * Coverage decides, for the same reason item 1938 measured a 25x regression from a boolean
     * gate: this arm walks the FAR source and every surviving bucket, while `filtered` iterates the
     * START label's bucket and is sub-linear when that label is selective. The threshold is item
     * 1939's swept crossover band plus headroom, shared with the unfiltered arm — deliberately the
     * SAME constant, because it is the same question about the same two access patterns.
     */
    const coverage = labelCoverage(graph, startLabel);

    if (coverage === undefined || coverage < EDGE_DRIVEN_MIN_COVERAGE) {
      return filtered(graph, params);
    }

    startTestedWalk ??= farDrivenStartTestedPredicatedHopWalk({ ...w, farPred, startLabel });

    return startTestedWalk(graph, params);
  };
};

/**
 * The FAR-driven hop projection: iterate the far endpoints and emit one row per incident edge,
 * instead of iterating the start endpoints and resolving a far vertex per edge.
 *
 * Two things make it 2.3x (audit item 167), and the second is the larger:
 *
 *   LOCALITY — the start-driven walk reads a far vertex per EDGE, in edge order, which is random
 *   with respect to how vertices sit in memory. Over a 1,000,000-edge fixture that lookup and
 *   its pointer chase cost ~180ns, which is most of the 266ns a row took. Here the far vertices
 *   are walked in creation order.
 *
 *   HOISTING — every item this path admits is a pure function of the far end (the guard refuses
 *   a name that is neither endpoint, and `!needsStart` means no item reads the start), so all of
 *   a far vertex's edges project the SAME cell values. `projectRow` therefore runs once per
 *   VERTEX rather than once per edge — 200,000 times instead of 1,000,000 on that fixture — and
 *   a wider projection costs almost nothing extra.
 *
 * Row ORDER changes, which is why this is allowed at all: an unordered result's order is
 * unspecified in this engine, as in SQL without ORDER BY. A shape with ORDER BY or DISTINCT
 * never reaches here.
 *
 * The rows are built FRESH per edge rather than pushing one shared object N times: callers may
 * treat a row as their own, and aliasing a million of them would be a bug that no measurement
 * would show. Measured over 1,000,000 rows: a shared-object push would be 91ns, a spread copy
 * 126ns, and this key-loop form 116ns.
 */
/**
 * `|union of these buckets|` for ONE vertex, where only the count is wanted (item 1390).
 *
 * EXTRACTED from `farDrivenHopWalk` rather than inlined: the nested walk put that loop at depth 6
 * against a cap of 5, and this file's precedent is to extract. It takes a plain `Set[]` so its one
 * call site stays monomorphic — the polymorphism hazard `ts-closure-size-is-load-bearing` and item
 * 159 describe applies to a shared walk called with every compile's SHAPES, not to a leaf counter
 * over one concrete type.
 *
 * `sumIsExact` is `graph.multiTypeEdgeCount === 0`: with no edge carrying two types the union IS
 * the sum and not one membership test is needed, the same soundness rule `bucketSumsAreSound`
 * states for the whole-graph count. Otherwise it is earlier-buckets dedupe (item 1377) over
 * largest-first buckets (item 1384) — and uniquely in this walk the bucket ORDER is unobservable,
 * because the caller emits `n` identical rows per far vertex.
 */
/**
 * The least average far-end in-degree at which the MULTI-TYPE far-driven walk is worth its
 * per-vertex cost (item 1390).
 *
 * MEASURED, not chosen. The far-driven walk exists to hoist `projectRow` to once per far VERTEX,
 * so its gain is proportional to how many rows share that call — and its multi-type form pays a
 * per-vertex price the single-type one does not: one `Map.get` per named type, a scratch array, and
 * the union count. At in-degree 1 that price has one row to amortize over and the route LOSES:
 * **86.1 ms against the start-driven walk's 69.3** over 200,000 edges. At in-degree ~100 it wins,
 * **17.2 against 69.3**. So the choice is the degree, and the threshold sits between.
 *
 * IT WAS 8, AND 8 WAS CALIBRATED ON A FIXTURE THAT COULD NOT SEE THIS (items 1402-1403). Item
 * 1390 swept fan-in 1.33 / 13 / 133 — all at OUT-degree 1, because the GQL bench had no `FANOUT`
 * knob until item 1401 — and picked 8 from three points with a gap of two orders of magnitude in the
 * middle. Sweeping out-degree instead, n=12 per cell, three order-alternated rounds:
 *
 *   est. degree 1.33   27.08 -> 27.02    0.2%    64/144   chance — both arms DECLINE
 *   est. degree 2.67   65.86 -> 65.34    0.8%    83/144   chance — both arms DECLINE
 *   est. degree 4.00  107.32 -> 72.99   32.0%  144/144
 *   est. degree 5.33  145.72 -> 82.28   43.5%  144/144
 *
 * So 8 was refusing a route worth **32-43.5%** with perfect concordance, and lowering it changes
 * NOTHING below the boundary — the two sub-threshold rows are flat at chance because both arms
 * decline there. The single-type control is flat at both degrees (−1.6% at 64/144, +3.7% at
 * 103/144); its first reading was −2.8% at 16/64 and the SIGN FLIPPED at n=24, which is the n=8
 * instability this repo documents rather than a real effect.
 *
 * IT IS 3, AND THE CROSSOVER IS PINNED TO AN INTEGER (items 1404-1406). Three further arms were
 * run on this one constant, each answering a different question, and the third changed it again:
 *
 * **`min=2`, overlapping types (item 1404)** — 7.2% at 142/144 at est 2.67, and DECLINED. The
 * estimate is biased HIGH: `typeEdgeCount` sums the named buckets, so an edge carrying two counts
 * twice — 1.33x the true degree at `MULTILABEL=3`, and **2x** when every edge carries both. So 2
 * accepts at a TRUE degree of 1, which is where item 1390 measured this route LOSING 1.24x.
 *
 * **A DISJOINT-TYPE fixture (item 1405)** — `E` and `F` sharing no edge, which is what a real schema
 * usually has and which the bench could not build until then. The estimate is then EXACT, and that
 * is where the crossover shows up cleanly:
 *
 *   true degree 2   39.99 -> 46.77   **−16.9%**   35/144    far-driven LOSES
 *   true degree 3   67.84 -> 50.80   **+25.1%**  144/144    far-driven WINS
 *
 * AND THE SCALAR DOES NOT CAPTURE IT. At true degree 2 with OVERLAPPING types the route wins
 * 7.2%; at true degree 2 DISJOINT it loses 16.9%. Same degree, opposite sign — the per-vertex BUCKET
 * STRUCTURE matters as well as the degree, and one number cannot express both. The threshold is
 * therefore a conservative line through a two-dimensional space, not a crossover point.
 *
 * **`min=3` (item 1406)** — 18.0% at 144/144 at est 3.00, with est 1.00, 2.00 and 4.00 all flat at
 * chance. 3 takes the degree-3 win and still declines at the degree-2 cell that regresses, which 2
 * would have accepted. Every cell measured says 3 beats 4, and nothing measured says 2 beats 3.
 *
 * STILL UNMEASURED: true degree 1.5-2 at high overlap, which `min=3` accepts when the bias is 2x.
 * The principled fix remains the ESTIMATE rather than the threshold — `graph.multiTypeEdgeCount ===
 * 0` already tells the gate when its sum is exact — and it is not taken because it adds a second
 * condition to a gate whose whole value is being O(k) and obvious.
 *
 * See `farDrivenPaysForMultiType` for the arithmetic and `hop-projection-route.test.ts` for its
 * unit tests — a route choice is ANSWER-EQUIVALENT, so no differential test can fail when it is
 * wrong, which is why the decision is a pure function with its own tests rather than an inline
 * comparison (the rule `perf-gate-needs-its-own-test` records from an earlier item).
 */
/**
 * 3 -> 1 AT ITEM 1434, AND EVERY EARLIER READING ON THIS CONSTANT IS NOW STALE.
 *
 * The threshold existed because the multi-type far-driven walk LOST at low degree: item 1390
 * measured 1.24x against it at degree 1, item 1404 declined `min=2` for that reason, and item 1406
 * measured a 16.9% loss at true degree 2 on a disjoint fixture. All three are correct readings of
 * the code AS IT WAS — and all three predate item 1407, which replaced that walk's per-row
 * computed-key stores with `{ ...template }` and made the template the first row (28.1% on its own
 * row), on top of item 1386's bucket-union work.
 *
 * Re-measured by forcing the gate open and comparing against the shipped route, 100,000 vertices,
 * `STRIDE=random`, across all three label modes:
 *
 *   ML   FANOUT 1   FANOUT 2   FANOUT 4
 *    0      1.87x      1.99x      0.96x
 *   -1      2.00x      2.09x      1.00x
 *    3      1.73x      1.53x      0.96x
 *
 * **The sign has flipped: the far-driven route is now 1.5-2.1x FASTER where the gate was refusing
 * it.** `FANOUT=4` is the control — the estimate is already >= 3 there, so both arms take the same
 * route and agree, which is what says the forced arm is the route and not an artefact.
 *
 * WHY 1 AND NOT 0. `farEndpoints` counts vertices WITH an incident edge of a named type, so
 * `typeEdgeCount >= farEndpoints` holds whenever any such edge exists — `min=1` is therefore
 * "always take it when there is anything to walk", and `min=0` differs only on the empty graph,
 * where `farEndpoints > 0` already declines. 1 states the intent; 0 would imply a degree of zero
 * means something.
 */
const FAR_DRIVEN_MIN_DEGREE = 1;

/**
 * Should a multi-type plain hop take the FAR-driven walk rather than the start-driven one?
 *
 * THE DENOMINATOR IS VERTICES THAT ACTUALLY RECEIVE EDGES, not label matches, and getting that
 * wrong made the first version of this gate choose BACKWARDS. `candidateCount(graph, farLabel)`
 * counts vertices carrying the label — on a fixture where every vertex is `:P` that is all of them
 * whatever the fan-in is, so the estimated degree read 1.33 at a REAL in-degree of 133 and the gate
 * declined the route exactly where it wins: 55.7 ms measured, against 17.2 for the route it refused
 * to take. `edgesToByLabel`/`edgesFromByLabel` are keyed by vertex id, so their `.size` is the
 * number of vertices with at least one edge in that direction — O(1), and the quantity the hoist
 * actually divides by.
 *
 * Nothing is iterated: the named types' GLOBAL bucket sizes are a `Map.get` each, so this is O(k)
 * per CALL for `k` types. The sum over-counts an edge carrying two types, which makes the estimated
 * degree slightly high — harmless, because it is compared against a threshold rather than used as
 * a row count, and the error is bounded by the overlap.
 *
 * PURE, and exported for its tests. It must stay independent of `graph` mutation order so the
 * route a query takes is a function of the data and not of when it was asked.
 */
export const farDrivenPaysForMultiType = (typeEdgeCount: number, farEndpoints: number): boolean =>
  farEndpoints > 0 && typeEdgeCount >= farEndpoints * FAR_DRIVEN_MIN_DEGREE;

const unionCount = (buckets: ReadonlySet<Edge>[], sumIsExact: boolean): number => {
  if (sumIsExact || buckets.length === 1) {
    let n = 0;

    for (const bucket of buckets) {
      n += bucket.size;
    }

    return n;
  }

  // SORTED IN PLACE, and the caller's array is scratch it reuses per vertex. `[...buckets].sort()`
  // read cleaner and allocated ONCE PER FAR VERTEX: at fan-in 1 that is one array per vertex for a
  // single row, and it took the whole route from 69.3 ms to 92.2 against item 1388's start-driven
  // walk — a regression introduced by a defensive copy, not by the algorithm.
  buckets.sort((x, y) => y.size - x.size);

  let n = buckets[0].size;

  for (let i = 1; i < buckets.length; i += 1) {
    for (const e of buckets[i]) {
      if (!inEarlier(buckets, i, e)) {
        n += 1;
      }
    }
  }

  return n;
};

/** Is `e` in one of `buckets[0..i)`? Its own function so {@link unionCount} stays under the depth cap. */
const inEarlier = (buckets: readonly ReadonlySet<Edge>[], i: number, e: Edge): boolean => {
  for (let j = 0; j < i; j += 1) {
    if (buckets[j].has(e)) {
      return true;
    }
  }

  return false;
};

/**
 * THE FAR-DRIVEN ROUTE FOR A RAISE-FREE FAR PREDICATE (item 1781). Item 1780 measured this family
 * at the top of the bench — 827.9 ns/row, 3.15x its unfiltered twin — and the cause is the route:
 * `farDrivenHopWalk`'s selection reads `farPred === undefined`, so nothing on the projection path
 * had ever far-driven a filter. Item 936 priced it at "~2x, and no more"; item 1780 showed that
 * price is a FLOOR taken at one fan-in, the gap reaching 9.11x at in-degree ~100.
 *
 * EVERY CONJUNCT IS LOAD-BEARING, so each says what it is for.
 *
 * PURE AND EXPORTED FOR ITS TESTS, and it is a function rather than an inline conjunction for
 * two reasons: a route choice is ANSWER-EQUIVALENT, so it needs its own tests
 * (`perf-gate-needs-its-own-test`), and inline it put `detectHopProjection` at a complexity of 44
 * against this file's limit of 35 — the same cap that made `hopPredicates` and `farPredAndGate`
 * their own functions.
 */
/**
 * May a far-driven walk carry this INLINE far constraint? (item 2297)
 *
 * **THIS CONDITION USED TO BE `closedFar === undefined`, AND ITS COMMENT'S LAST CLAIM WAS
 * FALSIFIED.** It said an inline constraint *"would contribute families whose expression this detector
 * cannot see, so it declines rather than guessing. Conservative on purpose, and it declines no measured
 * shape."* The reasoning is sound; the final clause was true only until measured. Item 2296:
 *
 * ```text
 *     rows        (NO predicate)    5.61 ms   rows=200000   <- the control that made it visible
 *     clause      WHERE b.k = 5     4.31      rows=2223
 *     inlineProp  (b {k: 5})      104.28      rows=2223     <- 24x, and 18.6x the UNFILTERED walk
 * ```
 *
 * **WHY A PLAIN ANCHOR IS SAFE WHERE THE GENERAL CASE IS NOT.** The detector's AST key reads
 * `clauseWhere`, so with an inline constraint it tests only PART of the predicate — that is the real
 * hazard. But `props` is the one family with no expression to miss: an inline anchor is equality against
 * a non-null literal, which can neither raise nor coerce, so there is nothing for the AST key to say
 * about it. Every OTHER family is refused by name, including `nullProps` (`{k: null}` is `IS NULL`,
 * item 260) and `cmpProps`/`memberProps`, whose value sides are exactly what the AST key screens.
 *
 * LISTED EXHAUSTIVELY, NOT BY A HELPER, because the correctness condition is that no family is
 * forgotten: `CPredicate` has eight, and a ninth added later must fail this test rather than slip
 * through a `where === undefined` shorthand. `predicateCannotRaise` rules out only three of them.
 *
 * A PURE FUNCTION because the route is answer-equivalent, so every mutation of a condition inline in
 * the gate survives the differential tests (`perf-gate-needs-its-own-test`, items 1038/1044).
 */
export const inlineFarIsPlainAnchor = (closedFar: CPredicate | undefined): boolean =>
  closedFar === undefined ||
  /*
   * **`eqProps` IS ADMITTED TOO, AND THE EVIDENCE IS THAT THE CLAUSE PATH ALREADY RUNS IT** (item
   * 2298). Instrumenting the three spellings showed the compiled predicate the walk would run:
   *
   * ```text
   *     inlineWhere  closedFar=[props:0,eqProps:1]  farPred=[props:0,eqProps:1]   <- was REFUSED
   *     inlineProp   closedFar=[props:1]            farPred=[props:1]
   *     clause       closedFar=[undef]              farPred=[props:0,eqProps:1]   <- ADMITTED
   * ```
   *
   * The clause spelling's `farPred` is IDENTICAL to the inline `WHERE`'s. So admitting `eqProps` does
   * not give the walk anything it was not already running — it removes a discrimination between two
   * spellings of one predicate. And `eqProps` carries only `<ownVar>.<key> = <non-null literal>`
   * conjuncts read straight off the element, so the `{k: null}`/`IS NULL` hazard (item 260) cannot
   * arise in it; `nullProps` is where that lives, and it stays refused.
   */
  ((closedFar.props.length > 0 || (closedFar.eqProps?.length ?? 0) > 0) &&
    closedFar.where === undefined &&
    closedFar.cmpProps === undefined &&
    closedFar.truthProps === undefined &&
    closedFar.notTruthProps === undefined &&
    closedFar.memberProps === undefined &&
    closedFar.nullProps === undefined);

export const farDrivenPredicatedApplies = (w: {
  farPred: CPredicate | undefined;
  gate: CompiledExpr | undefined;
  needsStart: boolean;
  typeCount: number;
  closedFar: CPredicate | undefined;
  clauseWhere: Expr | undefined;
}): boolean =>
  // The predicate must exist and be the ONLY thing standing between this and the unfiltered
  // route — a residual start-reading gate has to run per start vertex, which this walk never
  // visits. (`itemsReadRel`, `carried.needsRel` and `relPred` are already excluded above.)
  w.farPred !== undefined &&
  w.gate === undefined &&
  !w.needsStart &&
  // ONE edge type. The multi-type form would need the union-count walk's bucket handling as
  // well, and `declinesDisjunction` has already sent every multi-type shape with a far
  // predicate down the start-driven path, so this is an assertion as much as a condition.
  w.typeCount === 1 &&
  // NO INLINE FAR CONSTRAINT. With `closedFar === undefined`, `hopPredicates` can only have
  // produced this `farPred` by lifting the clause `WHERE` whole (`liftFarOnlyClause`), which is
  // what makes the AST test on the next line a test of the ENTIRE predicate. An inline
  // constraint would contribute families whose expression this detector cannot see, so it
  // declines rather than guessing. Conservative on purpose, and it declines no measured shape.
  // (the inline-constraint question moved into the branch at the foot of this gate — item 2297)
  // THE TWO RAISE-FREEDOM TESTS, AND NEITHER SUBSUMES THE OTHER. `truthCannotRaise` is the
  // AST-level key, shared with the Rust engine, and it is the one that covers the OPERAND side:
  // it answers false for `b.k > b.s / 2`, whose family (`cmpProps`) is non-raising while its
  // value expression is not. `predicateCannotRaise` is the compiled-shape key and rules out
  // `where`, `truthProps` and `notTruthProps` — the three families `satisfies` identifies as
  // coercing. A route that reorders which far vertex is evaluated first needs BOTH.
  //
  // Verified against the engine rather than reasoned about (item 1781): 20 far predicates,
  // keys read for all 20, zero cases of a key-true predicate raising, and the only three
  // raising shapes (`b.k / 2 > 1`, a `CAST`, a bare `b.s`) all key false.
  //
  // THE TWO KEYS ARE MUTUALLY REDUNDANT TODAY AND BOTH MUTANTS SURVIVE — item 475's rule, and
  // resolved in the REDUNDANT direction rather than left as an untested guard. Dropping either
  // one alone leaves 4,505 pass / 0 fail, because every shape that fails one also fails the
  // other: `b.flag` keys false both ways, and `b.n > b.m / 1` — a non-raising FAMILY with a
  // raising OPERAND, the case `truthCannotRaise` is here for — turns out to lift into `where`
  // rather than `cmpProps`, so `predicateCannotRaise` declines it too. No shape could be built
  // that separates them.
  //
  // BOTH STAY, and the reason is which file the implication runs through. Keeping only
  // `predicateCannotRaise` would make soundness depend on "no predicate with a raising operand
  // ever lifts into a non-raising family" — a property of `liftFarOnlyClause` and
  // `compilePredicate`, in another module, that nothing here would notice changing. Keeping only
  // `truthCannotRaise` would depend on the compiled families never gaining a raising member.
  // Each is cheap and local; the pair costs one comparison at COMPILE time.
  /*
   * **THE AST KEY NEEDS A CLAUSE `WHERE`, AND A PURE INLINE ANCHOR HAS NONE (item 2297).** This
   * line used to be `w.clauseWhere !== undefined`, which declined
   * `MATCH (a:P)-[:E]->(b {k: 5})` outright — measured at **24x** the clause spelling of the same
   * question (item 2296: 104.28 ms against 4.31, and 18.6x the UNFILTERED walk).
   *
   * **WHY THE INLINE-ONLY CASE NEEDS NO AST KEY.** The header above argues the pair must both stay
   * because dropping `truthCannotRaise` would make soundness depend on *"no predicate with a raising
   * operand ever lifting into a non-raising family"* — a property of `liftFarOnlyClause` in another
   * module. With no clause `WHERE` **there is no lift at all**, so that implication has no premise:
   * the predicate is the inline anchor itself. And rather than reason about how `farPred` was
   * assembled, this tests `farPred` DIRECTLY with the same exhaustive family check — so a plain anchor
   * is admitted because the WHOLE compiled predicate is one, not because of where it came from.
   */
  (w.clauseWhere === undefined
    ? /*
       * THE INLINE-ONLY CASE (item 2297). No clause `WHERE`, so nothing was lifted and the AST key has
       * no expression to screen — `farPred` IS the inline anchor. Tested DIRECTLY with the exhaustive
       * family check, so admission does not depend on how `farPred` was assembled.
       */
      w.closedFar !== undefined &&
      inlineFarIsPlainAnchor(w.closedFar) &&
      inlineFarIsPlainAnchor(w.farPred)
    : /*
       * **THE MERGED CASE STAYS DECLINED, AND A TEST CAUGHT ME ADMITTING IT.** A first version
       * relaxed the `closedFar === undefined` conjunct ABOVE instead, which let
       * `(b:L {m: 3}) WHERE b.n > -1` through — and the gate's own witness test ("an inline far
       * constraint is declined") failed on ROW ORDER, which is how a route change shows up here.
       * The AST key screens only `clauseWhere`, so with BOTH an inline constraint and a clause
       * `WHERE` it still tests only part of the predicate — the original hazard, undiminished. Only the
       * inline-ONLY case escapes it.
       */
      w.closedFar === undefined && truthCannotRaise(w.clauseWhere)) &&
  predicateCannotRaise(w.farPred);

/**
 * {@link farDrivenHopWalk} with a RAISE-FREE far predicate applied ONCE PER FAR VERTEX (item 1781).
 *
 * **NOT `farDrivenFilteredHopWalk`, WHICH ALREADY EXISTS AND IS A DIFFERENT ROUTE.** That one
 * (item 232) is the mirror of `filteredHopWalk`'s general closure: it enumerates the far candidates
 * but still RESOLVES THE START ENDPOINT PER EDGE, and it is gated on `hopDrivesFar` — a comparison
 * of the two sides' label candidate counts, which fixes a 17.4x asymmetry between two spellings of
 * a start-reading hop. It therefore keeps the per-edge predicate check (deliberately, for raise
 * parity with its start-label test) and gets neither of the two hoists below. On a fixture where
 * both ends carry the same label its gate is `<` on equal counts and it does not fire at all.
 *
 * This walk is for the shape that needs no start vertex AT ALL — `needsStart` false, nothing
 * projecting or filtering on the start — where two hoists become available that the walk above
 * cannot take:
 *
 *   THE PREDICATE, from once per EDGE to once per FAR VERTEX. It reads nothing but the far variable
 *   (`liftFarOnlyClause`'s `ownVar` contract is a PROOF of that), so its value is a function of the
 *   far vertex alone and every row for that vertex shares it.
 *
 *   `projectRow`, from once per EDGE to once per FAR VERTEX, plus `{ ...template }` for the rest of
 *   the bucket — item 167's hoist and item 1407's clone, which this walk inherits by construction
 *   because it is the unfiltered walk with one test added.
 *
 * Both hoists pay off in proportion to the ROWS PER FAR VERTEX, which is why the win is fan-in and
 * why item 936's "price ~2x, and no more" was a floor: item 1780 measured the gap at 2.02x at
 * in-degree 1 and 9.11x at ~100. And because a failing far vertex skips its WHOLE bucket, a
 * SELECTIVE filter multiplies that rather than being paid for and discarded — item 1780's
 * `hopfiltfareq` returned 1% of the rows for 75% of the cost on the start-driven route.
 *
 * A SEPARATE FACTORY, NOT A BRANCH IN {@link farDrivenHopWalk}, and this file has paid to learn
 * it twice: item 159 measured that adding even a branch to that inner loop costs the hot unfiltered
 * shape 1.6x, and a SHARED module-scope walk cost 1.29x by going polymorphic across compiles.
 * Nothing inside the unfiltered walks is edited, which is also what makes this item's cost side
 * readable — an unfiltered row that moves cannot have moved because of code added here.
 *
 * RAISE-FREEDOM IS THE CALLER'S GATE AND IS REQUIRED, NOT PREFERRED. Both routes evaluate the
 * predicate over the same SET of far vertices (those with a bucket of this type that pass the far
 * label, the start label being vacuous when this is chosen), so no fault can appear or disappear —
 * but they reach that set in different ORDERS, so with two faulting far vertices a different
 * message escapes. That is the obstacle item 936 identified and declined to reason past; a
 * predicate that cannot raise makes the question vacuous rather than answered, which is the sound
 * half of item 936's own design (1). See the gate in `detectHopProjection` for the two keys.
 */
const farDrivenPredicatedHopWalk = (w: {
  typeName: string;
  out: boolean;
  farVar: string;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  farPred: CPredicate;
}): ((graph: Graph, params: Params) => Row[]) => {
  const { typeName, out, farVar, farLabel, proj, farPred } = w;

  return (graph, params) => {
    const rows: Row[] = [];
    const binding = new Map<string, unknown>();

    for (const far of candidateVertexSource(graph, farLabel)) {
      /*
       * ITEM-2133-PREDICATE-FIRST: the predicate runs BEFORE the adjacency lookup.
       *
       * **THE BUCKET READ IS THE DEAR HALF AND IT USED TO RUN FOR EVERY FAR VERTEX.** `far.adjTo` is
       * a cold pointer chase — a vertex's IN-edges arrive from widely separated writes, so its `adjTo`
       * sets do not sit together, and item 2126 measured the typed-degree read at **16.15 ms against
       * `adjFrom`'s 6.92** over 200,000 vertices. At 4.4% selectivity this walk was paying that for the
       * 95.6% it was about to reject.
       *
       * SOUND BY THE CALLER'S OWN GATE, not by a fresh argument. `predicatedFarRoute` admits this walk
       * only when `truthCannotRaise(clauseWhere) && predicateCannotRaise(farPred)` — BOTH raise-freedom
       * keys — and its comment says why: *"A route that reorders which far vertex is evaluated first
       * needs BOTH."* The displaced comment here kept the old order to hold the EVALUATED SET identical
       * to the start-driven walk's, **"even though the caller's gate means neither route can fault"** — so
       * the parity it was protecting was already vacuous. With no fault possible, widening the evaluated
       * set to the vertices that fail the predicate is unobservable; a vertex with no bucket emits no
       * rows either way.
       *
       * Item 936 declined to reason past fault parity for a DIFFERENT route, one with no such gate.
       * That decline stands where it was made; this walk's gate is what makes the reorder available here.
       */
      binding.set(farVar, far);

      if (!satisfies(far, farPred, binding, params, graph)) {
        continue;
      }

      if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
        continue;
      }

      // ONLY NOW the adjacency read. Guarded for the reason the unfiltered twin states: the spread
      // form pushes the template FIRST and would emit one spurious row for an empty bucket.
      const bucket = (out ? far.adjTo : far.adjFrom)?.get(typeName);

      if (bucket === undefined || bucket.size === 0) {
        continue;
      }

      const template = projectRow(proj, binding, params, graph);

      rows.push(template);

      for (let n = bucket.size - 1; n > 0; n -= 1) {
        rows.push({ ...template });
      }
    }

    return rows;
  };
};

/**
 * {@link farDrivenPredicatedHopWalk} with a START LABEL THAT CAN REJECT AN EDGE (item 1951) — the
 * middle ground that was missing from the PREDICATED route, exactly as item 1940 was the one
 * missing from the unfiltered route.
 *
 * WHY THIS CLIFF IS WORTH A FOURTH WALK. `predicatedHopRoute`'s gate required a vacuous start
 * label, so ONE isolated off-label vertex dropped `MATCH (a:T)-[:E]->(b:T) FILTER b.n > $p0` from
 * the walk above all the way to `filteredHopWalk`'s general per-edge closure — and the collapse is
 * not mainly about label tests. It is about HOW MANY TIMES THE PREDICATE RUNS: 200,000 evaluations
 * become 1,000,000. Item 1949 priced the shape at 368.7 ms and item 1951 profiled it, finding
 * `evalLabelExpr` + `get labels` worth only ~430 ms of a ~2,060 ms gap.
 *
 * THE HAND CEILING MIS-RANKS THE ARMS HERE, which is why this is not an edge pass. Three hand
 * arms over 200,000 vertices / 1,000,000 edges, `|E|` and the vertex set held fixed while start
 * coverage is swept (median of 9):
 *
 * ```text
 *   coverage   engine   A start-driven   B edge pass   C far-driven (this)
 *      1.000    370.8            151.0          59.6                105.6
 *      0.900    332.9            155.2          99.5                100.5
 *      0.500    131.5             80.3          73.8                 56.4
 *      0.100     18.9             14.1          38.4                 11.1
 * ```
 *
 * B wins by hand at full coverage — and would still lose in the engine. A hand arm's predicate is
 * one `>`, so the arms look nearly equal in predicate cost; in the engine it is `satisfies` over a
 * compiled family, and the engine sits 2.46x off its OWN algorithm (370.8 against arm A's 151.0)
 * precisely because it pays that per EDGE. C pays it per FAR VERTEX, so C's real advantage is ~5x
 * larger than the hand table can show. **A ceiling built from hand arms ranks routes correctly only
 * when they call the expensive machinery the same number of times.**
 *
 * What this gives up against the walk above is the template-and-copy fold: once a start label can
 * reject an edge, the row count is no longer `bucket.size`. What it keeps is both hoists that
 * matter — the predicate at once per far vertex, and a failing far vertex skipping its WHOLE
 * bucket, which is a short-circuit over edges that no edge pass can have.
 *
 * THE PREDICATE IS HOISTED ABOVE THE EDGE LOOP, which {@link farDrivenFilteredHopWalk}
 * deliberately does NOT do, and the difference is the caller's gate rather than a change of mind.
 * That walk is reachable with a start-reading predicate, so hoisting there would change the
 * evaluated (start, far) pairs. `farDrivenPredicatedApplies` — which this arm shares verbatim —
 * requires `!needsStart`, `gate === undefined`, `closedFar === undefined` and BOTH raise-freedom
 * keys, so here the predicate reads only the far end and cannot fault. A far vertex whose every
 * edge fails the START label is therefore evaluated by this walk and not by the start-driven one,
 * and that difference is unobservable: no rows, no faults. It is the same argument the walk above
 * makes about ORDER, applied to the evaluated SET.
 *
 * `startVar` IS NEVER BOUND, deliberately. `!needsStart` means neither the projection nor the
 * predicate reads it, so the general closure's per-edge `binding.set(startVar, v)` is pure cost
 * here. A later relaxation of `applies` would have to revisit this line, which is why it is called
 * out rather than simply absent.
 *
 * Row order is edge-insertion order within a far vertex, far-vertex order outermost — different
 * from every other arm, and unspecified for an unordered result (item 198). An `ORDER BY` sets
 * `startDrivenForOrder` and never reaches here; item 1950 characterizes what an order-pinning test
 * over such a fixture is actually detecting.
 */
const farDrivenStartTestedPredicatedHopWalk = (w: {
  typeName: string;
  out: boolean;
  farVar: string;
  farLabel: LabelExpr | undefined;
  startLabel: LabelExpr;
  proj: CProjection;
  farPred: CPredicate;
}): ((graph: Graph, params: Params) => Row[]) => {
  const { typeName, out, farVar, farLabel, startLabel, proj, farPred } = w;

  return (graph, params) => {
    const rows: Row[] = [];
    const binding = new Map<string, unknown>();

    for (const far of candidateVertexSource(graph, farLabel)) {
      const bucket = (out ? far.adjTo : far.adjFrom)?.get(typeName);

      if (bucket === undefined || bucket.size === 0) {
        continue;
      }

      if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
        continue;
      }

      binding.set(farVar, far);

      // ONCE PER FAR VERTEX, and before the edge loop — the whole item. Sound because the caller's
      // gate makes the predicate far-only and raise-free; see this walk's header.
      if (!satisfies(far, farPred, binding, params, graph)) {
        continue;
      }

      /*
       * THE ROW IS BUILT ONCE PER FAR VERTEX AND CLONED (item 1952), which is the fold's HOIST
       * kept after its COUNT was given up. Item 1951 shipped this walk with a `projectRow` per
       * surviving edge, reasoning that a start label which can reject an edge makes the row count
       * something other than `bucket.size`. True — and it only rules out taking the count from the
       * bucket, not building the row once: `!needsStart` means no projection item reads the start,
       * so every row this far vertex produces is IDENTICAL whichever edges survive. The count comes
       * from ITERATION; the template comes from the hoist. Those are separable, and item 1951
       * conflated them.
       *
       * A profile of item 1951's own arm is what said so: `projectRow` at 733 ms of ~1,890 ms of
       * query time, against `satisfies` at 12.6 ms once the predicate was hoisted. 500,000
       * `projectRow` calls become 200,000 plus 500,000 spreads — item 1407's clone, which it
       * measured at 16-28% on the unfiltered twin.
       *
       * EACH ROW MUST BE ITS OWN OBJECT, hence the spread rather than pushing `template` twice.
       * The first push can hand over `template` itself because nothing reads it afterwards.
       */
      let template: Row | undefined;

      for (const edge of bucket) {
        if (!matchesLabel(out ? edge.from : edge.to, startLabel)) {
          continue;
        }

        if (template === undefined) {
          template = projectRow(proj, binding, params, graph);
          rows.push(template);
          continue;
        }

        rows.push({ ...template });
      }
    }

    return rows;
  };
};

/**
 * A hop walk that iterates the EDGE bucket and tests BOTH endpoint labels per edge (item 1940).
 *
 * WHY A THIRD WALK EXISTS AT ALL. {@link farDrivenHopWalk} does not iterate edges — it iterates
 * far vertices and COUNTS their adjacency (`off[slot + 1] - off[slot]`), emitting `n` identical
 * rows, which is why it costs 25 ns a row. A start label cannot be tested against a count, so that
 * walk runs only where no vertex fails the label (`vacuousLabel`). Item 1937 corrected the opposite
 * claim: the start endpoint is NOT "already in hand" there, because no edge is ever visited.
 *
 * So for a NON-vacuous label the engine fell all the way back to the start-driven walk, and one
 * isolated off-label vertex in 50,000 cost the most common shape in the language 8.92x (item 1934).
 * This arm is the middle ground that was missing: O(|E|), one pass, both labels tested.
 *
 * ```text
 *   engine, label vacuous (counting arm)    2.48 ms    25 ns a row
 *   engine, 1 off-label (start-driven)     24.48      245 ns a row
 *   THIS SHAPE, by hand                     3.39       34 ns a row    <- item 1936
 * ```
 *
 * IT IS GATED ON COVERAGE, NOT ON NON-VACUITY, and that distinction is load-bearing: this walk is
 * O(|E|) whatever the label excludes, while the start-driven walk iterates the label BUCKET and is
 * sub-linear when the label is selective. Gating on non-vacuity alone measured a **25x REGRESSION**
 * at 1% coverage (item 1938). {@link EDGE_DRIVEN_MIN_COVERAGE} is item 1939's swept band plus
 * headroom.
 *
 * ROW ORDER DIFFERS FROM BOTH OTHER ARMS — this emits in edge-bucket order where they emit in
 * vertex order. That is permitted: row order is unspecified for an unordered result (the repo's own
 * WON'T-FIX, like SQL without `ORDER BY`), and an `ORDER BY` forces `startDrivenForOrder` and never
 * reaches here. Its tests therefore compare answers as MULTISETS.
 */
const edgeDrivenHopWalk = (w: {
  typeName: string;
  out: boolean;
  farVar: string;
  farLabel: LabelExpr | undefined;
  startLabel: LabelExpr | undefined;
  proj: CProjection;
}): ((graph: Graph, params: Params) => Row[]) => {
  const { typeName, out, farVar, farLabel, startLabel, proj } = w;

  return (graph, params) => {
    const rows: Row[] = [];
    const binding = new Map<string, unknown>();
    const bucket = graph.edgesByLabel.get(typeName);

    if (bucket === undefined) {
      return rows;
    }

    for (const edge of bucket) {
      const far: Vertex = out ? edge.to : edge.from;
      const start: Vertex = out ? edge.from : edge.to;

      if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
        continue;
      }

      // THE TEST THE COUNTING WALK CANNOT DO. Here the edge is in hand, so both endpoints are.
      if (startLabel !== undefined && !matchesLabel(start, startLabel)) {
        continue;
      }

      binding.set(farVar, far);
      rows.push(projectRow(proj, binding, params, graph));
    }

    return rows;
  };
};
/**
 * WHEN THE CSR IS ABSENT, IS THE EDGE-DRIVEN WALK THE BETTER FALLBACK? (item 2443)
 *
 * The far-driven walk exists to ride the CSR. When `csrHopRoute` declines — which the second-ask
 * policy does on EVERY read of a write-interleaved workload (item 2438) — it falls back to counting
 * each far vertex's adjacency through a `Map` lookup, which item 2439 priced at O(V) with a `Map` in
 * the loop. The edge-driven walk does not need a CSR at all.
 *
 * MEASURED (item 2442), N=200,000, arms alternated, one cell per process:
 *
 * ```text
 *   vacuous start label, one write per read   far-driven fallback 36.19 ms   edge-driven 14.35   2.52x
 *   vacuous start label, WARM                 far-driven on CSR    8.54      edge-driven 15.62   1.83x
 * ```
 *
 * So the choice is not "which walk is faster" but "is the CSR there", and the two cases want
 * opposite answers. **The decision therefore has to be made AFTER `csrHopRoute` has answered, not
 * before it is asked** — gating the far-driven walk on `csrIsBuilt` up front looks equivalent and is
 * not: the CSR only ever gets built BECAUSE this walk asks for it, so such a gate would stop the
 * asking, never arm, and lose the warm 8.54 ms permanently (item 2442).
 *
 * COVERAGE STILL DECIDES, for the same reason item 1940's middle ground needs it: the edge-driven
 * walk is O(|E|) whatever the label excludes, so at low coverage the start-driven walk's sub-linear
 * bucket scan wins and item 1938 measured a boolean gate there as a 25x regression at 1% coverage.
 * A caller reaching this only with a VACUOUS start label has coverage 1.0 — but the gate is checked
 * rather than assumed, so a future caller cannot silently inherit a 25x.
 */
export const edgeDrivenBeatsNoCsrFallback = (coverage: number | undefined): boolean =>
  coverage !== undefined && coverage >= EDGE_DRIVEN_MIN_COVERAGE;

const farDrivenHopWalk = (w: {
  types: readonly string[];
  typeName: string;
  out: boolean;
  farVar: string;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  /**
   * What to run when `csrHopRoute` declines — supplied by a caller that has a sound alternative
   * (item 2443). Absent, this walk keeps its own adjacency-counting fallback, which is the right
   * answer for a caller with no better option.
   */
  noCsr?: (graph: Graph, params: Params) => Row[];
}): ((graph: Graph, params: Params) => Row[]) => {
  const { types, typeName, out, farVar, farLabel, proj, noCsr } = w;

  // THE MULTI-TYPE FORM (item 1390), and it is cheap for a reason specific to this walk: the edges
  // are never READ here, only COUNTED, so a disjunction needs the per-vertex UNION COUNT and
  // nothing else. Item 1388 gave the multi-type hop the START-driven walk and left this one
  // declining, which cost it the `projectRow` hoist this walk exists for — GQL's multi-type row
  // then sat at 1.94x its single-type twin while item 1389 priced the dedupe itself at only 1.13x,
  // so ~1.7x of that was this missing route rather than any real work.
  //
  // BUCKET ORDER IS UNOBSERVABLE HERE, unlike in every other walk in this family. Each far
  // vertex emits `n` IDENTICAL rows, so the sequence depends on the far-vertex order alone and not
  // on which bucket a given edge was counted in. Largest-bucket-first is therefore a free win
  // rather than the equivalent-spelling fix it had to be at items 1382/1384 — and `-[:F|E]->`
  // cannot differ from `-[:E|F]->` by construction.
  //
  // TWO CLOSURES chosen once, not a branch in one loop: this file has measured that arrangement
  // three ways and a shared module-scope walk goes polymorphic across compiles while a branch in
  // the hot loop costs the single-type shape 1.6x (item 159).
  if (types.length > 1) {
    const many = types;

    return (graph, params) => {
      const rows: Row[] = [];
      const binding = new Map<string, unknown>();
      // When NO edge carries two types, the union IS the sum and no membership test is needed at
      // all — the same soundness rule `bucketSumsAreSound` states for the whole-graph count.
      const sumIsExact = graph.multiTypeEdgeCount === 0;
      const buckets: ReadonlySet<Edge>[] = [];
      // NO `keys` CACHE: the spread clone (item 1407) needs no key list, so the one this walk used
      // to hoist across far vertices is gone. The single-type walk below still has its own.

      for (const far of candidateVertexSource(graph, farLabel)) {
        const byType = out ? far.adjTo : far.adjFrom;

        if (byType === undefined) {
          continue;
        }

        buckets.length = 0;

        for (const t of many) {
          const bucket = byType.get(t);

          if (bucket !== undefined && bucket.size > 0) {
            buckets.push(bucket);
          }
        }

        if (buckets.length === 0) {
          continue;
        }

        let n = unionCount(buckets, sumIsExact);

        if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
          continue;
        }

        binding.set(farVar, far);

        const template = projectRow(proj, binding, params, graph);

        // SPREAD, NOT A COMPUTED-KEY LOOP, and the template is the FIRST row rather than a
        // discarded prototype (item 1407). A windowed profile of this walk on a disjoint-type
        // fixture at degree 3 put this loop at **58.7%** with GC at another 27.4% — 86% of the row
        // between creating objects and collecting them — while `propOf` had collapsed to 2.5%,
        // which is the hoist doing its job and leaving THIS as the cost.
        //
        // `{ ...template }` clones with the template's own hidden class; `{}` plus
        // `row[keys[c]] = …` builds each row through computed-key stores, which cannot reuse it.
        // Column ORDER is preserved because spread copies own enumerable keys in insertion order,
        // and that order is BYTES for cross-engine identity (`column-order-is-observable`).
        //
        // Pushing the template itself is safe and saves one clone in every `n`: `projectRow`
        // returns a fresh object per far vertex, nothing else retains it, and the general path
        // likewise hands out objects it does not keep. At degree 3 that is a third of the clones.
        rows.push(template);

        for (n -= 1; n > 0; n -= 1) {
          rows.push({ ...template });
        }
      }

      return rows;
    };
  }

  return (graph, params) => {
    const rows: Row[] = [];
    const binding = new Map<string, unknown>();

    /**
     * THE CSR ARM (item 1895), and the hand floors say why it is the whole gap.
     * `gql-hop-ceiling-1895.mjs`, 200,000 vertices / 1,000,000 edges, one arm per process, median
     * of 9:
     *
     * ```text
     *   the engine's rung                         75.13 ms   1,000,000 rows   75 ns a row
     *   the same far-driven walk BY HAND          68.83                       69   <- 1.09x: there
     *                                                                              is no delegation
     *                                                                              left to remove
     *   the same over a FLAT (far, degree) index  21.16                       21   <- 3.25x
     *   the same building each row as a LITERAL   14.89                       15   needs codegen,
     *                                                                              which is FIRM
     *                                                                              policy here
     *   bare values, no row objects                7.63                        8   Gremlin's shape
     * ```
     *
     * Unlike item 1893's Gremlin twin — 2.08x its own hand walk, i.e. all delegation — this rung is
     * already AT its hand floor, and the gap is the per-vertex `Map` work: iterating `verticesById`
     * and reading `adjTo.get(type)` for each. `csrFor`'s `order` is those far vertices as an ARRAY
     * and `off[s + 1] - off[s]` is the degree, with no `Map` in the loop.
     *
     * A FAR LABEL DECLINES — item 1688's lesson: `candidateVertexSource` iterates the label
     * BUCKET, so a selective label makes the existing walk sub-linear where this arm is O(V). An
     * answer that is right while the work is wrong is what that item learned from a test.
     *
     * AND THE BUILD IS DEFERRED TO THE SECOND ASK (`csrAskedBefore`, item 1890's policy), because
     * the CSR is keyed on `topologyVersion`: a one-shot query and a write-heavy workload never pay
     * for it. Item 1889 measured that trade at 0.61x COLD without the policy and 1.01x with it.
     */
    /**
     * VACUITY IS DECIDED PER EXECUTION, NOT FROM THE AST — and the first cut got this wrong and
     * measured a flat null because of it. The factory is built at COMPILE time and captures the
     * pattern's label, so `farLabel` is `:P` for `MATCH (a:P)-[:E]->(b:P)` even when every vertex
     * carries `P`; whether a label EXCLUDES anything is a property of the graph (`vacuousLabel`,
     * items 1551/1552) and can only be read here. A gate on the AST label declines every labelled
     * pattern, which is nearly all of them.
     */
    const viaCsr = csrHopRoute(graph, out, typeName, farLabel);

    if (viaCsr !== undefined) {
      const { order, off } = viaCsr.tables;
      /*
       * WHETHER THE FAR LABEL STILL HAS TO BE APPLIED (item 1941). The route used to decline any
       * non-vacuous far label outright; it now admits a BROAD one and says so here, because the
       * `order` array IS the far vertices and testing a label on one is O(1). Admitting it without
       * running this test would be a wrong answer, so the flag is read, not assumed.
       */
      const { testFarLabel } = viaCsr;

      for (let slot = 0; slot < order.length; slot += 1) {
        let n = off[slot + 1] - off[slot];

        if (n === 0) {
          continue;
        }

        if (testFarLabel && farLabel !== undefined && !matchesLabel(order[slot], farLabel)) {
          continue;
        }

        binding.set(farVar, order[slot]);

        const template = projectRow(proj, binding, params, graph);

        rows.push(template);

        for (n -= 1; n > 0; n -= 1) {
          rows.push({ ...template });
        }
      }

      return rows;
    }

    // NO CSR. A caller with a sound alternative gets it here rather than paying the
    // adjacency-counting fallback below (item 2443: 36.19 ms against 14.35 at 200,000). The ask
    // above has already been counted, so the second-ask and amortize policies are untouched and the
    // CSR still arms on a read-heavy workload exactly as item 2438 verified.
    if (noCsr !== undefined) {
      return noCsr(graph, params);
    }

    // The OPPOSITE index from the start-driven walk: for an `out` hop the far end is the edge's
    // TARGET, so the far endpoints are the keys of the reverse index.

    for (const far of candidateVertexSource(graph, farLabel)) {
      const bucket = (out ? far.adjTo : far.adjFrom)?.get(typeName);

      // `size === 0` IS GUARDED, and it did not need to be before item 1407. The old loop was
      // `for (let n = bucket.size; n > 0; …)`, which simply did not run for an empty bucket; the
      // spread form pushes the template FIRST and would emit one spurious row.
      //
      // DEFENSIVE, NOT A FIX, and checked rather than assumed: `removeEdge` DELETES the bucket
      // rather than leaving an empty `Set` (verified — after removing the only `E` edge,
      // `b.adjTo.get('E')` is `undefined` and the query returns 0 rows), so an empty bucket is not
      // reachable today and a mutant dropping this line SURVIVES. It stays because the spread
      // form's correctness now depends on an invariant maintained in `Graph`'s removal paths rather
      // than here, and one comparison on a branch that has already done a `Map.get` is a cheap
      // place to stop depending on another file. The walk at the bottom of this file guards the
      // same thing for its own reasons.
      if (bucket === undefined || bucket.size === 0) {
        continue;
      }

      if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
        continue;
      }

      binding.set(farVar, far);

      const template = projectRow(proj, binding, params, graph);

      // SPREAD, NOT A COMPUTED-KEY LOOP — the single-type twin of the multi-type change above
      // (item 1407), identical in shape and on the hotter row. `{ ...template }` clones with the
      // template's own hidden class, where `{}` plus `row[keys[c]] = …` stores through computed
      // keys and cannot reuse it. The column ORDER stays observable-correct because spread copies
      // own enumerable keys in insertion order, which is the property the `Object.keys` round trip
      // was there to guarantee — so the `keys`/`vals` pair is gone rather than reorganized.
      //
      // ITEM 159 MEASURED THIS LOOP AS 1.6x-SENSITIVE to an added branch. This removes work
      // rather than adding it, and it is measured on its own row rather than assumed to inherit the
      // multi-type result.
      //
      // The edges are never read — only counted — because the projection cannot reach them. The
      // template IS the first row: `projectRow` returns a fresh object per far vertex and nothing
      // retains it, so pushing it saves one clone in every `bucket.size`.
      rows.push(template);

      for (let n = bucket.size - 1; n > 0; n -= 1) {
        rows.push({ ...template });
      }
    }

    return rows;
  };
};

/**
 * Build the FILTERED hop walk — the far end's own inline predicate and/or the carried clause
 * `WHERE`, applied in that order, which is the order the general path applies them (matching,
 * then filtering), so the rows and the faults are the general path's.
 *
 * A FACTORY at module scope rather than a closure inside `detectHopProjection`, and the
 * distinction is measured. The hot UNFILTERED hop (2.4ms over 20,000 edges) notices all four
 * arrangements tried:
 *
 *   filter checks folded into the one existing loop      1.6x slower
 *   two module-scope walks taking a spec object          1.29x slower
 *   two closures built inside the detect function        1.25x slower
 *   this: unfiltered inline, filtered behind a factory   flat
 *
 * Two effects pull opposite ways and this is where they meet. `ts-closure-size-is-load-bearing`
 * is right that a second hot loop inside the detect function costs the first one — but a SHARED
 * module-scope walk is called with every compile's shapes, so its call sites go polymorphic
 * (destructuring the spec into locals did not recover that). A factory gives each compile its
 * own closure AND keeps the detect function small (audit item 159).
 */
/**
 * How much narrower than the start source a far-end seek must be before this path hands the
 * query to the general one. Measured; see the table in `filteredHopWalk`.
 */
const SEEK_MARGIN = 8;

/**
 * The COMPILED far node of a single-hop pattern. Its own function because the optional chaining
 * counts against `detectHopProjection`'s complexity gate, which it was already at the edge of.
 */
const compiledFarNode = (cm: CClause): CNode | undefined =>
  cm.kind === 'match' ? cm.patterns[0]?.segments[0]?.node : undefined;

/**
 * Would any far end of this bucket have produced a row? Used ONLY from the fault path of the
 * start-gated walk, to decide whether a predicate that threw would have been evaluated by the
 * general path at all. Cold by construction, so it is shared rather than inlined per compile.
 */
const anyFarMatches = (
  graph: Graph,
  params: Params,
  binding: Map<string, unknown>,
  bucket: Iterable<{ to: Vertex; from: Vertex }>,
  w: {
    out: boolean;
    farVar: string;
    farLabel: LabelExpr | undefined;
    farPred: CPredicate | undefined;
  },
): boolean => {
  const { out, farVar, farLabel, farPred } = w;

  for (const edge of bucket) {
    const far: Vertex = out ? edge.to : edge.from;

    if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
      continue;
    }

    binding.set(farVar, far);

    if (farPred !== undefined && !satisfies(far, farPred, binding, params, graph)) {
      continue;
    }

    return true;
  }

  return false;
};

/**
 * Which END of a one-hop pattern is cheaper to DRIVE — and why it is a provable win rather than an
 * estimate.
 *
 * Both walks visit the same qualifying edges, so the EDGE term is the same; they differ only in how
 * many vertices they enumerate to find them. So driving the side with the smaller candidate set is
 * strictly cheaper by the difference, with no selectivity to guess at. (It is usually better than
 * that: driving the LABELLED side walks only the edges incident to that label, where driving the
 * unlabelled side walks every edge of the type and then tests the label per edge.)
 *
 * That is the bar item 223 set for firing at all — "fire only on a provable win; the speculative
 * case needs a cardinality estimate" — and it is why this is not the reversal that item declined.
 * That one trades a seed PRE-filter for a post-filter on the strength of an unindexed predicate's
 * guessed selectivity. This reads two bucket sizes, both O(1), and no predicate enters into it.
 *
 * STRICTLY smaller, so a tie keeps the current side: the two walks meet rows in different orders,
 * and reordering an un-ordered projection for no gain is churn. `candidateCount` already returns
 * the whole graph for a label it cannot seed from, so the strict comparison ALSO establishes that
 * the far label is seedable — a non-simple far label scores the whole graph, which can never be
 * strictly less than the start's own count.
 *
 * What it fixed (200,000 vertices, one edge each, `:A` on a tenth of them, audit item 232):
 *
 *     MATCH (a:A)-[:E]->(f) RETURN f.t     7.5ms    drives the 20,000-vertex `:A` bucket
 *     MATCH (f)<-[:E]-(a:A) RETURN f.t   130.2ms    drove all 200,000, same 20,000 rows
 *
 * 17.4x for one question written two ways, with no predicate anywhere in it. The second spelling
 * reads the START, which routes it to `filteredHopWalk` (`needsStart`), and that walk had no
 * far-driven option — where the first spelling reads the FAR end and takes the plain pair, whose
 * own dispatch happens to drive the labelled side.
 */
export const hopDrivesFar = (
  graph: Graph,
  startLabel: LabelExpr | undefined,
  farLabel: LabelExpr | undefined,
): boolean => candidateCount(graph, farLabel) < candidateCount(graph, startLabel);

/**
 * The mirror of `filteredHopWalk`'s general closure: it enumerates the FAR candidates and resolves
 * the START endpoint per edge, instead of the other way round.
 *
 * Its own closure, not a branch inside the other one, for the reason item 159 recorded about this
 * very function: a branch added to a hot inner loop cost the unfiltered shape 1.6x, and a SHARED
 * module-scope walk cost 1.29x because its call sites go polymorphic across compiles. This is
 * built per compile and holds one loop, which is what both effects want.
 *
 * `farPred` is checked INSIDE the edge loop even though `far` is fixed for the whole loop and the
 * predicate is element-local, so hoisting it would be free. It is not free in RAISES: a far vertex
 * reachable only from vertices that fail the START label is never reached by the start-driven walk,
 * so a `farPred` that faults on it must not fault here either. Checking it after the start-label
 * test keeps the set of evaluated (start, far) pairs identical to the walk this replaces.
 */
const farDrivenFilteredHopWalk = (w: {
  startLabel: LabelExpr | undefined;
  typeName: string;
  out: boolean;
  farVar: string;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  farPred: CPredicate | undefined;
  gate: CompiledExpr | undefined;
  startVar: string | undefined;
}): ((graph: Graph, params: Params) => Row[]) => {
  const { startLabel, typeName, out, farVar, farLabel, proj, farPred, gate, startVar } = w;

  return (graph, params) => {
    const rows: Row[] = [];
    const binding = new Map<string, unknown>();
    // The OPPOSITE index from the start-driven walk: for an `out` hop the far end is the edge's
    // TARGET, so the far endpoints are the keys of the reverse index.

    for (const far of candidateVertexSource(graph, farLabel)) {
      const bucket = (out ? far.adjTo : far.adjFrom)?.get(typeName);

      if (bucket === undefined) {
        continue;
      }

      // `hopDrivesFar` only fires when the far count is STRICTLY smaller, which already implies a
      // seekable far label (`candidateCount` scores a non-simple one as the whole graph, and that
      // cannot be strictly less than the start's own count) — so this test should never fail. It
      // stays because the alternative is a silent wrong answer resting on that argument holding
      // somewhere else, and it is one comparison per far VERTEX.
      if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
        continue;
      }

      binding.set(farVar, far);

      for (const edge of bucket) {
        const v: Vertex = out ? edge.from : edge.to;

        if (startLabel !== undefined && !matchesLabel(v, startLabel)) {
          continue;
        }

        if (startVar !== undefined) {
          binding.set(startVar, v);
        }

        if (farPred !== undefined && !satisfies(far, farPred, binding, params, graph)) {
          continue;
        }

        if (gate !== undefined && asTruth(gate({ binding, params, graph })) !== true) {
          continue;
        }

        rows.push(projectRow(proj, binding, params, graph));
      }
    }

    return rows;
  };
};

const filteredHopWalk = (w: {
  /**
   * Set when the projection is ONE property read off the far variable, so the general closure's
   * sibling can build the row with a direct read (item 1636). `undefined` keeps the generic
   * `projectRow`.
   */
  farProp: { readonly rowKey: string; readonly key: string } | undefined;
  /** See {@link detectHopProjection}'s own parameter — the order-sensitive fold's requirement. */
  forceStartDriven: boolean;
  startLabel: LabelExpr | undefined;
  typeName: string;
  out: boolean;
  farVar: string;
  farLabel: LabelExpr | undefined;
  proj: CProjection;
  farPred: CPredicate | undefined;
  gate: CompiledExpr | undefined;
  startOnly: boolean;
  /**
   * Do the PROJECTION's items read the start and nothing else? Distinct from `startOnly`, which is
   * `carriedWhere`'s answer about the clause `WHERE` (item 1525).
   *
   * When true, every row a start vertex produces is IDENTICAL, so the walk can project once and
   * copy — `farDrivenHopWalk`'s template-and-copy with the ends swapped.
   */
  projStartOnly: boolean;
  cstart: CNode | undefined;
  startVar: string | undefined;
  cfar: CNode | undefined;
}): RowsFn => {
  const { startLabel, typeName, out, farVar, farLabel, proj, farPred, gate, startVar, cfar } = w;
  const { startOnly, projStartOnly, cstart, forceStartDriven, farProp } = w;
  // Built per compile, like the two walks below it, and consulted only by the general closure —
  // the START-ONLY walk already gates a vertex before reading its adjacency and seeds the start
  // through `hopSeek`, which is the good case this is for.
  const farDriven = farDrivenFilteredHopWalk({
    startLabel,
    typeName,
    out,
    farVar,
    farLabel,
    proj,
    farPred,
    gate,
    startVar,
  });

  // A START-ONLY PROJECTION GETS ITS OWN WALK TOO (item 1525), and the reason it is a separate
  // closure rather than a branch is this function's own item-159 note below: a branch in the hot
  // inner loop cost the unfiltered shape 1.6x, and a shared module-scope walk cost 1.29x by going
  // polymorphic across compiles. Item 1522 re-learned the same toll from the other side.
  //
  // Every row a start vertex produces is IDENTICAL here, so the bucket SIZE is the row count and
  // one `projectRow` serves the whole group — `farDrivenHopWalk`'s trick with the ends swapped
  // (item 1407 shipped it there for 16-28%; the start side never had it). Measured 251 ns/row
  // against the far-driven 134 before this.
  //
  // ANYTHING THAT CAN REJECT AN EDGE MUST DECLINE, or the count is wrong — a wrong ANSWER, not a
  // slow one. `farPred` is refused outright; a NON-VACUOUS far label is handled per call by the
  // first arm, which walks and tests as before. `gate` is refused because the start-only PREDICATE
  // closure below owns that shape and already carries items 139-145's raise parity.
  //
  // TWO OF THESE TESTS ARE DEFENCE IN DEPTH RATHER THAN THE GUARD, and mutation says so rather
  // than my reading it (item 1525). Removing `!proj.star` and removing `!p.readsRel` from
  // `itemsAreStartOnly` each change NO answer across all 3,817 tests:
  //
  //   - `RETURN *` carries ZERO projection items, so `projectedEndsOnly` iterates nothing and
  //     reports `readsStart: false` — the shape declines on that before reaching `star`. (Item
  //     1517 recorded the same equivalence for `patternCountOf`: `proj.star` IS
  //     `items.length === 0` there too.)
  //   - a projection reading the REL variable is claimed by the rel-bound walks ABOVE this one, so
  //     it never arrives here. The surviving mutant is the evidence: with the test gone, the fold
  //     still did not fire for `RETURN a.k, r.w`.
  //
  // Both stay, named as redundant-today rather than described as load-bearing — this file's own
  // rule after item 444, where a guard documented as "defensive, not load-bearing" turned out to be
  // the only thing refusing a correlated subquery. A later relaxation of the routing above would
  // reopen exactly what these cover.
  if (projStartOnly && farPred === undefined && gate === undefined && !proj.star) {
    return (graph, params) => {
      const rows: Row[] = [];
      const binding = new Map<string, unknown>();
      // Per call, as item 1410 established for this file's other walks.
      const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;

      for (const v of candidateVertexSource(graph, startLabel)) {
        const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

        if (bucket === undefined) {
          continue;
        }

        binding.set(startVar as string, v);

        // A real far label can reject edges, so the count is not the bucket size: walk and test,
        // which is what this walk did for every shape before this item.
        if (fl !== undefined) {
          for (const edge of bucket) {
            if (matchesLabel(out ? edge.to : edge.from, fl)) {
              rows.push(projectRow(proj, binding, params, graph));
            }
          }

          continue;
        }

        let n = bucket.size;
        const template = projectRow(proj, binding, params, graph);

        rows.push(template);

        for (n -= 1; n > 0; n -= 1) {
          rows.push({ ...template });
        }
      }

      return rows;
    };
  }

  // A START-ONLY predicate gets its own walk, which gates a vertex BEFORE reading its adjacency.
  // Its own closure rather than a branch in the loop below, for the reason item 159 recorded
  // about this very function: adding even a branch to a hot inner loop cost the unfiltered shape
  // 1.6x, and a shared module-scope walk cost 1.29x because its call sites go polymorphic across
  // compiles. A closure per compile is what both effects want.
  if (startOnly && gate !== undefined && startVar !== undefined) {
    return (graph, params) => {
      const rows: Row[] = [];
      const binding = new Map<string, unknown>();
      const env: EvalEnv = { binding, params, graph };
      // The vacuous-far-label drop, per call (item 1410). The GENERAL closure below this one got it
      // at item 1066 and this one did not, which is why `hopfiltyield` (a far predicate, general
      // closure) profiles with ZERO label frames while `hopstartonlyyield` (a start-only predicate,
      // this closure) spends **36.8%** there: `evalLabelExpr` 17.8%, `matchesLabel` 10.9%,
      // `get labels` 8.1%. Two walks inside one function, and the row that covered one did not
      // cover the other.
      const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;
      // SEED, do not decline. This is what lets the start-only filter be carried at all: without
      // it the walk scans a whole label while the general path seeks (item 177's 3966us against
      // 49.6). `hopSeek` hands back a candidate set only when it is strictly narrower than the
      // label bucket, so an unindexed graph walks and pays nothing for asking.
      const seeded = hopSeek(graph, cstart, startLabel, env);
      // THE FOLD, PER CALL (item 1527) — item 1525's template-and-copy extended to the gated
      // shape. A start-only PREDICATE gates the START VERTEX, so if the projection also reads only
      // the start, every row that vertex then produces is still identical and the bucket SIZE is
      // still the row count. `MATCH (a:P)-[:E]->() WHERE a.age > 5 RETURN a.age` measured
      // 246.9 ns/row against the ungated fold's 117.0.
      //
      // IN THIS CLOSURE RATHER THAN A FOURTH ONE, deliberately. The alternative was a sibling
      // closure like item 1525's, which would mean DUPLICATING the seed, the seeded label re-check
      // and — the one that matters — the try/catch raise-parity block below (items 139, 142, 144,
      // 145). That block decides whether a faulting gate rethrows by asking whether the general
      // path would have reached the vertex at all; copying it to gain a branch is a bad trade, and
      // item 159's warning is about the per-EDGE loop, which this leaves alone. The test is once
      // per CALL and the branch once per VERTEX.
      const fold = projStartOnly && farPred === undefined && fl === undefined;

      for (const v of seeded ?? candidateVertexSource(graph, startLabel)) {
        // A seeded set is a SUPERSET — an index hint is a necessary condition, not a sufficient
        // one — so the label is re-checked, guarded on `seeded` so the bucket walk pays nothing.
        if (seeded !== undefined && !matchesLabel(v, startLabel)) {
          continue;
        }

        binding.set(startVar, v);

        // The PREDICATE FIRST, then the adjacency — which is the whole point of gating per
        // vertex. Reading the bucket first was the obvious order and it costs every rejected
        // vertex an `index.get(id)?.get(type)`: on 20,000 users with a selective filter that is
        // 19,999 adjacency lookups for one surviving start, and it measured 52ns a vertex
        // against 34ns for the bare node scan the same filter drives. `startOnlyHopCount` had
        // this right since item 164 — "the degree is now summed only for vertices the predicate
        // KEEPS" — and this is the same order with the same fault handling.
        try {
          if (asTruth(gate(env)) !== true) {
            continue;
          }
        } catch (e) {
          // Raise parity (items 139, 142, 144, 145): the general path evaluates a clause `WHERE`
          // once per COMPLETE match, so a start that yields no row never has it evaluated at
          // all. On a fault, decide whether the general path would have reached this vertex —
          // a non-empty bucket is necessary but not sufficient, since every far end may still
          // fail the far label or the far predicate. The happy path never enters this branch.
          const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

          if (
            bucket !== undefined &&
            anyFarMatches(graph, params, binding, bucket, { out, farVar, farLabel, farPred })
          ) {
            throw e;
          }

          continue;
        }

        const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

        if (bucket === undefined) {
          continue;
        }

        if (fold) {
          let n = bucket.size;
          const template = projectRow(proj, binding, params, graph);

          rows.push(template);

          for (n -= 1; n > 0; n -= 1) {
            rows.push({ ...template });
          }

          continue;
        }

        for (const edge of bucket) {
          const far: Vertex = out ? edge.to : edge.from;

          if (fl !== undefined && !matchesLabel(far, fl)) {
            continue;
          }

          binding.set(farVar, far);

          if (farPred !== undefined && !satisfies(far, farPred, binding, params, graph)) {
            continue;
          }

          rows.push(projectRow(proj, binding, params, graph));
        }
      }

      return rows;
    };
  }

  /**
   * THE SAME WALK WITH THE ROW BUILT INLINE — `RETURN b.n AS n` and nothing else (item 1636).
   *
   * A SIBLING `return`, NOT A BRANCH, AND THAT IS THE WHOLE POINT. Item 1447 built this
   * specialization as a function-valued local chosen per call:
   *
   * ```ts
   * const buildRow = farRow === undefined ? (b, _far) => projectRow(…) : (_b, far) => farRow(far);
   * ```
   *
   * `filteredHopWalk` returns a fresh closure per compile but its BODY is shared, so
   * `buildRow(binding, far)` is ONE bytecode site that every compile flows through, seeing both
   * arrow shapes — one polymorphic dispatch per row, which is exactly the inline-cache cost item
   * 1446 measured at 104.9 ns/row and exactly what the specialization exists to delete. It measured
   * −4.8%/+0.7% and was reverted. Item 1447's own rule, written afterwards: **"its own closure, not
   * a branch in the loop" means a separate RETURNED closure, not a hoisted function-valued local.**
   * The comment at the general closure's push site says a sibling `return` with the read INLINE is
   * the shape that can work; this is that.
   *
   * GENERATED FROM THE GENERAL CLOSURE'S SOURCE, not written by hand, and only ONE line differs —
   * the push. Hand-duplicating it got the guards wrong (`startLabel !== undefined` where the
   * original tests `seeded !== undefined`, which changes which vertices are visited), and a
   * text-anchored attempt matched the START-ONLY closure instead. Nothing is removed: the
   * template-and-copy fold lives in that other closure, so there is no dead arm here.
   *
   * `binding.set(farVar, far)` STAYS. The far predicate reads the far end out of the binding, so
   * a PROJECTION specialization cannot remove it — item 1447's probe arm kept it for the same
   * reason, which is why that arm is the honest model of this change.
   *
   * `?? null` MATCHES `propOf`. ISO GQL yields NULL for an absent property and the generic path
   * coerces in `propOf`; a direct read must do it here or the two spellings disagree on a vertex
   * that lacks the key.
   *
   * The duplication is a real cost — edits in this file move unrelated rows 3.4-5.8% (item 1415) —
   * which is why the target had to be worth ~10% before attempting it. Item 1635 re-priced it at
   * 41.5% after finding items 1444-1447 had measured the whole arc at ONE EDGE PER NODE.
   */
  if (farProp !== undefined) {
    const { rowKey, key } = farProp;

    return (graph, params) => {
      // DECLINE when the FAR end can seek an index, and let the general path answer.
      //
      // `carriedWhere` accepts a clause `WHERE` only if it reads the far variable, so this walk
      // takes precisely the filters it is worst at: a far-reading filter cannot reject a start
      // vertex before expanding it, and the end it constrains — the seekable one — is not the end
      // this walk drives. A filter reading only the START already declines here and reaches the
      // general path's seed, which is why that spelling was fast all along. Measured on 20,000
      // users, `name` indexed (audit item 177):
      //
      //   (u)-[:FOLLOWS]->(x:User) WHERE x.name = $n RETURN u.name     3966.1us  <- this walk
      //   (u)-[:FOLLOWS]->(x:User {name: $n}) RETURN u.name            3531.5us  <- this walk
      //   (x:User {name: $n})<-[:FOLLOWS]-(u) RETURN u.name              35.3us  <- general path
      //   (x:User) WHERE x.name = $n MATCH (u)-[:FOLLOWS]->(x) …         40.7us  <- general path
      //   (u:User)-[:FOLLOWS]->(x) WHERE u.name = $n RETURN x.name       49.6us  <- general path
      //
      // 97x between a query and the SAME query with its arrow flipped. Adding `LIMIT 1` also made
      // it fast (43.3us) for the same reason: the projection guard rejects a paged projection, so
      // the query fell through to the path that seeds.
      //
      // NARROWER BY A MARGIN, and the margin is measured rather than assumed. "Narrower than the
      // source" is the guard `hopSeek` and `buildNodeCount` use, and it is WRONG here: those
      // choose between two walks with the same per-element cost, while this chooses between a walk
      // that builds no rows and a path that builds one per match. The fused walk is FLAT in the
      // filter's selectivity (it visits every edge of the start source either way); the general
      // path costs about 1.2us per matched far vertex. 20,000 users, 40,000 edges, each spelling
      // forced both ways:
      //
      //   far matches   declining   fused walk
      //             2        43.4      3871.8   decline, 89x
      //            10        60.3      3897.0   decline, 65x
      //           100       187.4      3827.5   decline, 20x
      //          1000      1092.7      3970.4   decline, 3.6x
      //         10000     13998.5      4527.5   FUSED, 3.1x
      //
      // So the crossover is near 3,250 of 20,000 and a plain `narrowest < source` guard sends the
      // last row the wrong way — it was written that way first and measured 13430us against the
      // 4272 it replaced, a 3.1x REGRESSION on an indexed-but-unselective filter. Dividing by 8
      // puts the threshold at 2,500 for this source: inside the region where declining still wins
      // by 3.6x, and clear of the one where it loses.
      if (cfar !== undefined) {
        const env: EvalEnv = { binding: new Map<string, unknown>(), params, graph };
        let narrowest = Infinity;

        for (const candidate of indexCandidates(graph, cfar, env)) {
          narrowest = Math.min(narrowest, candidate.count);
        }

        if (narrowest * SEEK_MARGIN < candidateCount(graph, startLabel)) {
          return null;
        }
      }

      // Drive whichever end enumerates fewer vertices — a PER-CALL decision, since bucket sizes are
      // a runtime property of the graph, so the inner loop below pays nothing for the choice. One
      // early return rather than a restructuring, which keeps that loop byte-for-byte: item 159
      // measured 1.6x on the hot shape from adding even a branch inside it. See `hopDrivesFar`.
      if (!forceStartDriven && hopDrivesFar(graph, startLabel, farLabel)) {
        return farDriven(graph, params);
      }

      const rows: Row[] = [];
      const binding = new Map<string, unknown>();
      // A VACUOUS FAR LABEL IS DROPPED, ONCE PER CALL — see the inline start-driven walk above for
      // the measurement and the reasoning. On this walk it is worth more, because the shapes that
      // reach it may read ONLY the start: `MATCH (a:P)-[:E]->(b:P) RETURN min(a.k) AS c` measured
      // 20.38 ms against 8.14 for the same query written `->(b)`, two spellings of one question
      // over a graph where every vertex carries `P` — 2.5x for a label test that cannot fail.
      const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;

      for (const v of candidateVertexSource(graph, startLabel)) {
        const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

        if (bucket === undefined) {
          continue;
        }

        if (startVar !== undefined) {
          binding.set(startVar, v);
        }

        for (const edge of bucket) {
          const far: Vertex = out ? edge.to : edge.from;

          if (fl !== undefined && !matchesLabel(far, fl)) {
            continue;
          }

          binding.set(farVar, far);

          if (farPred !== undefined && !satisfies(far, farPred, binding, params, graph)) {
            continue;
          }

          if (gate !== undefined && asTruth(gate({ binding, params, graph })) !== true) {
            continue;
          }

          // REJECTED HERE AND AT EVERY OTHER PER-EDGE `projectRow` IN THIS FILE (item 839): item
          // 835's direct read, lifting `a.k`/`b.k` items to read the endpoint the loop already
          // holds instead of going through the binding and the compiled closure. It APPLIES — this
          // walk holds `v` and `far` at once, so item 832's "a multi-variable projection has no
          // single element to read from" is false here, as item 838 showed it is for `FOR`. It is
          // not worth taking, and a width ladder is what says so. Min of three rounds, 60,000
          // vertices at 4 edges each, 240,000 rows:
          //
          //   items     1       2       4      ns/row
          //           295.0   294.9   311.7    the START-driven walk, this one
          //                           73.6     `RETURN b.k` alone -> the far-driven template walk
          //
          // A projection item costs ~5.6 ns here, so at width 2 the whole addressable term — one
          // `env`, two binding reads, one `set` — is about 14 ns of 295, under 5%, which is below
          // the ±8% this corpus's own controls measure (item 838). Against a change spanning seven
          // call sites, that is not a trade.
          //
          // The ladder also says where the cost IS. This walk is 4.0x the far-driven one (295
          // against 73.6) and the projection is ~2% of its row, so the gap is the far-vertex
          // pointer chase in EDGE order that `farDrivenHopWalk`'s own comment prices at ~180 ns,
          // plus the loss of its template hoist. Neither is reachable from here: with `needsStart`
          // there is no per-vertex template to hoist, and `farDrivenFilteredHopWalk` already offers
          // the far-outer ordering, which `hopDrivesFar` declines when the two labels are the same
          // size because the locality it gains on the far end it loses on the start. Optimize the
          // ACCESS PATTERN or nothing; the projection is not the cost.
          //
          // CORRECTED AT ITEM 1445: "~2% of its row" is the LADDER'S SLOPE, not the
          // intercept, and the intercept is **92.6 ns/row (~15% of this row)**. A width ladder prices
          // the MARGINAL item (5.6 ns); it cannot price going through the generic machinery for the
          // FIRST one. Measured against a hand floor on the identical walk and access pattern
          // (`gql-filtered-hop-floor-probe.mjs`, `floor` vs `floor-engine-shaped`, four rounds):
          //
          //   floor                 322.1 ns/row   lean hand walk, direct `far.properties[k]`
          //   floor-engine-shaped   414.7          + `binding.set`, a fresh `env`, a generic item
          //                                          fn, a `propOf`-shaped accessor, a row object
          //   engine                614.8
          //
          // So the machinery is real and above this file's ~10% toll — but it is only **31.6% of the
          // engine-to-floor gap**, and **200 ns/row is still unexplained** by walk, predicate
          // arithmetic or projection. Leading hypothesis, NOT yet measured: `propOf` profiles at
          // 24.1% here (148 ns/row) while the probe's two-call-site twin is far cheaper, which is
          // call-site diversity rather than the function's own work — the effect
          // `ts-closure-size-is-load-bearing` records. A specialized row builder would BYPASS `propOf`
          // rather than speed it up, so that term is addressable from here after all.
          //
          // AND AT ITEM 1446 THE HYPOTHESIS WAS CONFIRMED AND THIS COMMENT'S CONCLUSION IS
          // REFUTED ON ITS OWN TERMS. Megamorphism adds **104.9 ns/row (38.8% of the gap)** on top of
          // the machinery's 52.1%, so **90.9% is explained** and 24.6 ns/row is left. Every probe arm
          // walks `g.vertices` -> `v.adjFrom.get('E')` -> `edge.to` in the identical order on the
          // identical fixture, so THE ACCESS PATTERN IS A CONSTANT across the table: the 270 ns/row
          // spread is machinery and inline-cache state, not locality.
          //
          // A specialized row builder does not make `propOf` cheaper or `item.fn` monomorphic — it
          // BYPASSES both, reading `far.properties[key]` from one site that sees one hidden class.
          // Target: **18.9%**, not the ~44% first recorded here — corrected at item 1447, which
          // BUILT the specialization and split the two halves. Item 1446's poly arm replaced the
          // predicate AND the projection together; the projection half alone is 120 ns/row (18.9%)
          // and the predicate path carries 178.4. Item 1429 named it, 1444/1445/1446 priced it,
          // 1447 built it — and measured -4.8%/+0.7%, because a hoisted local holding one of two
          // closures makes `buildRow(...)` ONE bytecode site that every compile flows through, so
          // it goes polymorphic and hands back exactly what the specialization saved. A sibling
          // `return (graph, params) => {...}` with the read INLINE is the shape that can work.
          //
          // The original conclusion still holds for what it measured; it just does not follow from a
          // ladder. Same error shape as item 1437's CSE claim, corrected the same tick.
          rows.push({ [rowKey]: far.properties[key] ?? null });
        }
      }

      return rows;
    };
  }

  return (graph, params) => {
    // DECLINE when the FAR end can seek an index, and let the general path answer.
    //
    // `carriedWhere` accepts a clause `WHERE` only if it reads the far variable, so this walk
    // takes precisely the filters it is worst at: a far-reading filter cannot reject a start
    // vertex before expanding it, and the end it constrains — the seekable one — is not the end
    // this walk drives. A filter reading only the START already declines here and reaches the
    // general path's seed, which is why that spelling was fast all along. Measured on 20,000
    // users, `name` indexed (audit item 177):
    //
    //   (u)-[:FOLLOWS]->(x:User) WHERE x.name = $n RETURN u.name     3966.1us  <- this walk
    //   (u)-[:FOLLOWS]->(x:User {name: $n}) RETURN u.name            3531.5us  <- this walk
    //   (x:User {name: $n})<-[:FOLLOWS]-(u) RETURN u.name              35.3us  <- general path
    //   (x:User) WHERE x.name = $n MATCH (u)-[:FOLLOWS]->(x) …         40.7us  <- general path
    //   (u:User)-[:FOLLOWS]->(x) WHERE u.name = $n RETURN x.name       49.6us  <- general path
    //
    // 97x between a query and the SAME query with its arrow flipped. Adding `LIMIT 1` also made
    // it fast (43.3us) for the same reason: the projection guard rejects a paged projection, so
    // the query fell through to the path that seeds.
    //
    // NARROWER BY A MARGIN, and the margin is measured rather than assumed. "Narrower than the
    // source" is the guard `hopSeek` and `buildNodeCount` use, and it is WRONG here: those
    // choose between two walks with the same per-element cost, while this chooses between a walk
    // that builds no rows and a path that builds one per match. The fused walk is FLAT in the
    // filter's selectivity (it visits every edge of the start source either way); the general
    // path costs about 1.2us per matched far vertex. 20,000 users, 40,000 edges, each spelling
    // forced both ways:
    //
    //   far matches   declining   fused walk
    //             2        43.4      3871.8   decline, 89x
    //            10        60.3      3897.0   decline, 65x
    //           100       187.4      3827.5   decline, 20x
    //          1000      1092.7      3970.4   decline, 3.6x
    //         10000     13998.5      4527.5   FUSED, 3.1x
    //
    // So the crossover is near 3,250 of 20,000 and a plain `narrowest < source` guard sends the
    // last row the wrong way — it was written that way first and measured 13430us against the
    // 4272 it replaced, a 3.1x REGRESSION on an indexed-but-unselective filter. Dividing by 8
    // puts the threshold at 2,500 for this source: inside the region where declining still wins
    // by 3.6x, and clear of the one where it loses.
    if (cfar !== undefined) {
      const env: EvalEnv = { binding: new Map<string, unknown>(), params, graph };
      let narrowest = Infinity;

      for (const candidate of indexCandidates(graph, cfar, env)) {
        narrowest = Math.min(narrowest, candidate.count);
      }

      if (narrowest * SEEK_MARGIN < candidateCount(graph, startLabel)) {
        return null;
      }
    }

    // Drive whichever end enumerates fewer vertices — a PER-CALL decision, since bucket sizes are
    // a runtime property of the graph, so the inner loop below pays nothing for the choice. One
    // early return rather than a restructuring, which keeps that loop byte-for-byte: item 159
    // measured 1.6x on the hot shape from adding even a branch inside it. See `hopDrivesFar`.
    if (!forceStartDriven && hopDrivesFar(graph, startLabel, farLabel)) {
      return farDriven(graph, params);
    }

    const rows: Row[] = [];
    const binding = new Map<string, unknown>();
    // A VACUOUS FAR LABEL IS DROPPED, ONCE PER CALL — see the inline start-driven walk above for
    // the measurement and the reasoning. On this walk it is worth more, because the shapes that
    // reach it may read ONLY the start: `MATCH (a:P)-[:E]->(b:P) RETURN min(a.k) AS c` measured
    // 20.38 ms against 8.14 for the same query written `->(b)`, two spellings of one question
    // over a graph where every vertex carries `P` — 2.5x for a label test that cannot fail.
    const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;

    for (const v of candidateVertexSource(graph, startLabel)) {
      const bucket = (out ? v.adjFrom : v.adjTo)?.get(typeName);

      if (bucket === undefined) {
        continue;
      }

      if (startVar !== undefined) {
        binding.set(startVar, v);
      }

      for (const edge of bucket) {
        const far: Vertex = out ? edge.to : edge.from;

        if (fl !== undefined && !matchesLabel(far, fl)) {
          continue;
        }

        binding.set(farVar, far);

        if (farPred !== undefined && !satisfies(far, farPred, binding, params, graph)) {
          continue;
        }

        if (gate !== undefined && asTruth(gate({ binding, params, graph })) !== true) {
          continue;
        }

        // REJECTED HERE AND AT EVERY OTHER PER-EDGE `projectRow` IN THIS FILE (item 839): item
        // 835's direct read, lifting `a.k`/`b.k` items to read the endpoint the loop already
        // holds instead of going through the binding and the compiled closure. It APPLIES — this
        // walk holds `v` and `far` at once, so item 832's "a multi-variable projection has no
        // single element to read from" is false here, as item 838 showed it is for `FOR`. It is
        // not worth taking, and a width ladder is what says so. Min of three rounds, 60,000
        // vertices at 4 edges each, 240,000 rows:
        //
        //   items     1       2       4      ns/row
        //           295.0   294.9   311.7    the START-driven walk, this one
        //                           73.6     `RETURN b.k` alone -> the far-driven template walk
        //
        // A projection item costs ~5.6 ns here, so at width 2 the whole addressable term — one
        // `env`, two binding reads, one `set` — is about 14 ns of 295, under 5%, which is below
        // the ±8% this corpus's own controls measure (item 838). Against a change spanning seven
        // call sites, that is not a trade.
        //
        // The ladder also says where the cost IS. This walk is 4.0x the far-driven one (295
        // against 73.6) and the projection is ~2% of its row, so the gap is the far-vertex
        // pointer chase in EDGE order that `farDrivenHopWalk`'s own comment prices at ~180 ns,
        // plus the loss of its template hoist. Neither is reachable from here: with `needsStart`
        // there is no per-vertex template to hoist, and `farDrivenFilteredHopWalk` already offers
        // the far-outer ordering, which `hopDrivesFar` declines when the two labels are the same
        // size because the locality it gains on the far end it loses on the start. Optimize the
        // ACCESS PATTERN or nothing; the projection is not the cost.
        //
        // CORRECTED AT ITEM 1445: "~2% of its row" is the LADDER'S SLOPE, not the
        // intercept, and the intercept is **92.6 ns/row (~15% of this row)**. A width ladder prices
        // the MARGINAL item (5.6 ns); it cannot price going through the generic machinery for the
        // FIRST one. Measured against a hand floor on the identical walk and access pattern
        // (`gql-filtered-hop-floor-probe.mjs`, `floor` vs `floor-engine-shaped`, four rounds):
        //
        //   floor                 322.1 ns/row   lean hand walk, direct `far.properties[k]`
        //   floor-engine-shaped   414.7          + `binding.set`, a fresh `env`, a generic item
        //                                          fn, a `propOf`-shaped accessor, a row object
        //   engine                614.8
        //
        // So the machinery is real and above this file's ~10% toll — but it is only **31.6% of the
        // engine-to-floor gap**, and **200 ns/row is still unexplained** by walk, predicate
        // arithmetic or projection. Leading hypothesis, NOT yet measured: `propOf` profiles at
        // 24.1% here (148 ns/row) while the probe's two-call-site twin is far cheaper, which is
        // call-site diversity rather than the function's own work — the effect
        // `ts-closure-size-is-load-bearing` records. A specialized row builder would BYPASS `propOf`
        // rather than speed it up, so that term is addressable from here after all.
        //
        // AND AT ITEM 1446 THE HYPOTHESIS WAS CONFIRMED AND THIS COMMENT'S CONCLUSION IS
        // REFUTED ON ITS OWN TERMS. Megamorphism adds **104.9 ns/row (38.8% of the gap)** on top of
        // the machinery's 52.1%, so **90.9% is explained** and 24.6 ns/row is left. Every probe arm
        // walks `g.vertices` -> `v.adjFrom.get('E')` -> `edge.to` in the identical order on the
        // identical fixture, so THE ACCESS PATTERN IS A CONSTANT across the table: the 270 ns/row
        // spread is machinery and inline-cache state, not locality.
        //
        // A specialized row builder does not make `propOf` cheaper or `item.fn` monomorphic — it
        // BYPASSES both, reading `far.properties[key]` from one site that sees one hidden class.
        // Target: **18.9%**, not the ~44% first recorded here — corrected at item 1447, which
        // BUILT the specialization and split the two halves. Item 1446's poly arm replaced the
        // predicate AND the projection together; the projection half alone is 120 ns/row (18.9%)
        // and the predicate path carries 178.4. Item 1429 named it, 1444/1445/1446 priced it,
        // 1447 built it — and measured -4.8%/+0.7%, because a hoisted local holding one of two
        // closures makes `buildRow(...)` ONE bytecode site that every compile flows through, so
        // it goes polymorphic and hands back exactly what the specialization saved. A sibling
        // `return (graph, params) => {...}` with the read INLINE is the shape that can work.
        //
        // The original conclusion still holds for what it measured; it just does not follow from a
        // ladder. Same error shape as item 1437's CSE claim, corrected the same tick.
        rows.push(projectRow(proj, binding, params, graph));
      }
    }

    return rows;
  };
};

/**
 * Exactly one DISTINCT item, and nothing that needs the whole set in hand.
 *
 * ONE item is the load-bearing condition: the dedup key is then `valueKey` of that single
 * value, so a duplicate costs neither a row object nor a `rowKey`. With two items the row
 * itself is the key and there is nothing to save.
 */
/**
 * One projected item. Neither `ORDER BY` nor paging is refused here — both are decided together
 * in `sortOf`, which needs the projected expression to judge them, and paging is allowed ONLY
 * alongside an accepted sort (see the note there).
 */
const oneItemProjection = (proj: CProjection): boolean => !proj.star && proj.items.length === 1;

const distinctOneItem = (proj: CProjection): boolean =>
  proj.distinct && !proj.aggregating && oneItemProjection(proj);

/** Is a window present at all? Paging is only ever taken alongside an accepted sort. */
const hasWindow = (proj: CProjection): boolean =>
  proj.skip !== undefined || proj.limit !== undefined;

/**
 * The single `ORDER BY` key this walk can honour, or `'decline'`.
 *
 * Sorting a dedup by its OWN projected value is a sort of the ANSWER — at most as many rows as
 * the walk returns — so doing it afterwards is free, and the general path charged a full
 * materialize-and-sort of every input row for it:
 *
 *     MATCH (n:P) RETURN DISTINCT n.age AS a                 13.90ms
 *     MATCH (n:P) RETURN DISTINCT n.age AS a ORDER BY a     142.64ms   10.3x to sort 90 rows
 *
 * The two orders agree, and that is the whole argument for doing this: when the sort key IS the
 * projected value, every row in a dedup group shares the key, so the general path's
 * sort-then-dedup keeps the same representative (they are identical rows) and emits the groups in
 * key order — which is what dedup-then-sort gives. A sort key the projection does NOT carry is a
 * different question and declines: `RETURN DISTINCT n.age AS x ORDER BY n.name` sorts the INPUT
 * rows by name and dedupes after, which no post-sort of the output can reproduce.
 *
 * The key is accepted when it is the output column by name — which also covers an alias that
 * SHADOWS a pattern variable, since the output column wins there (`MATCH (a:P) RETURN DISTINCT
 * a.age AS a ORDER BY a` sorts by the age) — or when it is structurally the projected expression,
 * the `ORDER BY n.age` spelling of the same thing.
 *
 * Refused, each for its own measured reason:
 *
 *   - **more than one key.** The order cannot differ — the output rows are already distinct in
 *     the first key, so no tie exists for a later key to break — but a later key is still
 *     EVALUATED per row and can RAISE (`ORDER BY a, 1/0` throws), and a walk that never
 *     evaluates it would swallow that. The bound is raise parity.
 *   - **`SKIP`/`LIMIT` WITHOUT an `ORDER BY`.** The general path is LAZY there, and a `LIMIT`
 *     stops it after the first few distinct values: `RETURN DISTINCT n.age AS a LIMIT 5` is
 *     0.05ms against the walk's 13.90ms, because the walk scans the whole bucket. Taking that
 *     would be a ~280x REGRESSION, so an un-ordered window stays with the general path.
 *
 * With an accepted sort, paging IS taken (item 191): neither path can exit early once a sort is
 * in the way, and the general path charged a full materialize-and-sort of every input row for it
 * — `RETURN DISTINCT n.age AS a ORDER BY a LIMIT 5` was 138.83ms against the 14.11ms the same
 * query without the `LIMIT` already costs. The window is applied AFTER the sort, by the tally's
 * own `pageGroups`, and `pageIsEmpty` guards `LIMIT 0`: the general path returns `[]` from
 * `applyProjection` BEFORE projecting anything, so a walk that ran first and sliced after would
 * raise where the query does not — `LET a = 1/(n.n - 10) … LIMIT 0` is `[]` while the same query
 * at `LIMIT 1` raises.
 */
const sortOf = (
  proj: CProjection,
  projection: Projection,
  source: Expr,
): { descending: boolean; nullsFirst: boolean | undefined } | 'decline' | undefined => {
  const keys = projection.orderBy;

  if (keys === undefined || keys.length === 0) {
    // No sort, so no window either — an un-ordered page stays with the lazy general path for
    // the raise-parity reason above. The two decisions live together because they are one rule.
    return hasWindow(proj) ? 'decline' : undefined;
  }

  if (keys.length !== 1) {
    return 'decline';
  }

  const [key] = keys;
  const outName = proj.items[0].name;
  const isOutputColumn = key.expr.kind === 'var' && key.expr.name === outName;

  if (!isOutputColumn && !sameGroupingExpr(key.expr, source)) {
    return 'decline';
  }

  return { descending: key.descending, nullsFirst: key.nullsFirst };
};

/**
 * `RETURN count(DISTINCT <e>)` asks for the SIZE of the dedup the walk already builds, so it is
 * the same question with the rows thrown away — and it went through the general pipeline instead:
 *
 *     MATCH (n:P) RETURN DISTINCT n.age AS x            5.1ms
 *     MATCH (n:P) RETURN count(DISTINCT n.age) AS c    65.8ms     13x
 *     MATCH (a:P)-[:KNOWS]->(f) RETURN count(DISTINCT f.age)   847ms against the walk's 88ms
 *
 * The cost is the PIPELINE, not the aggregate: `count(*)` forced down the same path is 84.3ms
 * with no `map`, no `filter` and no dedup in it at all, which is MORE than the DISTINCT version.
 * So optimizing the fold would have bought nothing and the walk is the whole answer (item 196).
 *
 * Returns the ARGUMENT expression, which is what the walk evaluates — the item's own compiled
 * closure is the aggregate, and folds over a group this path never builds.
 */
const countDistinctArg = (proj: CProjection, projection: Projection): Expr | undefined => {
  if (
    proj.star ||
    proj.distinct ||
    proj.having !== undefined ||
    projection.groupBy !== undefined ||
    proj.items.length !== 1 ||
    proj.orderBy.length !== 0 ||
    proj.skip !== undefined ||
    proj.limit !== undefined
  ) {
    return undefined;
  }

  const e = projection.items[0].expr;

  // `count(DISTINCT e)` exactly: one argument, DISTINCT set, and not the `count(*)` star form —
  // which has its own shortcut and a different answer (it counts rows, not distinct values).
  if (e.kind !== 'func' || e.name !== 'count' || !e.distinct || e.star || e.args.length !== 1) {
    return undefined;
  }

  return e.args[0];
};

/**
 * `RETURN <k> GROUP BY <k>` with no aggregate IS `RETURN DISTINCT <k>` — one row per distinct
 * value of `k`, projecting `k`, in first-seen group order, which is the same first-seen order
 * `DISTINCT` keeps. So it can take the same walk, and it was not:
 *
 *     MATCH (n:P) RETURN DISTINCT n.k AS a               1.12ms
 *     MATCH (n:P) LET a = n.k RETURN a GROUP BY a        6.55ms
 *
 * 5.8x for the spelling ISO pushes you toward, since `GROUP BY` takes a BOUND NAME and a `LET`
 * is the only way to give the key one (audit item 188).
 *
 * Three conditions are load-bearing, not conservative:
 *
 *   - **exactly ONE grouping element.** `RETURN a GROUP BY a, b` yields one row per `(a, b)`
 *     pair, so the projected `a` REPEATS — that is not distinct and must not be rewritten.
 *   - **the projected item IS that element.** `RETURN b GROUP BY a` projects a representative
 *     row's `b`, which is not a dedup of anything.
 *   - **no `HAVING`.** It filters whole groups after aggregation, and the walk has no groups to
 *     filter. (`having` also forces `aggregating` on with no `GROUP BY` at all, which the
 *     one-element requirement already excludes.)
 */
const groupingIsDistinct = (proj: CProjection, projection: Projection): boolean => {
  if (!proj.aggregating || proj.distinct || proj.having !== undefined || !oneItemProjection(proj)) {
    return false;
  }

  const keys = projection.groupBy;

  if (keys?.length !== 1 || proj.items[0].isAgg) {
    return false;
  }

  return sameGroupingExpr(keys[0], projection.items[0].expr);
};

/** The far end named, and the relationship plain and unnamed (nothing to bind per edge). */
/**
 * The REL is plain, and its variable — if it has one — is read NOWHERE this shape covers.
 *
 * It used to demand that the far NODE be named too, and `distinctShape` demanded a named start,
 * which made two spellings of one question cost 17x apart: `MATCH (:Person)-[:KNOWS]->(b)
 * RETURN DISTINCT b.age` fell to the general path at 964 ms where the `(a:Person)` spelling took
 * the walk at 56 (item 485). Nothing can REFERENCE an unnamed end, so the name was never needed
 * for the end the projection does not read — the keyed end is named by the expression itself,
 * which `onStart`/`onFar` below already require.
 */
const plainUnnamedRel = (
  hop: { rel: { variable?: string } } | undefined,
  // Everything the walk would have to evaluate: the projection, the clause `WHERE`, and the
  // `LET` of the three-clause form. A mention in ANY of them declines.
  mentions: readonly (Projection | Expr | undefined)[],
): boolean => {
  if (hop === undefined) {
    return true;
  }

  if (!plainRel(hop.rel as never)) {
    return false;
  }

  const relVar = hop.rel.variable;

  // A rel VARIABLE nothing reads is servable: this walk never binds the edge, so the variable's
  // only effect would be through a read, and there is none. Refusing it outright made
  // `MATCH (:Person)-[r:KNOWS]->(b) RETURN DISTINCT b.age` cost 1050 ms where the same query
  // without the `r:` cost 55 — 19x for a name nobody uses (item 486). Item 485's mutation run
  // is what identified the guard as conservative: its mutant answered correctly everywhere.
  //
  // BELT-AND-BRACES, and measured as such. The check FIRES on five shapes (a projection,
  // `WHERE` or `LET` reading `r.w`, …) but every one of them is ALSO refused by the rules
  // below — `reads` must be exactly one end's variable, `whereReadsOnly` refuses a `WHERE`
  // naming anything else, and `sourceFor` refuses a `LET` the projection does not use. Dropping
  // this line passed all 72 DISTINCT tests, so it earns no test of its own; it stays because
  // this walk CANNOT bind an edge, and the cost of being wrong here is a silent wrong answer
  // rather than a slow one.
  //
  // It does NOT close item 444's subquery hole, and an earlier version of this comment claimed
  // it did: `mentionsName` does not look inside a subquery expression, which a probe showed
  // directly — `RETURN DISTINCT COUNT { MATCH (a)-[r:T]->(z) }` does not fire this check at all
  // and is refused somewhere else. Recording that rather than leaving a false reassurance.
  return relVar === undefined || mentions.every((m) => m === undefined || !mentionsName(m, relVar));
};

/** Does `where` read nothing but `only`? A name it does not recognize counts against it. */
const whereReadsOnly = (where: Expr | undefined, only: string): boolean => {
  if (where === undefined) {
    return true;
  }

  for (const name of freePredicateVars(where)) {
    if (name !== only) {
      return false;
    }
  }

  return true;
};

/**
 * The pieces `detectDistinctProjection` needs, or `null` if the shape does not fit. Split out
 * so the detector stays under the complexity gate — the same split `groupedClauses` has from
 * its own detector, and for the same reason.
 */
type DistinctShape = {
  /** Evaluates the projected value against the walked element. */
  evalFn: CReturnItem['fn'];
  /** The output column, which stays the RETURN item's name even when `evalFn` came from a `LET`. */
  outName: string;
  /** The expression `evalFn` was compiled from — what decides which end the walk visits. */
  source: Expr;
  keyedVar: string;
  onStart: boolean;
  startLabel: LabelExpr | undefined;
  farLabel: LabelExpr | undefined;
  adjacency: Adjacency | undefined;
  gatePred: CPredicate | undefined;
  /** A single `ORDER BY` over the projected value, applied to the walk's own output. */
  sort: { descending: boolean; nullsFirst: boolean | undefined } | undefined;
  /** `SKIP`/`LIMIT`, present only alongside a sort, applied AFTER it. */
  skip: CountValue | undefined;
  limit: CountValue | undefined;
};

/**
 * The lone `LET` of the three-clause form, resolved against its compiled twin — or `null` when
 * the shape is not `MATCH / LET / RETURN` with exactly one bound name.
 */
const soleLet = (
  mid: Clause | undefined,
  cmid: CClause | undefined,
): { var: string; expr: Expr; fn: CReturnItem['fn'] } | null => {
  // ONE item, and that bound is load-bearing rather than merely conservative: a `LET` may bind
  // the SAME name twice (`LET a = n.k, a = 1` is accepted and the LAST definition wins), so
  // resolving a projected name against `items[0]` would evaluate a definition that has been
  // overwritten. Relaxing this returns `n.k`'s values where the answer is `1` — and all 1098
  // gql tests pass while it does, which is why the bound carries this note (audit item 187).
  if (mid?.kind !== 'let' || mid.items.length !== 1 || cmid?.kind !== 'let') {
    return null;
  }

  const [item] = mid.items;
  const [citem] = cmid.items;

  return citem === undefined ? null : { var: item.var, expr: item.expr, fn: citem.expr };
};

/**
 * `MATCH [LET] RETURN` resolved to its three pieces, or `null`. Split out for the same reason
 * `distinctShape` itself was split from its detector: the complexity gate.
 *
 * Two clauses, or three with a single `LET`. `groupedClauses` already accepts both, for the
 * same reason: `GROUP BY` takes a BOUND NAME, so a `LET` is the only way ISO lets you name the
 * key, and a reader who has written one naturally writes the DISTINCT spelling the same way.
 * Measured, 200,000 nodes and 90 distinct values, spellings of ONE question:
 *
 *     RETURN DISTINCT n.age AS a                             11.91ms
 *     LET a = n.age RETURN a, count(*) AS c GROUP BY a        8.61ms
 *     LET a = n.age RETURN DISTINCT a                       108.17ms   <- this one
 *
 * 9.1x across spellings that must cost the same (audit item 187).
 */
const distinctHead = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  mode: 'rows' | 'count',
): {
  m: Extract<Clause, { kind: 'match' }>;
  proj: CProjection;
  ret: Extract<Clause, { kind: 'return' }>;
  bound: ReturnType<typeof soleLet>;
  countArg: Expr | undefined;
} | null => {
  if (clauses.length !== 2 && clauses.length !== 3) {
    return null;
  }

  const three = clauses.length === 3;
  const [m, mid, last] = clauses;
  const ret = three ? last : mid;
  const cret = compiled[three ? 2 : 1];
  const bound = three ? soleLet(mid, compiled[1]) : null;

  if (three && bound === null) {
    return null;
  }

  if (m.kind !== 'match' || m.optional || m.patterns.length !== 1 || ret?.kind !== 'return') {
    return null;
  }

  if (cret?.kind !== 'return') {
    return null;
  }

  // `count` mode has its own single acceptor; `rows` mode takes either spelling of the same
  // question — an explicit `DISTINCT` over one item, or a `GROUP BY` with no aggregate whose one
  // projected item IS the grouping element.
  const countArg = mode === 'count' ? countDistinctArg(cret.projection, ret.projection) : undefined;

  if (mode === 'count') {
    if (countArg === undefined) {
      return null;
    }
  } else if (
    !(distinctOneItem(cret.projection) || groupingIsDistinct(cret.projection, ret.projection))
  ) {
    return null;
  }

  return { m, proj: cret.projection, ret, bound, countArg };
};

/**
 * What the walk evaluates per element.
 *
 * Under a `LET` it is the bound expression, already compiled. In `count` mode it is the
 * aggregate's ARGUMENT — `item.fn` there is the aggregate closure, which folds over a group this
 * path never builds. Otherwise it is the projected item itself.
 *
 * Its own function because `distinctShape` is at the complexity gate; the three cases are one
 * decision and belong together rather than spread through that function.
 */
/**
 * The expression the walk evaluates against each element, or `null` to decline.
 *
 * In `count` mode the projected item is the AGGREGATE; what reads the element is its argument,
 * and every rule from here on — which end is visited, the gate, the sort — applies to that
 * argument exactly as it would to a bare projection.
 *
 * Under a `LET` the projected item must be EXACTLY the bound name, and then the `LET`'s own
 * expression is the one that reads the element. Anything else declines: a projection mixing the
 * bound name with another read (`RETURN DISTINCT a + n.age`) is not one expression over one end,
 * and a projection that ignores the `LET` entirely keeps going to the general path — which is
 * also what `distinct-projection.test.ts` relies on, since its `viaGeneral` helper forces that
 * path by inserting a dead `LET _z = 1`.
 */
const sourceFor = (
  ret: Extract<Clause, { kind: 'return' }>,
  bound: ReturnType<typeof soleLet>,
  countArg: Expr | undefined,
): Expr | null => {
  const projExpr = countArg ?? ret.projection.items[0].expr;

  if (bound === null) {
    return projExpr;
  }

  return projExpr.kind === 'var' && projExpr.name === bound.var ? bound.expr : null;
};

/**
 * The property key when the walked expression is exactly `<keyedVar>.<key>`, else undefined.
 *
 * `evalFn` is the GENERIC compiled expression, so it reads its element back out of the binding:
 * `(env) => propOf(env.binding.get(variable), key)`. The walk has the element in hand, so that
 * costs a `Map.set` here and a `Map.get` inside the evaluator per vertex, purely to hand the
 * element over. For `RETURN DISTINCT n.age` — the overwhelmingly common shape, and the whole
 * `count distinct` / `top distinct values` / `distinct + order by` bench family — the value is
 * one property read and the binding is not otherwise wanted.
 *
 * Sound because `sourceFor` and `evaluatorFor` are exactly parallel: `source` IS the AST that
 * `evalFn` was compiled from, in all three of their cases (a bare projection, a `LET`-bound
 * expression, and a `count` argument). So for a `prop` over the keyed variable, `propOf(el, key)`
 * is the same call the generic path makes, with the same undefined-to-null coalescing.
 */
const directPropKey = (source: Expr, keyedVar: string): string | undefined =>
  source.kind === 'prop' && source.variable === keyedVar ? source.key : undefined;

const evaluatorFor = (
  item: CReturnItem,
  bound: ReturnType<typeof soleLet>,
  countArg: Expr | undefined,
): CReturnItem['fn'] => {
  if (bound !== null) {
    return bound.fn;
  }

  return countArg === undefined ? item.fn : compileExpr(countArg);
};

const distinctShape = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  mode: 'rows' | 'count' = 'rows',
): DistinctShape | null => {
  const head = distinctHead(clauses, compiled, mode);

  if (head === null) {
    return null;
  }

  const { m, proj, ret, bound, countArg } = head;
  const [pattern] = m.patterns;

  if (pattern.pathVar !== undefined || pattern.segments.length > 1) {
    return null;
  }

  const { start } = pattern;
  const hop = pattern.segments.length === 1 ? pattern.segments[0] : undefined;
  const far = hop?.node;

  if (!plainUnnamedRel(hop, [ret.projection, m.where, bound?.expr])) {
    return null;
  }

  // May be `undefined` for an anonymous start: `onStart` below then cannot hold, so the shape
  // has to be keyed on the far end or decline.
  const startVar = start.variable;

  // In `count` mode the projected item is the AGGREGATE; what the walk evaluates is its
  // argument, and every rule below — the `LET` substitution, which end is read, the gate — then
  // applies to that argument exactly as it applies to a bare projection.
  const source = sourceFor(ret, bound, countArg);

  if (source === null) {
    return null;
  }

  const sort = sortOf(proj, ret.projection, source);

  if (sort === 'decline') {
    return null;
  }

  // The projected expression must read exactly ONE end, which is the element the walk
  // evaluates it against. A CONSTANT projection (no reads) dedupes to a single row and is
  // left to the general path rather than reasoned about with an empty binding.
  const reads = freePredicateVars(source);
  const onStart = startVar !== undefined && reads.size === 1 && reads.has(startVar);
  const onFar =
    hop !== undefined && reads.size === 1 && far?.variable !== undefined && reads.has(far.variable);

  if (!onStart && !onFar) {
    return null;
  }

  const keyedVar = onStart ? startVar : (far?.variable as string);
  const keyed = onStart ? start : (far as NonNullable<typeof far>);
  const other = onStart ? far : start;

  // The NON-keyed end is not visited by the evaluation, so it may carry nothing but a label.
  if (other !== undefined && !plainNode(other)) {
    return null;
  }

  if (!plainNode(keyed)) {
    return null;
  }

  // A clause `WHERE` reading only the keyed end is carried; anything else declines.
  const { where } = m;

  if (!whereReadsOnly(where, keyedVar)) {
    return null;
  }

  const gatePred = where === undefined ? undefined : compilePredicate(undefined, where);
  const startLabel = start.label;

  if (startLabel !== undefined && startLabel.kind !== 'label') {
    return null;
  }

  const [item] = proj.items;
  const evalFn = evaluatorFor(item, bound, countArg);

  const adjacency: Adjacency | undefined =
    hop === undefined
      ? undefined
      : { direction: hop.rel.direction, ...(hop.rel.label ? { label: hop.rel.label } : {}) };
  const farLabel = far?.label;

  // The column name comes from the RETURN item either way — the `LET` names a binding, not an
  // output column, so `LET a = n.age RETURN DISTINCT a` yields a column `a` and not `n.age`.
  return {
    evalFn,
    outName: item.name,
    source,
    keyedVar,
    onStart,
    startLabel,
    farLabel,
    adjacency,
    gatePred,
    sort,
    skip: proj.skip,
    limit: proj.limit,
  };
};

/**
 * `MATCH <node or 1-hop> RETURN DISTINCT <one expression over one end>` — dedupe by the
 * projected VALUE while walking, building a row only for each new one.
 *
 * ### Why
 *
 * `DISTINCT` is applied in `applyProjection` AFTER projection: every row is built, then
 * `rowKey`'d, then filtered. So a hop that yields 1,000,000 rows and 90 distinct values built
 * a million row objects and a million row keys to return ninety. Priced against native, which
 * this pass had never compared on the dedup family:
 *
 *     MATCH (a:Person)-[:KNOWS]->(x) RETURN DISTINCT x.age    ts 1153.3ms   native   7.4ms
 *     MATCH (n:Person) RETURN DISTINCT n.age                  ts  215.0ms   native   0.4ms
 *
 * A single projected item is the condition that makes this possible: the dedup key can then be
 * `valueKey` of the one value, so neither the row object nor `rowKey` is needed for a
 * duplicate. With two items the row itself is the key and nothing is saved, so it declines.
 *
 * Order is FIRST-SEEN in both paths — the general one keeps the first occurrence in stream
 * order, and a `Map`'s insertion order gives the same thing provided the walk meets elements
 * in the general path's order, which is `candidateVertices` then `expand` (item 142 had to
 * learn that the hard way, with a 7.4x given back for getting the order wrong).
 *
 * The filter is carried in the same change, per item 141's lesson, when it reads only the same
 * end as the projection.
 */
/** A simple directed single-type hop, resolved once per query. */
type DirectHop = { forward: boolean; type: string };

/**
 * The FAR-driven walk, and when it is allowed.
 *
 * `MATCH (a)-[:T]->(f) RETURN DISTINCT f.k` asks for the distinct `f.k` over every far vertex
 * REACHED. Walking edges costs one endpoint resolution each — ~180ns, measured as the whole of
 * the far-keyed dedup's remaining 284.5ms over a million edges (item 194). Asked from the far
 * end instead, a far vertex is reached exactly when it has at least one in-edge of the type, so
 * the question is one adjacency lookup per FAR VERTEX: 200,000 instead of 1,000,000, with the
 * property read and the dedup once per vertex rather than once per edge.
 *
 * Two conditions, and they are `farWalkFits`'s own (see `shortcuts.ts`), for the same reasons:
 *
 *   - **the START side must be unconstrained.** An in-edge says a far vertex is reached from
 *     SOME source; it cannot say the source matched a label. A vacuous start label — one every
 *     vertex carries — is the case where that distinction does not exist, and it is a RUNTIME
 *     property of the graph, so this is chosen per call exactly as the count walks are.
 * Item 195 ALSO required a sort, because the two walks meet elements in different orders and an
 * un-ordered query's row order was being treated as a contract. **That requirement is gone (item
 * 198), by decision**: row order without an `ORDER BY` is UNSPECIFIED in this engine, the same as
 * SQL without one — so the far walk may reorder an un-ordered dedup, and the tests that pinned
 * that order now compare as multisets and say why. A query WITH a sort is unaffected either way,
 * since the sort determines the order and ties are rows with the same single projected value.
 *
 * What this does NOT touch: the grouped count's FIRST-SEEN group order, which the code calls a
 * pinned contract both engines keep, and a sorted query's order. Only the row order of an
 * explicitly un-ordered dedup moved.
 *
 * What it does NOT need, unlike the counting twin: single-type edges. That twin sums bucket
 * SIZES, so an edge in two buckets would be counted twice; this one only asks whether a bucket
 * exists (audit item 195).
 */
/**
 * EXPORTED FOR ITS OWN TEST at item 2626. Forcing this FALSE — every hop projection driven from
 * the START side — fails ZERO of 5,763 rows; forcing it TRUE fails 202. Slow, never wrong, and
 * invisible to both an answer and a `compileLinear` route assertion.
 */
export const farDrivenFits = (
  graph: Graph,
  direct: DirectHop | undefined,
  onStart: boolean,
  startLabel: LabelExpr | undefined,
): boolean =>
  direct !== undefined && !onStart && (startLabel === undefined || vacuousLabel(graph, startLabel));

/**
 * Module scope, not inline in the returned closure, which is the hot one: this file has
 * measured a 1.17x cost on an UNRELATED shape from growing that closure (item 119). The
 * closure dispatches; the walks live out here.
 */
/**
 * Everything the two walks read off the SHAPE, bundled: it is computed once per query, and one
 * object beats threading eight arguments through both of them.
 */
type WalkPlan = {
  startLabel: LabelExpr | undefined;
  farLabel: LabelExpr | undefined;
  adjacency: Adjacency | undefined;
  direct: DirectHop | undefined;
  needsFar: boolean;
  onStart: boolean;
};

const walkFarSide = (graph: Graph, plan: WalkPlan, take: (el: Vertex) => void): void => {
  const { farLabel } = plan;
  const direct = plan.direct as DirectHop;

  // THE REACH TEST FROM THE CSR'S DEGREE (item 2801). `far.adjTo.get(type)` per candidate cost ~200 ns
  // a vertex — 42 ms over 200,000 on the bench row — where `off[v + 1] !== off[v]` reads two ints:
  // 2.9 ms warm. But a COLD build is O(|V| + |E|) and the walk it replaces is O(|V|), so a first ask
  // measured 84 -> 190 ms at degree 5. So the tables are used only when already built or when the
  // shape's ask history says a build amortizes — item 1889/2093's policy, under `csrHopRoute`'s own
  // key for these exact tables, so the two routes share one ask count.
  const inward = direct.forward;
  const types = [direct.type];

  if (
    farLabel === undefined &&
    (csrIsBuilt(graph, inward, types) ||
      csrAskedBefore(graph, `hop:${inward ? '<' : '>'}${direct.type}`))
  ) {
    const { off, order } = csrFor(graph, inward, types);

    for (let v = 0; v < order.length; v += 1) {
      if (off[v + 1] !== off[v]) {
        take(order[v]);
      }
    }

    return;
  }
  // The MIRROR index of the start-driven walk's: an out-hop's edges arrive at the far vertex,
  // so they are in its IN-adjacency.

  // REJECTED, WITH ITS NUMBERS (item 1587): splitting this into TWO loops, one reading `adjTo`
  // and one `adjFrom`, so the ternary below stops putting two different getters at ONE
  // property-access site and each access stays monomorphic.
  //
  // A micro-ladder nominated it loudly — `bucket` (a bare `adjTo?.get(type)`) at 18.1 ns/vertex
  // against `dirbranch` (the same with the ternary) at 46.7, so ~28 ns/vertex on a loop that runs
  // once per far vertex. THAT NOMINATION DID NOT SURVIVE REPETITION: four rounds each read
  // `bucket` 36.0/33.3/34.1/36.7, `dirbranch` 46.7/52.1/**17.2**/50.0 and a hand-written split loop
  // 38.4/**16.9**/20.8/34.9 — all bimodal across a 3x range, so the original 18-vs-47 was one mode
  // read against another. The per-vertex mechanisms are below this instrument's resolution.
  //
  // Judged end to end instead, where the instrument is tighter, eight rounds each on asserted
  // builds of `MATCH (a:P)-[:E]->(b) RETURN count(DISTINCT b)` over 50,000 vertices / 150,000 edges:
  //
  //     PRE   7.551 8.010 6.751 7.328 7.770 8.460 8.002 7.362   median 7.66
  //     POST  7.105 7.703 6.632 6.755 6.763 6.940 7.684 11.523  median 7.02   1.09x
  //
  // 9% is at the noise floor this repo puts at ~10%, and `executor-edits-perturb` prices an
  // executor edit at up to 16% on unrelated rows — so a win this size is not worth the toll. The
  // walk is already the optimal SHAPE (one adjacency lookup per far vertex, no edge ever touched);
  // what remains is a constant factor, and it is NOT here. See item 1587 for where it is.
  for (const far of candidateVertexSource(graph, farLabel)) {
    const bucket = (direct.forward ? far.adjTo : far.adjFrom)?.get(direct.type);

    // A present bucket should never be empty — `deIndexEdgeLabel` drops the entry when its set
    // empties — but the size test keeps this path from depending on that invariant holding
    // somewhere else, and it is one property read per vertex.
    if (bucket === undefined || bucket.size === 0) {
      continue;
    }

    take(far);
  }
};

/**
 * May the far-driven walk COUNT ITS VISITS instead of deduping them? (item 1590)
 *
 * Three conditions, each refusing a real non-equivalence rather than an unusual spelling:
 *
 *   * **The dedup value is the keyed ELEMENT**, named by the bare variable. A PROPERTY key must
 *     keep the set — two distinct far ends can SHARE a value, so counting visits would say 2 where
 *     distinct values is 1.
 *   * **No clause `WHERE`**, so the counting walk needs no binding and no `satisfies`. The filtered
 *     shape keeps the general `take` rather than growing the fast one — the trade this file's own
 *     item 119 note prices at 1.17x on an unrelated shape.
 *   * (the caller adds the third) **the walk is `walkFarSide`**, the only one of the three that
 *     promises one visit per keyed element. See `countFarSide`.
 *
 * EXPORTED AND PURE because the route choice is ANSWER-EQUIVALENT: declining it returns the same
 * rows by the slower path, so no correctness test can see a mutant in it. Items 1582, 1583 and 1586
 * all needed this and only 1582 learned it the hard way.
 */
export const countsVisitsDirectly = (source: Expr, keyedVar: string, hasGate: boolean): boolean =>
  !hasGate && source.kind === 'var' && source.name === keyedVar;

/**
 * `walkFarSide`, but COUNTING — no dedup set, no `take` closure, no per-element value (item 1590).
 *
 * WHY NO DEDUP IS NEEDED, which is the whole point. `farDrivenFits` requires `!onStart`, so this
 * walk is ALWAYS keyed on the far end, and it iterates `candidateVertexSource` — each candidate far
 * vertex exactly ONCE. When the dedup value IS that element (a bare variable, not a property), the
 * walk has already guaranteed distinctness and the set can only re-derive what the iteration order
 * established. Item 1584 half-saw this: a tripwire showed `ids.has` never fires on this route and
 * the note recorded the GUARD as redundant. The whole SET is.
 *
 * A PROPERTY key still needs the set — two distinct vertices can share a value — which is why the
 * caller gates this on the source being the keyed variable itself.
 *
 * Found by instrumenting the two routes side by side instead of guessing at mechanisms again: a
 * profile of Gremlin's `V().out(E).dedupe().count()` put 38.6% in `hasAny` under a
 * `distinctHopCount` shortcut that keeps no set at all, which is this. Five mechanisms had been
 * tested and rejected first (items 1584/1587/1589).
 *
 * At module scope and taking no closure, for the reason stated above `walkFarSide`: this file has
 * measured a 1.17x cost on an UNRELATED shape from growing the returned closure (item 119), and
 * `ts-closure-size-is-load-bearing` records a 4x on one inlined walk.
 */
const countFarSide = (graph: Graph, plan: WalkPlan): number => {
  const { farLabel } = plan;
  const direct = plan.direct as DirectHop;
  let n = 0;

  /*
   * ITEM-2134-INDEX-DRIVEN: count from the GRAPH-LEVEL edge index, touching no vertex object.
   *
   * **THE ALGORITHM BELOW IS ALREADY RIGHT — O(V), no dedup set — AND IT WAS STILL 5.4x THE GREMLIN
   * TWIN.** `count(DISTINCT b)` over one hop read 21.3 ms against `V().out(E).dedupe().count()`'s 3.9,
   * both answering 200,000. The difference is the STRUCTURE READ, not the loop: this walk visits every
   * candidate vertex and does `far.adjTo?.get(type)` — a pointer chase into the vertex object plus a
   * string-keyed `Map.get` — at ~80 ns each (item 2126 measured the `adjTo` read at 16.15 ms over
   * 200,000), where Gremlin's `distinctHopCount` iterates `graph.edgesToByLabel` and never touches a
   * vertex at all, at ~19 ns.
   *
   * THAT INDEX IS `Map<vertexId, Map<label, Set<Edge>>>` AND IT HOLDS ONLY VERTICES WITH AN EDGE ON
   * THAT SIDE — so iterating its values both skips the zero-degree vertices and stays inside one
   * structure.
   *
   * **THE `size > 0` TEST IS UNREACHABLE TODAY AND ITS MUTANT SURVIVES** — recorded rather than left
   * looking load-bearing. Measured: `removeEdge` DELETES the per-type bucket when its last edge goes
   * (`byLabel.get(type)` returns `undefined`; the outer per-vertex entry persists), so a present bucket
   * always holds at least one edge. It stays because it is the index's invariant rather than this
   * walk's assumption: Gremlin's `anyNonEmpty` tests the same thing, and the day a removal leaves an
   * empty bucket, dropping this would over-count silently.
   *
   * ONLY WHEN THERE IS NO FAR LABEL TO TEST. The index is keyed by id, so honouring a far label would
   * mean resolving each id back to its vertex — a string-keyed `Map.get` at ~190 ns (item 194), dearer
   * than the walk it replaces. A labelled far end keeps the vertex walk below.
   */
  if (farLabel === undefined) {
    const index = direct.forward ? graph.edgesToByLabel : graph.edgesFromByLabel;

    for (const byLabel of index.values()) {
      const bucket = byLabel.get(direct.type);

      if (bucket !== undefined && bucket.size > 0) {
        n += 1;
      }
    }

    return n;
  }

  for (const far of candidateVertexSource(graph, farLabel)) {
    const bucket = (direct.forward ? far.adjTo : far.adjFrom)?.get(direct.type);

    if (bucket === undefined || bucket.size === 0) {
      continue;
    }

    n += 1;
  }

  return n;
};

/**
 * The walk plan for ONE call, with `needsFar` decided against this graph.
 *
 * `needsFar` says whether the walk must RESOLVE the far endpoint — a string-keyed `Map.get`, ~190ns
 * (item 194). When the dedup is keyed on the START the far end is wanted for one reason only: to
 * test its LABEL. So a VACUOUS far label — one every vertex carries — makes the resolve pure waste,
 * and whether a label is vacuous is a RUNTIME property of the graph, which is why this is decided
 * per call exactly as the far-driven choice is (items 195, 198).
 *
 * Measured on 200,000 vertices at degree 5, `MATCH (f)<-[:KNOWS]-(a:Person) RETURN DISTINCT f.age`
 * against the FORWARD spelling of the same question, which takes the far-driven walk (item 215):
 *
 *     compile-time `needsFar`, no break        304ns an edge
 *     + break at the first qualifying edge     123ns
 *     + a vacuous far label skips the resolve   see the audit entry
 *     the forward spelling, for comparison      66ns an edge
 */
const planFor = (
  graph: Graph,
  w: {
    startLabel: LabelExpr | undefined;
    farLabel: LabelExpr | undefined;
    adjacency: Adjacency | undefined;
    direct: DirectHop | undefined;
    onStart: boolean;
  },
): WalkPlan => ({
  ...w,
  needsFar: !w.onStart || (w.farLabel !== undefined && !vacuousLabel(graph, w.farLabel)),
});

/**
 * Whether a START-keyed dedup is cheaper driven from the FAR end — and why this one needs a COST
 * PROBE where item 232's twin needed only two bucket sizes.
 *
 * Item 232 could compare vertex counts alone because a plain projection emits one row per edge, so
 * both walks visit the same qualifying edges and the edge term CANCELS. A dedup keyed on the start
 * does not: `walkStartSide` BREAKS at the first qualifying edge, so its edge term is sublinear and
 * workload-dependent. The adversarial case is real — 100 far vertices of degree 10,000 (1,000,000
 * incident edges) against 200,000 starts whose break fires on edge one (200,000 edge visits) — and
 * a bucket comparison would switch into it and be 2.5x WORSE.
 *
 * So the cost is measured instead of guessed, which keeps this inside item 223's rule (fire only on
 * a provable win):
 *
 *   - `|S|` — `candidateCount(startLabel)` — is a LOWER BOUND on the start-driven walk: every start
 *     candidate costs a bucket lookup even when it has no edges.
 *   - `|F| + E_F` is EXACTLY the far-driven walk: one lookup per far candidate plus one visit per
 *     incident edge of the type. Each `E_F` term is an O(1) adjacency `size` read, and it is work
 *     the far-driven walk pays anyway.
 *
 * **The early exit is what makes the probe safe**, not just tidy: it abandons as soon as the running
 * cost reaches `|S|`, so the probe can never spend more than the walk it is deciding against. In the
 * adversarial case it gives up after 200,000 increments and keeps the start-driven walk.
 *
 * `needsFar` is required because a FALSE one means the start-driven walk already asks one
 * `bucket.size` per start and reads no edges at all — already optimal, nothing to win.
 *
 * Measured (200,000 vertices, one edge each, `:Few` on a tenth — audit item 233):
 *
 *     MATCH (a:Few)-[:E]->(f) RETURN DISTINCT f.t     8.9ms   dedup keyed on the FAR end
 *     MATCH (f)<-[:E]-(a:Few) RETURN DISTINCT f.t   111.4ms   keyed on the START, drove 200,000
 *
 * and the same asymmetry is in the general path, so declining the shortcut does not help: forcing
 * both queries off the fast path leaves them at 111.1 and 8.9.
 */
export const dedupDrivesFar = (graph: Graph, plan: WalkPlan): boolean => {
  const { direct, startLabel, farLabel, onStart, needsFar } = plan;

  if (direct === undefined || !onStart || !needsFar) {
    return false;
  }

  const starts = candidateCount(graph, startLabel);

  // The cheap precondition first, so the probe below is never paid where it cannot pay off. As in
  // item 232, `candidateCount` scores a label it cannot seed from as the whole graph, so this also
  // establishes that the far label has a bucket to enumerate.
  if (candidateCount(graph, farLabel) >= starts) {
    return false;
  }

  let cost = 0;

  for (const far of candidateVertexSource(graph, farLabel)) {
    cost += 1 + ((direct.forward ? far.adjTo : far.adjFrom)?.get(direct.type)?.size ?? 0);

    if (cost >= starts) {
      return false;
    }
  }

  return true;
};

/**
 * The FAR-driven walk for a START-keyed dedup: enumerate the far candidates, resolve the START
 * endpoint per edge, and offer THAT to the dedup.
 *
 * Not `walkFarSide`, which offers the FAR element and only asks whether its bucket exists — that
 * answers "which far vertices are reached" and is the `!onStart` question. This one answers "which
 * START vertices reach a qualifying far vertex", so it has to read the edges.
 *
 * `take` is offered the same start vertex once per qualifying edge rather than once, where the
 * start-driven walk breaks after one. That is sound because `take` is IDEMPOTENT for a dedup — the
 * value set keeps one entry per value, and the counting twin increments only for a value it has not
 * seen — and the extra calls are counted in the `E_F` term `dedupDrivesFar` compares. A gate is
 * likewise evaluated per edge instead of per vertex; it is pure, so the only observable is a RAISE,
 * which happens on the first evaluation either way.
 */
const walkFarSideResolvingStart = (
  graph: Graph,
  plan: WalkPlan,
  take: (el: Vertex) => void,
): void => {
  const { startLabel, farLabel } = plan;
  const direct = plan.direct as DirectHop;

  for (const far of candidateVertexSource(graph, farLabel)) {
    const bucket = (direct.forward ? far.adjTo : far.adjFrom)?.get(direct.type);

    if (bucket === undefined) {
      continue;
    }

    // Defensive, exactly as in item 232's mirror: `dedupDrivesFar`'s strict comparison already
    // implies a seekable far label, and this keeps a wrong answer from resting on that argument
    // holding elsewhere. One comparison per far VERTEX.
    if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
      continue;
    }

    for (const edge of bucket) {
      const v: Vertex = direct.forward ? edge.from : edge.to;

      // The START label is implicit in the start-driven walk's enumeration, so it has to be
      // applied HERE — and before `take`, which is where the gate runs: the start-driven walk
      // never gates a vertex its enumeration excluded.
      if (startLabel !== undefined && !matchesLabel(v, startLabel)) {
        continue;
      }

      take(v);
    }
  }
};

const walkStartSide = (graph: Graph, plan: WalkPlan, take: (el: Vertex) => void): void => {
  const { startLabel, farLabel, adjacency, direct, needsFar, onStart } = plan;

  // THE START-KEYED TWIN OF `walkFarSide`'s CSR reach test (item 2802). Keyed on the START with no far
  // test to run (`!needsFar`), this walk asks only "does v have an edge of the type in the written
  // direction" — through a string-keyed `edgesFromByLabel.get(v.id)` per start, ~200 ns a vertex. The
  // CSR's degree answers it in two int reads, under the same ask-history gate and the same key as
  // `walkFarSide` and `csrHopRoute` use for these tables. Only with no start label (or a vacuous one):
  // a selective label's bucket may be far smaller than the whole vertex order.
  if (
    direct !== undefined &&
    onStart &&
    !needsFar &&
    (startLabel === undefined || vacuousLabel(graph, startLabel))
  ) {
    const inward = !direct.forward;
    const types = [direct.type];

    if (
      csrIsBuilt(graph, inward, types) ||
      csrAskedBefore(graph, `hop:${inward ? '<' : '>'}${direct.type}`)
    ) {
      const { off, order } = csrFor(graph, inward, types);

      for (let v = 0; v < order.length; v += 1) {
        if (off[v + 1] !== off[v]) {
          take(order[v]);
        }
      }

      return;
    }
  }

  // `candidateVertexSource`, not `candidateVertices`: the latter is a GENERATOR whose body is
  // `yield* graph.verticesById.values()`, so a whole-graph scan pays a generator frame and a
  // `.next()` per vertex to hand back the elements of an iterator it already had. The far-driven
  // walk has always used the direct source; this one did not, and that alone was the 1.6x between
  // two spellings of one question (audit item 217). Same elements, same order, same liveness —
  // both are single-use views over the same underlying iterator.
  for (const v of candidateVertexSource(graph, startLabel)) {
    if (adjacency === undefined) {
      take(v);

      continue;
    }

    if (direct !== undefined) {
      const bucket = (direct.forward ? graph.edgesFromByLabel : graph.edgesToByLabel)
        .get(v.id)
        ?.get(direct.type);

      if (bucket === undefined) {
        continue;
      }

      // When the dedup is keyed on the START and the far end needs no resolve, this bucket's
      // EMPTINESS is the entire question — so ask it the way the far-driven walk does, with a
      // `size` read rather than an iterator.
      //
      // Why the loop has nothing left to do here: `needsFar` false means `far` stays `v` for
      // every edge, so neither the label test nor `take` reads the edge, and item 215's `break`
      // leaves after the first one regardless. What remained was therefore a `Set` iterator
      // allocated per vertex to look at one element whose identity did not matter — 514ns a
      // vertex against the forward spelling's 313ns for the SAME question (audit item 217).
      //
      // The far LABEL test goes too, and that is most of the win rather than a tidy-up: it was
      // 189ns a vertex (494 against 305 for the unlabelled spelling of the same question), the
      // random-order element lookup this engine pays everywhere.
      //
      // It is unnecessary here, not merely cheap to skip. Under `onStart`,
      // `needsFar === (farLabel !== undefined && !vacuousLabel(graph, farLabel))`, so a FALSE
      // `needsFar` says the far label is either ABSENT or VACUOUS — and a vacuous label is one
      // every vertex in the graph carries, so the test cannot fail for any `v`. Either way there
      // is nothing left to ask but whether this vertex is reached at all.
      if (onStart && !needsFar) {
        if (bucket.size > 0) {
          take(v);
        }

        continue;
      }

      for (const edge of bucket) {
        // `v` when nothing reads the far end: the endpoint getters are a string-keyed
        // `Map.get` each, which is the ~190ns a far-keyed dedup pays per edge.
        let far = v;

        if (needsFar) {
          far = direct.forward ? edge.to : edge.from;
        }

        if (farLabel !== undefined && !matchesLabel(far, farLabel)) {
          continue;
        }

        take(onStart ? v : far);

        // STOP at the first qualifying edge when the dedup is keyed on the START. `take(v)` is
        // idempotent — the dedup keeps one entry per value, and the count variant increments only
        // for a value it has not seen — so every later edge of this vertex re-offers the SAME
        // element and can only repeat work. The bucket is walked at all because the OTHER end may
        // carry a label, and one passing edge already settles that this `v` is reached.
        //
        // What it costs without the break: `needsFar` is true whenever the far end has a label,
        // so each edge pays an endpoint resolution — a string-keyed `Map.get`, ~190ns (item 194) —
        // across every edge in the graph rather than one per vertex. Measured on 200,000 vertices
        // at degree 5, `MATCH (f)<-[:KNOWS]-(a:Person) RETURN DISTINCT f.age`:
        //
        //     before   304ns an edge   (1520ns a vertex)
        //     after     see audit item 215
        //
        // The forward spelling of the same question, `(a:Person)-[:KNOWS]->(f)` deduped on `f`,
        // takes the FAR-driven walk and costs 344ns a VERTEX — so this was a 4.4x gap between two
        // spellings of one query, which is the bug class this engine is named after.
        if (onStart) {
          break;
        }
      }

      continue;
    }

    for (const step of expand(graph, v, adjacency)) {
      if (farLabel !== undefined && !matchesLabel(step.node, farLabel)) {
        continue;
      }

      take(onStart ? v : step.node);
    }
  }
};

/**
 * `MATCH <node or 1-hop> RETURN count(DISTINCT <one expression over one end>)` — the SIZE of the
 * dedup the walk already builds, counted while walking so no row is ever materialized.
 *
 * Its own closure rather than a flag inside `detectDistinctProjection`'s, which is the hot one
 * (`ts-closure-size-is-load-bearing`); the SHAPE RULE is shared, which is what matters, since
 * two copies of one rule is how the far endpoint ended up on a per-edge tally once before.
 *
 * Two things differ from the rows path and both are answers this engine already gives:
 *
 *   - **NULLs do not count.** `count(DISTINCT n.k)` over `1, null, absent, 2, 1` is 2, where
 *     `RETURN DISTINCT n.k` is three rows including the null. So nulls are dropped before the
 *     set, and `count(DISTINCT n.missing)` is 0 rather than 1.
 *   - **the FAR-driven walk needs no sort.** Item 195 gated it on one because first-seen order
 *     is observable; a count has no order to observe, so only the vacuous-start condition
 *     applies here.
 */
export const detectDistinctCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): AlwaysRowsFn | null => {
  const shape = distinctShape(clauses, compiled, 'count');

  if (shape === null) {
    return null;
  }

  const { evalFn, outName, keyedVar, onStart, startLabel, farLabel, adjacency, gatePred } = shape;
  const direct: DirectHop | undefined =
    adjacency !== undefined && adjacency.direction !== 'both' && adjacency.label?.kind === 'label'
      ? { forward: adjacency.direction === 'out', type: adjacency.label.name }
      : undefined;
  const planParts = { startLabel, farLabel, adjacency, direct, onStart };
  // Same once-per-query decision as the rows path — see `directPropKey`.
  const directKey = directPropKey(shape.source, keyedVar);
  const needsBinding = gatePred !== undefined || directKey === undefined;
  // See `countsVisitsDirectly`. Decided once per query.
  const countsDirectly = countsVisitsDirectly(shape.source, keyedVar, gatePred !== undefined);

  return (graph, params) => {
    const seen = valueSet();
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    let n = 0;
    const take = (el: Vertex): void => {
      if (needsBinding) {
        binding.set(keyedVar, el);
      }

      if (gatePred !== undefined && !satisfies(el, gatePred, binding, params, graph)) {
        return;
      }

      const value = directKey === undefined ? evalFn(env) : propOf(el, directKey);

      // A null never counts, and it must not enter the set either — otherwise a later non-null
      // would be the second distinct value where it is the first.
      if (isNullish(value)) {
        return;
      }

      if (seen.add(value)) {
        n += 1;
      }
    };

    // THREE walks, chosen per call because every input is a runtime property of the graph. The
    // plan is built once here rather than per branch.
    const plan = planFor(graph, planParts);

    if (farDrivenFits(graph, direct, onStart, startLabel)) {
      // ONLY `walkFarSide` may skip the set. `walkFarSideResolvingStart` enumerates the far side
      // and resolves STARTS, so one start is reachable through several far vertices; and
      // `walkStartSide` breaks after the first qualifying edge on its BUCKET path but NOT on its
      // `expand` path, so it cannot promise one visit per element either. Both keep the dedup.
      if (countsDirectly) {
        n = countFarSide(graph, plan);
      } else {
        walkFarSide(graph, plan, take);
      }
    } else if (dedupDrivesFar(graph, plan)) {
      walkFarSideResolvingStart(graph, plan, take);
    } else {
      walkStartSide(graph, plan, take);
    }

    return [{ [outName]: n }];
  };
};

export const detectDistinctProjection = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): AlwaysRowsFn | null => {
  const shape = distinctShape(clauses, compiled);

  if (shape === null) {
    return null;
  }

  const { evalFn, outName, keyedVar, onStart, startLabel, farLabel, adjacency, gatePred, sort } =
    shape;
  const { skip, limit } = shape;
  // Both read the SHAPE only, so they are decided once per query. `binding` is wanted by the
  // gate (which `satisfies` takes) and by the generic evaluator; when the value is a direct
  // property read and there is no gate, nothing reads it and the Map round-trip goes away.
  const directKey = directPropKey(shape.source, keyedVar);
  const needsBinding = gatePred !== undefined || directKey === undefined;
  // Both decided ONCE per query, out here rather than per call and certainly not per row: they
  // read the shape only. `expand` is kept for `both`, a type disjunction and an untyped hop.
  const direct: DirectHop | undefined =
    adjacency !== undefined && adjacency.direction !== 'both' && adjacency.label?.kind === 'label'
      ? { forward: adjacency.direction === 'out', type: adjacency.label.name }
      : undefined;
  const planParts = { startLabel, farLabel, adjacency, direct, onStart };

  return (graph, params) => {
    // `LIMIT 0` emits nothing and must not EVALUATE: the general path returns `[]` from
    // `applyProjection` before projecting anything, and the projected expression can fault
    // (`LET a = 1/(n.n - 10) … LIMIT 0` is `[]` while the same query at `LIMIT 1` raises).
    // Resolved per execution because a bound may be a `$param` — the tally's own rule, and its
    // own helper.
    if (pageIsEmpty(params, limit)) {
      return [];
    }

    // A `valueSet` rather than a `Map<string, Row>`: keying each element's value as a STRING was
    // 40ns of a ~50ns-a-vertex walk — 200,000 strings to find the handful of distinct values the
    // query returns (audit items 192, 193). `add` answers true for a NEW value, so the row is
    // built only then and the output array IS the answer, which also drops the
    // `[...seen.values()]` copy the map needed.
    const seen = valueSet();
    const rows: Row[] = [];
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const take = (el: Vertex): void => {
      if (needsBinding) {
        binding.set(keyedVar, el);
      }

      if (gatePred !== undefined && !satisfies(el, gatePred, binding, params, graph)) {
        return;
      }

      const value = directKey === undefined ? evalFn(env) : propOf(el, directKey);

      if (seen.add(value)) {
        rows.push({ [outName]: value });
      }
    };

    // Which walk answers this? All three live at module scope; the closure only dispatches, and
    // every input to the choice is a runtime property of the graph.
    //
    //   `walkFarSide`              the dedup is keyed on the FAR end, so reachability is one
    //                              adjacency lookup per far VERTEX — see `farDrivenFits`.
    //   `walkFarSideResolvingStart` keyed on the START, but the far end is narrow enough that
    //                              enumerating it and resolving starts beats scanning the start
    //                              side — see `dedupDrivesFar`, which MEASURES that rather than
    //                              guessing it (audit item 233).
    //   `walkStartSide`            otherwise.
    const plan = planFor(graph, planParts);

    if (farDrivenFits(graph, direct, onStart, startLabel)) {
      walkFarSide(graph, plan, take);
    } else if (dedupDrivesFar(graph, plan)) {
      walkFarSideResolvingStart(graph, plan, take);
    } else {
      walkStartSide(graph, plan, take);
    }

    if (sort !== undefined) {
      // `compareSort` is the engine's own comparator, the one the general path's `cmp` calls per
      // key — so DESC, the NULLS placement and the engine default all behave identically here.
      // The rows are the ANSWER, so this sorts at most as many rows as it returns.
      rows.sort((a, b) => compareSort(a[outName], b[outName], sort.descending, sort.nullsFirst));
    }

    // AFTER the sort, which is the whole reason an un-ordered window is refused: a page over
    // first-seen order would be a different answer.
    return pageGroups(rows, params, skip, limit);
  };
};

/**
 * The same `MATCH` with its single hop's DIRECTION rewritten, or `null` when the pattern is not
 * a single hop. Used to serve an UNDIRECTED hop aggregate as two directed walks (item 478).
 *
 * WHY TWO WALKS AND NOT A WIDER ONE. The hop walks are specialized on `out: boolean` and index
 * `edgesFromByLabel` or `edgesToByLabel` directly; item 159 measured that adding even a branch
 * to that inner loop costs the hot unfiltered shape 1.6x. Running the existing walk twice costs
 * nothing it does not already cost per edge, and the second pass is exactly the work the hop
 * has to do anyway.
 *
 * It is sound ONLY for an aggregate. Two passes emit all out-rows then all in-rows, where the
 * general path interleaves them per start vertex — a different ROW order, which an
 * order-independent fold cannot see and a PROJECTION would expose. `foldFor`'s admission set is
 * exactly the folds that cannot see it (item 419), which is why this is wired into the
 * aggregate rungs and not into `detectHopProjection`.
 *
 * A SELF-LOOP sits in `edgesFromByLabel` AND `edgesToByLabel`, so two passes meet it twice
 * where `expand` yields it once: both engines answer `count(*) = 1` for
 * `MATCH (:A)-[:E]-(x)` over one, and the first version of this change answered 2.
 *
 * WHICH FOLDS CARE. Only the counting ones. `min`/`max` are IDEMPOTENT — a duplicated row
 * cannot change them, because the extremum of a multiset does not depend on multiplicity — so
 * an all-extremum aggregate is correct over a graph with loops and the restriction is lifted
 * for it (item 479). `count(*)` and `count(arg)` are not, so those keep the run-time decline on
 * `graph.selfLoopCount`. The distinction is worth having: item 478's version refused every
 * undirected aggregate on a graph with ONE loop, and `route-cost-probe`'s own fixture has 50.
 */
const withHopDirection = (m: Clause, direction: 'out' | 'in'): Clause | null => {
  if (m.kind !== 'match' || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;

  if (pattern.segments.length !== 1) {
    return null;
  }

  const [seg] = pattern.segments;

  return {
    ...m,
    patterns: [{ ...pattern, segments: [{ ...seg, rel: { ...seg.rel, direction } }] }],
  };
};

/**
 * The row producers for one hop aggregate: one walk for a directed hop, TWO for an undirected
 * one. `null` when any of them declines the shape.
 */
const hopAggregateWalks = (
  m: Clause,
  synthRet: Clause,
  cm: CClause,
  synthCret: CClause,
  direction: string,
  opts: {
    // Is every admitted fold IDEMPOTENT (`min`/`max`)? Then a self-loop met twice changes
    // nothing and the two walks are safe on any graph.
    readonly idempotent: boolean;
    /** Force the start-driven walk, for an order-sensitive fold (item 551). */
    readonly forceStartDriven: boolean;
  },
): { walks: RowsFn[]; noSelfLoops: boolean; looped: RowsFn | undefined } | null => {
  const { idempotent, forceStartDriven } = opts;

  if (direction !== 'both') {
    const one = detectHopProjection([m, synthRet], [cm, synthCret], forceStartDriven);

    return one === null ? null : { walks: [one], noSelfLoops: false, looped: undefined };
  }

  // The SINGLE undirected walk item 480 added, which handles a self-loop itself. It is the
  // fallback rather than the default because the two turned walks can each be FAR-DRIVEN when
  // the start label is vacuous, and two far-driven passes beat one start-driven pass: measured
  // 118 ns a row against 375 at 200,000 nodes / 1,000,000 edges (item 481).
  const looped = detectHopProjection([m, synthRet], [cm, synthCret]) ?? undefined;
  const walks: RowsFn[] = [];

  for (const dir of ['out', 'in'] as const) {
    const turned = withHopDirection(m, dir);
    const walk = turned === null ? null : detectHopProjection([turned, synthRet], [cm, synthCret]);

    if (walk === null) {
      return looped === undefined ? null : { walks: [looped], noSelfLoops: false, looped };
    }

    walks.push(walk);
  }

  return { walks, noSelfLoops: !idempotent, looped };
};

/**
 * `MATCH (a:L)-[:T]->(b) RETURN max(b.k)` — a FOLDABLE aggregate over exactly the rows
 * `detectHopProjection` already walks, folded as they are produced instead of grouped.
 *
 * Why this is a separate detector and not a condition inside that one: the fused hop path
 * refuses `proj.aggregating` outright, and the general path then walks the hop with a `Binding`
 * Map per row. Measured at 200,000 vertices / 800,000 edges, min of 3 (audit item 418):
 *
 *     MATCH (a:P)-[:E]->(b) RETURN max(b.k)    718ms    the general grouping path
 *     MATCH (a:P)-[:E]->(b) RETURN min(b.k)    725ms    same, so it is per-ROW machinery
 *     MATCH (a:P)-[:E]->(b) RETURN b.k         115ms    the SAME rows, fused walk
 *
 * 6.3x for the same traversal, with the aggregate adding one `compareValues` per row to a path
 * that already streams (item 377's `foldedAggs` folds per row — the cost is upstream of it, in
 * producing the rows at all).
 *
 * It REUSES `detectHopProjection` rather than growing a fourth walk: the aggregate's argument
 * becomes a synthetic one-item projection, the proven walk produces those values as rows, and
 * the fold runs over them here. Item 159 measured that a branch added to one of those inner
 * loops costs the hot unfiltered shape 1.6x and that a shared module-scope walk costs 1.29x, so
 * a new walk is the expensive way to buy this; the row objects it leaves on the table are the
 * price of not paying that.
 *
 * The admission is narrow on purpose:
 *
 *   - ONE projection item, and it must BE the aggregate — not `max(b.k) + 1`, whose outer
 *     expression needs the folded value substituted back into a group view.
 *   - ONE foldable aggregate (`foldedAggs`, so `min`/`max`/`count(arg)`; `count(*)` has its own
 *     O(groups) path and `sum`/`avg` are not folds here — `temporalSum` and the numeric faults
 *     need the whole group).
 *   - No GROUP BY, no HAVING, no DISTINCT, no ORDER BY, no paging: every one of those wants the
 *     groups this path never builds.
 *
 * Two of those guards are REDUNDANT today and kept deliberately, which the mutation run made
 * explicit: removing `groupKeys.length !== 0` leaves every test green, because `groupKeys` holds
 * the NON-aggregate items and `items.length === 1` over an item that IS the aggregate already
 * forces it empty — and the explicit `GROUP BY` it would otherwise guard is refused on the AST
 * a few lines down. It stays because the implication runs through `compileProjection`, not
 * through anything local. A mutant that survives because it is equivalent is not a missing
 * test; a mutant that survives because nothing looks is, and the identity check below was one
 * until `abs(min(b.k) - 10)` was added to the refusal table.
 *
 * `fold.finish` over an untouched accumulator is what gives an EMPTY match its one row holding
 * null, which is what an ungrouped aggregate owes ISO — and it is the same `finish` the general
 * path calls, so the two cannot drift.
 */
/**
 * The single projected item as a well-formed PERCENTILE, or `null`.
 *
 * Deliberately narrow: `percentile_cont`/`percentile_disc` are the only aggregates with no
 * streaming fold that are ORDER-INDEPENDENT, which is what item 419's rule requires of anything
 * riding the hop walk. See `detectHopAggregate` for why the other four non-foldable names stay
 * refused, and item 532 for what they cost.
 *
 * THE NAME CHECK'S MUTANT SURVIVES, and the explanation is the point. Admitting `collect` here
 * changes no answer on a four-node fixture with crossed edges (`s1 -> t2`, `s2 -> t1`), because
 * the walk only goes FAR-DRIVEN under conditions a fixture that small does not meet — so the two
 * routes agree and the order hazard never shows. That is exactly why item 419 is a RULE and not
 * a test: the shape that would expose it depends on a planner choice, not on the query. The
 * `DISTINCT` check beside it does have teeth (item 533).
 */
/**
 * The aggregates with no streaming fold whose answer DOES depend on the row order (item 551).
 *
 * `sum`/`avg` and the two stddevs because float addition is not associative — a different order
 * is a different last ulp, against a hard byte-identity invariant. `collect`/`collect_list`
 * because the order IS the answer. Each may still ride the walk, but only the START-DRIVEN one,
 * whose order is the general path's — see {@link detectHopProjection}'s `forceStartDriven`.
 */
/** The two ordered-set aggregates, which sort their values and so read no row order. */
const PERCENTILES: ReadonlySet<string> = new Set(['percentile_cont', 'percentile_disc']);

/**
 * `sum()` as a STREAMING fold for the single-aggregate hop walk (item 2159).
 *
 * THE SAVING IS THE SECOND ARRAY, NOT THE ROWS. Both arms of `walkRows` call `walk(graph, params)`,
 * which returns a `Row[]` either way — item 2158 corrected item 2157's record on that. What the collecting
 * arm adds is a `values` array plus `aggregateOverValues`' **three further passes** over it
 * (`some(isTemporal)`, `some(Array.isArray)`, `reduce`). Measured on a 300,000-edge hop:
 *
 * ```text
 *     PROJECT b.k (300,000 rows)   19.82 ms     <- what the walk alone costs
 *     max(b.k)  [folds today]      19.4-29.9
 *     sum(b.k)  [collects]        108.4-110.0
 * ```
 *
 * **ORDER IS PRESERVED BECAUSE `pct.orderSensitive` ALREADY FORCES THE START-DRIVEN WALK**, and that
 * is not incidental: float addition is not associative, so a far-driven walk would REORDER the addends
 * and change the last ulp, breaking byte-identity with the Rust engine. This fold is supplied only
 * where `orderSensitive` is already true, so folding adds no reordering freedom.
 *
 * **THE TEMPORAL BRANCH IS WHY `step` BAILS INSTEAD OF COERCING.** `aggregateOverValues` routes a
 * column containing ANY temporal to `temporalSum`, which needs every value in hand — a look-ahead a
 * stream cannot do. So anything that is not a plain number throws `NOT_PLAIN_NUMBERS`, and the caller
 * re-runs the collecting arm, keeping the temporal path and its error messages exactly as they were.
 *
 * `isNullish` values are skipped by both arms BEFORE the accumulator sees them, so null handling is
 * shared and must not be duplicated here. An empty input yields `0`, matching `reduce(…, 0)`.
 */
class NotPlainNumbers extends Error {}

/*
 * A SINGLETON `Error`, NOT A `Symbol`. Throwing a bare symbol trips `only-throw-error`, and the lint
 * is right: a non-Error thrown value loses its stack and confuses every `catch` that inspects one. One
 * shared instance, so the bail costs no allocation on the path it is meant to make cheaper.
 */
const NOT_PLAIN_NUMBERS = new NotPlainNumbers('sum: not plain numbers');

/**
 * The walk's fold: the one `compileProjection` already lowered, or {@link SUM_FOLD} for a `sum`.
 *
 * Hoisted, and taking BOTH arguments, purely to keep its caller under the `complexity` cap (35):
 * inlining the choice took it to 38, and leaving even `agg?.fold ??` at the call site left it at 36.
 */
const foldOf = (
  agg: { fold?: AggFold } | undefined,
  pct: { name: string } | null,
): AggFold | undefined => {
  if (agg?.fold !== undefined) {
    return agg.fold;
  }

  return pct?.name === 'sum' ? SUM_FOLD : undefined;
};

const SUM_FOLD: AggFold = {
  init: () => 0,
  step: (acc, v) => {
    if (typeof v !== 'number') {
      throw NOT_PLAIN_NUMBERS;
    }

    return (acc as number) + v;
  },
  finish: (acc) => acc,
};

/**
 * The hop rung's NON-FOLDABLE admissions: `foldFor` carries only `count`/`min`/`max`, so these six
 * arrive with no fold and are admitted here instead (a `values` accumulator, or {@link SUM_FOLD}
 * for `sum` since item 2159). This set is RECOGNITION, not a reordering verdict — removing a name
 * from it does not relax a walk, it strips the aggregate's route entirely.
 */
const ORDER_SENSITIVE_AGGREGATES: ReadonlySet<string> = new Set([
  'sum',
  'avg',
  'collect',
  'collect_list',
  'stddev_pop',
  'stddev_samp',
]);

/**
 * The aggregates whose ORDER is actually observable, and so the only ones that still force the
 * start-driven walk.
 *
 * ITEM 2401 SPLIT THIS OUT OF THE SET ABOVE, which conflated two questions. Item 2159 isolated
 * the cost exactly — `max` takes the FAR-DRIVEN walk and `sum` was forced start-driven, measured by
 * ablation at `sum(1)` 48.25 ms against `max(1)` 12.88 with no property read at all — and declined
 * it because reassociating an f64 sum moves the last ulp and byte-identity with the Rust engine was
 * a hard invariant. **Item 2400 relaxed that invariant to CONTENT rather than POSITION, and item
 * 2401 ruled that float aggregates carry a PRECISION contract (accurate to within n·eps·sum|x|)
 * rather than a bit-identity one.** So `sum`, `avg`, `stddev_pop` and `stddev_samp` are free to ride
 * the far-driven walk.
 *
 * `collect`/`collect_list` STAY, and the first version of this comment gave a BAD REASON for it:
 * "their order is their VALUE", citing `canonValue`'s note that *"a list property value is
 * order-significant"*. That note is about a list the USER STORED — you write `[1,2,3]` and must read
 * `[1,2,3]` back, because you chose that order. A list an AGGREGATE builds from unordered rows is a
 * different object: its order is the WALK's order, which item 2400 made implementation-dependent.
 * Using the first to justify the second conflated them.
 *
 * So these two are order-dependent in exactly the SAME way `sum` is — the fold inherits the
 * walk's order — and the difference is only that `collect` shows it as `[10,20,30]` vs `[30,20,10]`
 * where `sum` shows it in the last ulp. By item 2400's rule their element order is free too.
 *
 * THE OWNER DECISION IS IN (item 2404): *"If we can get gains, then it doesn't matter the order
 * they're in. It should be deterministic enough, but if someone needs the order, then they can order
 * by earlier in the walk."* So an aggregate-built list's element order is UNSPECIFIED — recorded in
 * `CLAUDE.md`. **And the gain is measured at NOTHING, so these names stay here anyway**: freeing
 * them moved the directed hop 150.63 → 150.94 ms and the undirected 362.43 → 364.78, arms alternated,
 * at two output sizes. `sum` gained 4-5x because the far-driven template fold computes a far vertex's
 * value ONCE and folds it in-degree times; `collect` must still append one element per ROW, so the
 * order changes and the work does not. Keeping the force costs nothing and avoids a harness change.
 *
 * What keeps them here, now that the contract no longer does:
 *
 *   1. **the harness cannot tell the two kinds of list apart.** `canonValue` compares EVERY array
 *      positionally, so freeing an aggregate-built list needs it to distinguish that from a stored
 *      list property — otherwise relaxing one relaxes the other.
 *   2. **the engine currently treats the order as deliberate and tests pin it** —
 *      `values-aggregate-scan.test.ts`'s "collect keeps the scan ORDER, which is the whole
 *      observable part of it". That pins WITHIN-engine behaviour against its own general-path
 *      twin, not a cross-engine contract, so it is the same kind of pin item 1968 mistook for one.
 *   3. **the user-facing cost differs in kind.** A precision contract absorbs `sum`'s variation
 *      invisibly; nothing absorbs a reordered list. "Unspecified element order" is a bigger ask than
 *      "15 significant digits", even though both follow from the same premise. (It is also what
 *      Postgres's `array_agg` does without an explicit `ORDER BY` inside the aggregate.)
 */
const ORDER_SENSITIVE_WALK: ReadonlySet<string> = new Set(['collect', 'collect_list']);

const hopPercentile = (
  ret: Clause,
): { name: string; frac: number; orderSensitive: boolean } | null => {
  if (ret.kind !== 'return' || ret.projection.items.length !== 1) {
    return null;
  }

  const [only] = ret.projection.items;
  const e = only.expr;

  if (e.kind !== 'func' || e.star || e.distinct) {
    return null;
  }

  if (ORDER_SENSITIVE_AGGREGATES.has(e.name)) {
    return e.args.length === 1
      ? { name: e.name, frac: 0, orderSensitive: ORDER_SENSITIVE_WALK.has(e.name) }
      : null;
  }

  if (e.name !== 'percentile_cont' && e.name !== 'percentile_disc') {
    return null;
  }

  const frac = percentileFraction(e);

  return frac === null ? null : { name: e.name, frac, orderSensitive: false };
};

/**
 * Build the REVERSED raw + compiled clause pair for a one-hop aggregate, and the direction that goes
 * with them — item 2107.
 *
 * **EXPORTED SO THE PAIR'S CONSISTENCY CAN BE ASSERTED WITHOUT TIMING.** Reversing only one half
 * returns the right answer and costs **1765x** (56.5 ms against 0.032): `hopAggregateWalks` builds a
 * valid walk from a mismatched description instead of refusing it, so the walk visits the wrong
 * adjacency and the predicate filters afterwards. Two mutants did exactly that and SURVIVED 14 answer
 * tests — which is why the construction is one function rather than three expressions at a call site.
 *
 * THE DIRECTION IS READ FROM THE REVERSED PATTERN, not computed. `reverseRawPath` already flips each
 * segment's direction, so a separately-flipped `hopDir` is a second source of truth for one fact — and
 * measured, the mutant that passed the UNflipped `hopDir` read identically (0.032), proving the argument
 * was dead weight that could silently disagree with the pattern it describes.
 */
/** The sole compiled pattern of a one-pattern `MATCH`, or `undefined` for anything else. */
const matchPatternOf = (cm: CClause): CPath | undefined =>
  cm.kind === 'match' && cm.patterns.length === 1 ? cm.patterns[0] : undefined;

/**
 * The REVERSED walk set for a one-hop aggregate, or `null` when the shape has none — item 2107.
 *
 * HOISTED OUT OF `detectHopAggregate`, which the inline version carried to complexity 43 against a
 * cap of 35. It also puts the whole construction — narrowing, pairing, and the walk build — in one place
 * next to `reversedHopClauses`, whose consistency is what the unit tests assert.
 */
const reversedHopAggregateWalks = (
  m: Clause,
  cm: CClause,
  synthRet: Clause,
  synthCret: CClause,
  opts: { idempotent: boolean; forceStartDriven: boolean },
): ReturnType<typeof hopAggregateWalks> => {
  const cPath = matchPatternOf(cm);

  if (cPath === undefined || cm.kind !== 'match' || m.kind !== 'match' || m.patterns.length !== 1) {
    return null;
  }

  const pair = reversedHopClauses(m, cm, cPath);

  return hopAggregateWalks(pair.raw, synthRet, pair.compiled, synthCret, pair.direction, opts);
};

export const reversedHopClauses = (
  m: Extract<Clause, { kind: 'match' }>,
  cMatch: Extract<CClause, { kind: 'match' }>,
  cPath: CPath,
): { raw: Clause; compiled: CClause; direction: RelPattern['direction'] } => {
  const raw = reverseRawPath(m.patterns[0]);

  return {
    raw: { ...m, patterns: [raw] },
    compiled: { ...cMatch, patterns: [reversePath(cPath)] },
    direction: raw.segments[0]?.rel.direction ?? 'out',
  };
};

export const detectHopAggregate = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cfirst: cm, cret } = twoClause;

  const proj = cret.projection;
  const folded = proj.foldedAggs;
  // A PERCENTILE over the walk (item 533). `foldedAggs` carries nothing for an aggregate with no
  // streaming fold, so without this the shape fell to the general path, which materializes a
  // `Binding` per EDGE: `percentile_cont(b.age, 0.5)` cost 742.6 ms at 200,000 vertices /
  // 1,000,000 edges against the 155.8 this rung delivers for `max`.
  //
  // ONLY the percentiles, and the reason is item 419's rule rather than convenience: the walk
  // may be FAR-DRIVEN, so it can visit rows in a different order from the general path, and only
  // an ORDER-INDEPENDENT aggregate may ride it. `percentile_of` SORTS its values before using
  // them, so the order they arrived in cannot be observed. `sum`/`avg` and the two `stddev`s are
  // order-sensitive in the last ulp (float addition is not associative) and `collect`'s order IS
  // its answer — all four stay refused, and item 532 is where that is priced rather than guessed.
  //
  // The NaN hazard that would break the sort's order-independence (a comparator mapping
  // incomparable values to `Equal`) cannot arise: the numeric model turns a non-finite into
  // `null` on ingest, every non-finite expression result is `null` too, and the non-null filter
  // below drops those.
  const pct = folded === undefined || folded.length === 0 ? hopPercentile(ret) : null;

  if (
    (folded?.length !== 1 && pct === null) ||
    proj.star ||
    proj.items.length !== 1 ||
    proj.groupKeys.length !== 0 ||
    proj.having !== undefined ||
    !sortsOnOutputOnly(ret, proj) ||
    proj.skip !== undefined ||
    proj.limit !== undefined
  ) {
    return null;
  }

  // An explicit `GROUP BY` is checked on the AST as well as through `groupKeys`. An earlier
  // version of this comment justified it by saying the keys are empty for a `GROUP BY` over a
  // name the binding does not carry; that is wrong, and item 420's mutation run found it.
  // `compileProjection` sets `groupKeys` to the compiled GROUP BY expressions whenever any are
  // written, so the compiled check already catches them all. The AST check stays because the
  // synthetic projection below sets `groupBy: undefined`, which hides a GROUP BY from every
  // guard further down — this is the last place that can see one.
  if (ret.projection.groupBy !== undefined) {
    return null;
  }

  const [item] = ret.projection.items;
  const agg = folded?.[0];

  // The item must BE the aggregate node, by identity — `collectAggregates` finds one nested in
  // `max(b.k) + 1` just the same, and that shape needs the group view. The percentile path
  // checks the same thing inside `hopPercentile`, which matched the item itself.
  if (agg !== undefined && item.expr !== agg.expr) {
    return null;
  }

  const aggNode = item.expr;

  // `percentileFraction` answers 0 for a one-argument aggregate and `null` for a malformed
  // percentile; the order-sensitive names reach here through `pct` and are already validated by
  // `hopPercentile`, so they are admitted alongside it rather than by a second parse.
  if (aggNode.kind !== 'func' || (percentileFraction(aggNode) === null && pct === null)) {
    return null;
  }

  const [argExpr] = aggNode.args;
  const outName = proj.items[0].name;
  // A name no GQL identifier can collide with: the synthetic column is read back by key below.
  const VALUE_COL = ' hopagg';

  const synthRet: Clause = {
    ...ret,
    projection: {
      ...ret.projection,
      items: [{ expr: argExpr, alias: VALUE_COL }],
      distinct: false,
      groupBy: undefined,
      having: undefined,
      orderBy: undefined,
      skip: undefined,
      limit: undefined,
    },
  };
  // The compiled twin, built rather than recompiled: `argFn` is the argument closure
  // `compileProjection` already lowered for the fold, so the expression is compiled once for
  // both paths and the fast path cannot evaluate a differently-compiled argument.
  const synthCret: CClause = {
    ...cret,
    projection: {
      star: false,
      distinct: false,
      aggregating: false,
      countedGroups: false,
      // `agg.argFn` is the closure `compileProjection` already lowered for the fold, so the
      // expression is compiled once for both paths. A percentile has no fold and so no
      // `argFn`; it gets `compileExpr` on the SAME AST node the general path compiles, which
      // is identical by construction rather than by replication.
      items: [
        {
          name: VALUE_COL,
          fn: agg?.argFn ?? compileExpr(argExpr),
          isAgg: false,
        },
      ],
      // FALSE conservatively. The field licenses skipping a projection without evaluating it
      // (item 427), and nothing on this path pages — `detectHopProjection` refuses a `skip` or a
      // `limit` outright — so the value is unobservable here and the safe one costs nothing.
      cannotFault: false,
      groupKeys: [],
      groupKeyNames: [],
      orderBy: [],
      orderNeedsOutput: false,
    },
  };

  // ONE walk for a directed hop, TWO for an undirected one — see `withHopDirection` for why
  // that is sound here and not in the projection twin. An undirected `count(b.age)` measured
  // 1450 ms against the directed 150 at 200,000 nodes / 1,000,000 edges (item 478), because the
  // whole hop family refuses `both` and the query fell to the general path.
  // The hop's own direction, read from the AST: `detectHopProjection` validates the rest of the
  // shape, and an `undefined` here simply means "not a single hop", which it will refuse.
  const hopDir =
    m.kind === 'match' && m.patterns.length === 1 && m.patterns[0].segments.length === 1
      ? m.patterns[0].segments[0].rel.direction
      : 'out';
  // A percentile is NOT idempotent — a value counted twice moves it — so the two turned walks
  // are only safe on a graph with no self-loop, which is what `false` here asks for.
  // An ORDER-SENSITIVE fold may ride only the START-driven walk, and only a DIRECTED hop: the
  // undirected form runs two walks (all out-rows then all in-rows) where the general path
  // interleaves them per start vertex, which is a different order by construction.
  const orderSensitive = pct?.orderSensitive === true;

  if (orderSensitive && hopDir === 'both') {
    return null;
  }

  const turned = hopAggregateWalks(m, synthRet, cm, synthCret, hopDir, {
    idempotent: EXTREMA.has(aggNode.name),
    forceStartDriven: orderSensitive,
  });

  if (turned === null) {
    return null;
  }

  // `walks` is NOT destructured here: the seed-side pick below reads `side.walks` (item 2107).
  const { noSelfLoops, looped } = turned;
  /*
   * **THE SAME WALKS, SEEDED FROM THE OTHER END — item 2107, measured 5.73x.** This rung folds over
   * a START-DRIVEN walk. When the selective predicate sits on the FAR node, that start is the whole label
   * bucket; written the other way round the identical rung seeds the index. Isolated, one shape per
   * process, 24 reps with 4 dropped, medians, alternated:
   *
   * ```text
   *     RETURN min(a.n)              as written 0.249 ms   reversed 0.044    5.73x
   *     RETURN count(DISTINCT a.n)              0.311               0.065    4.80x
   *     RETURN count(*)       (control)         0.010               0.010    0.98x
   *     RETURN size(collect(a.n))  (control)    0.177               0.194    0.91x
   * ```
   *
   * **AND DECLINING WOULD HAVE BEEN A NET LOSS, WHICH AN ORACLE SETTLED BEFORE THIS WAS BUILT.** Items
   * 2104/2105 fixed their rungs by handing the query back; forcing THIS rung to decline measured 0.285 as
   * written and 0.281 reversed — the general path does not seed a one-hop aggregate either, so handing
   * back costs the reversed spelling **6.4x** (0.044 -> 0.281) to gain nothing on the written one. The
   * fast arm is this rung's OWN walk; it only needed the better end.
   *
   * BOTH SETS ARE BUILT AT COMPILE TIME AND PICKED AT RUN TIME, because whether an index exists is a
   * property of the GRAPH. `hopAggregateWalks` inspects the pattern only, so the second build does no
   * graph work; a pattern it refuses reversed simply keeps the written walks.
   *
   * REVERSING RENAMES NOTHING — `min(a.n)` still reads `a`, and `reversePath`'s contract is that the
   * bindings are identical and only the seed side changes. That is what makes this safe for an aggregate
   * whose argument names a variable, where item 2106's `count(*)` had no column to worry about.
   */
  /*
   * `cMatch` IS NARROWED BEFORE THE SPREAD, not after. `{ ...cm, patterns: [...] }` widens `cm` back
   * to the whole clause union — whose `INSERT` arm carries `CInsertPath` — so the reversed clause has to
   * be built from the match variant itself.
   */
  /*
   * HOISTED (item 2107): inline, this construction took the function to complexity 43 against a cap
   * of 35 — the seventh time that cap has bitten. `bun run lint` is a gate, so the branch moves rather
   * than the cap.
   */
  const reversedTurned = reversedHopAggregateWalks(m, cm, synthRet, synthCret, {
    idempotent: EXTREMA.has(aggNode.name),
    forceStartDriven: orderSensitive,
  });
  const aggCPath = matchPatternOf(cm);
  /*
   * ITEM-2159-SUM-FOLD: `sum` streams here, where it used to collect.
   *
   * `agg` is `proj.foldedAggs[0]`, and `foldFor` carries only `count`/`min`/`max` — so `sum` arrives
   * with `fold === undefined` and takes the collecting arm below. Supplying the fold HERE rather than
   * in `foldFor` is deliberate: that shared function's result is read by call sites which infer
   * ORDER-INSENSITIVITY from foldability, and `sum` is order-sensitive. At this site `orderSensitive`
   * comes from `pct` independently and is already `true`, so folding adds no reordering freedom.
   *
   * Proven by throw before being written (item 2158's lesson): this site is reached by `sum` and `avg`
   * over a hop, and NOT by `max` (which folds elsewhere) or by `sum` over a plain scan.
   */
  const fold = foldOf(agg, pct);

  const walkRows: RowsFn = (graph, params) => {
    // A self-loop would be met by BOTH turned walks; `expand` yields it once. The single
    // undirected walk handles that itself, so a looped graph switches to it instead of
    // declining — chosen per CALL, which costs the row loop nothing (item 481).
    const chosen = noSelfLoops && graph.selfLoopCount !== 0 ? looped : undefined;

    if (chosen === undefined && noSelfLoops && graph.selfLoopCount !== 0) {
      return null;
    }

    /*
     * THE SEED-SIDE PICK (item 2107) SITS HERE, not around the whole rung, so everything else — the
     * self-loop choice above, the two fold loops below, and `withPrimedEndpointExtremum`'s wrapper
     * outside — is untouched by it. Only WHICH walks are folded changes.
     */
    const side =
      reversedTurned !== null &&
      aggCPath !== undefined &&
      farEndSeeksNarrower(graph, aggCPath, new Map(), params)
        ? reversedTurned
        : turned;
    const chosenWalks = chosen === undefined ? side.walks : [chosen];

    // TWO loops, branched ONCE on which path this is, rather than one loop with the branch
    // inside it — so the fold path's inner loop is unchanged from before this item.
    //
    // NO perf claim attached, and the reason is worth keeping: the single-loop version READ as a
    // 1.02-1.23x regression on the fold control (`max(b.age)` 125.7-127.5 ms before against
    // 129.0-156.8 after, non-overlapping at the bottom over three alternated rounds), and a
    // SECOND A/B after the split refuted it — before 141.4 / 160.1 / 146.9, after
    // 179.2 / 161.3 / 125.8, overlapping and non-monotonic. This row is bimodal ACROSS BUILDS
    // (125-180 for the same source), so three alternated rounds can read disjoint by luck.
    // The split stays because one loop per path is clearer, not because it was measured faster
    // (item 533).
    /*
     * HOISTED so the fold arm can FALL BACK to it (item 2159). `SUM_FOLD` bails on anything that is
     * not a plain number, because `aggregateOverValues` routes a temporal column to `temporalSum` and
     * that needs every value in hand. Re-running this arm keeps the temporal result and the error
     * messages identical to before the fold existed — at the cost of one extra walk, on a shape that
     * previously took this arm anyway.
     */
    const collect = (): Row[] | null => {
      const values: unknown[] = [];

      for (const walk of chosenWalks) {
        const rows = walk(graph, params);

        if (rows === null) {
          return null;
        }

        for (const row of rows) {
          const v = row[VALUE_COL];

          if (!isNullish(v)) {
            values.push(v);
          }
        }
      }

      return [{ [outName]: aggregateOverValues(pct!.name, values, pct!.frac) }];
    };

    if (fold === undefined) {
      return collect();
    }

    let acc = fold.init();

    for (const walk of chosenWalks) {
      const rows = walk(graph, params);

      // A DECLINE from the walk is a decline from here too: the general path has a better plan.
      if (rows === null) {
        return null;
      }

      for (const row of rows) {
        const v = row[VALUE_COL];

        // The array path folds over the non-null values and the streaming step skips nullish
        // the same way; this is the third place that rule lives, so it reads the same as both.
        if (!isNullish(v)) {
          try {
            acc = fold.step(acc, v);
          } catch (err) {
            /*
             * ONLY the private sentinel is caught — any other throw is a real error and must
             * propagate exactly as it did before this fold existed.
             *
             * **CURRENTLY UNREACHABLE DEFENCE IN DEPTH, and mutation says so**: a mutant replacing
             * this test with `false` survives, because `SUM_FOLD.step` is the only fold reaching this
             * site that throws at all, and the sentinel is all it throws. Kept for the same reason
             * item 2151 kept its `max === null`: the next fold wired here may throw something real, and
             * a `catch` that swallows everything would turn that into a silently wrong answer rather
             * than an error.
             */
            if (err !== NOT_PLAIN_NUMBERS) {
              throw err;
            }

            return collect();
          }
        }
      }
    }

    return [{ [outName]: fold.finish(acc) }];
  };

  // ITEM 1247 EXISTS BECAUSE ITEM 1246 CREATED AN EQUIVALENT-SPELLING INVERSION. That item
  // wired the per-endpoint extremum fold into `detectMultiHopAggregate` only, and this rung runs
  // EARLIER in the ladder and claims every ONE-item projection — so asking for one aggregate cost
  // MORE than asking for two. Measured at 200,000 nodes / 1,000,000 edges, one shape per process,
  // three alternated rounds:
  //
  // ```text
  //   RETURN min(x.name)                 145333-149023 us
  //   RETURN min(x.name), max(x.name)    102463-106737        1.42x FASTER for asking MORE
  // ```
  //
  // Disjoint by a wide margin, and this file's own note warns the single-aggregate row is bimodal
  // ACROSS BUILDS (125-180 for one source), which is why it was alternated within ONE build
  // rather than compared across two. That inversion is the bug class this repo is organised
  // around — two spellings of one question costing differently, both answering correctly — so the
  // fold is wired here on the same terms.
  //
  // A PERCENTILE never reaches it: `fold === undefined` there, and `primedEndpointExtremum` would
  // refuse the non-extremum name anyway. The `EXTREMA` test is what admits only `min`/`max`.
  return withPrimedEndpointExtremum(
    walkRows,
    m,
    outName,
    fold,
    { expr: argExpr, fn: agg?.argFn ?? compileExpr(argExpr) },
    EXTREMA.has(aggNode.name),
  );
};

/**
 * The IDEMPOTENT aggregates: folding a value twice gives the same answer as folding it once,
 * because the extremum of a multiset does not depend on multiplicity. That is what lets an
 * undirected hop be served as two walks over a graph that HAS self-loops (item 479).
 */
const EXTREMA = new Set(['min', 'max']);

/** One projected aggregate's accumulator in the MULTI-aggregate hop path (item 472). */
type HopAcc =
  | { readonly kind: 'rows'; readonly out: string }
  | { readonly kind: 'fold'; readonly out: string; readonly fold: AggFold; readonly col: string }
  // An aggregate with NO streaming fold — the four order-sensitive ones and the two percentiles
  // (item 552). It collects the column's non-null values and hands them to the same
  // `aggregateOverValues` the general path runs, which is what the single-aggregate twin's
  // non-foldable branch already does.
  | {
      readonly kind: 'values';
      readonly out: string;
      readonly col: string;
      readonly name: string;
      readonly frac: number;
    };

/**
 * One projected aggregate's accumulator on the MULTI-aggregate hop rung, or `null` to decline.
 *
 * Extracted from `detectMultiHopAggregate`'s item loop, which item 552 pushed past the
 * complexity gate: the decision is per ITEM and reads nothing from the loop but the column
 * index, so it separates cleanly. `collects` is the non-foldable admission — the four
 * order-sensitive names (which then force the start-driven walk, item 551) and the two
 * percentiles, which read no order and so need no forcing. Anything else without a fold
 * declines.
 */
const hopAccFor = (
  e: Extract<Expr, { kind: 'func' }>,
  out: string,
  col: string,
): { acc: HopAcc; extremum: boolean; orderSensitive: boolean } | null => {
  if (e.distinct) {
    return null;
  }

  if (e.star) {
    return e.name === 'count' && e.args.length === 0
      ? { acc: { kind: 'rows', out }, extremum: false, orderSensitive: false }
      : null;
  }

  const fold = e.args.length === 1 ? foldFor(e.name, false, false) : undefined;

  if (fold !== undefined) {
    return {
      acc: { kind: 'fold', out, fold, col },
      extremum: EXTREMA.has(e.name),
      orderSensitive: false,
    };
  }

  const frac = percentileFraction(e);
  // Admission and reordering are two questions: `ORDER_SENSITIVE_AGGREGATES` says this rung can
  // take the aggregate at all, `ORDER_SENSITIVE_WALK` says its order is observable (item 2401).
  const admitted = ORDER_SENSITIVE_AGGREGATES.has(e.name);

  if (frac === null || !(admitted ? e.args.length === 1 : PERCENTILES.has(e.name))) {
    return null;
  }

  return {
    acc: { kind: 'values', out, col, name: e.name, frac },
    extremum: false,
    orderSensitive: ORDER_SENSITIVE_WALK.has(e.name),
  };
};

/**
 * The same walk under TWO OR MORE foldable aggregates — `RETURN count(*), max(b.k)`.
 *
 * WHY THIS EXISTS. `detectHopAggregate` refuses `proj.items.length !== 1`, so a pair fell to the
 * general path exactly as the scan pair did before item 469 — and on a hop that is the expensive
 * one, because the general path materializes a `Binding` per EDGE. Measured at 200,000 nodes
 * over 1,000,000 edges (item 472): `max(b.age)` alone 153 ms, `count(*), max(b.age)` **668**,
 * `min(b.age), max(b.age)` 655.
 *
 * THE ADMISSION SET IS NO LONGER `foldFor`'s, and this comment claimed otherwise until item 2616
 * measured it. `foldFor` is the FIRST path and carries item 419's reason: the far-driven walk may
 * visit rows in a different order from the general path, so only an order-INDEPENDENT aggregate
 * may ride THAT walk — `count`/`min`/`max` qualify, `sum`/`avg` do not. But `hopAccFor`, extracted
 * at item 552, added a SECOND path: `ORDER_SENSITIVE_AGGREGATES` plus the two percentiles are
 * admitted as a `values` acc and set `orderSensitive`, which forces the START-driven walk (item
 * 551) — so they fold in the general path's order and are correct. `sum(b.k), max(b.k)` therefore
 * routes here and answers correctly; the restriction this paragraph used to advertise went away
 * with the extraction. `count(*)` is a row counter needing no projected column.
 * `multi-hop-aggregate-shape.test.ts` pins both paths.
 */
export const detectMultiHopAggregate = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cfirst: cm, cret } = twoClause;

  const proj = cret.projection;

  // `< 2` leaves the one-item shapes to `detectHopAggregate`, which runs first: the two rungs
  // are disjoint by ARITY, so this cannot regress the shape that one claims.
  if (
    proj.star ||
    proj.items.length < 2 ||
    proj.groupKeys.length !== 0 ||
    proj.having !== undefined ||
    !sortsOnOutputOnly(ret, proj) ||
    proj.skip !== undefined ||
    proj.limit !== undefined ||
    ret.projection.groupBy !== undefined
  ) {
    return null;
  }

  // `foldedAggs` carries an argument closure `compileProjection` already lowered; reusing it
  // keeps one compilation per expression. It is absent whenever any item is a `count(*)`
  // (`foldFor` refuses a star), which is why the fallback compiles the argument here.
  const lowered = new Map<object, CompiledExpr>();

  for (const a of proj.foldedAggs ?? []) {
    lowered.set(a.expr, a.argFn);
  }

  const accs: HopAcc[] = [];
  const synthItems: { expr: Expr; alias: string }[] = [];
  const synthCols: CReturnItem[] = [];
  const primedArgs: { expr: Expr; fn: CompiledExpr }[] = [];
  // Every item an extremum? Then a self-loop met twice changes nothing — see `EXTREMA`. A
  // `count(*)` row counter is NOT one, so one of those re-arms the self-loop decline.
  let allExtrema = true;
  // Does any item read the row ORDER? Then the walk must be the start-driven one (item 551).
  let orderSensitive = false;

  for (const [i, item] of ret.projection.items.entries()) {
    const e = item.expr;
    const out = proj.items[i].name;

    if (e.kind !== 'func') {
      return null;
    }

    const col = ` hopagg${i}`;
    const slot = hopAccFor(e, out, col);

    if (slot === null) {
      return null;
    }

    accs.push(slot.acc);
    allExtrema = allExtrema && slot.extremum;
    orderSensitive = orderSensitive || slot.orderSensitive;

    if (slot.acc.kind === 'rows') {
      continue;
    }

    const [argExpr] = e.args;
    const argFn = lowered.get(e) ?? compileExpr(argExpr);

    synthItems.push({ expr: argExpr, alias: col });
    synthCols.push({ name: col, fn: argFn, isAgg: false });
    // Carried for `primedEndpointExtremum`, which needs the EXPRESSION (to prove it reads only
    // the far endpoint) as well as the closure. One per non-`rows` acc, in acc order.
    primedArgs.push({ expr: argExpr, fn: argFn });
  }

  // All-`count(*)` projects nothing, and the walk needs an item to produce.
  if (synthItems.length === 0) {
    return null;
  }

  const synthRet: Clause = {
    ...ret,
    projection: {
      ...ret.projection,
      items: synthItems,
      distinct: false,
      groupBy: undefined,
      having: undefined,
      orderBy: undefined,
      skip: undefined,
      limit: undefined,
    },
  };
  const synthCret: CClause = {
    ...cret,
    projection: {
      star: false,
      distinct: false,
      aggregating: false,
      countedGroups: false,
      items: synthCols,
      // FALSE conservatively, for the reason the single-aggregate twin gives: nothing here
      // pages, so the field is unobservable and the safe value costs nothing.
      cannotFault: false,
      groupKeys: [],
      groupKeyNames: [],
      orderBy: [],
      orderNeedsOutput: false,
    },
  };
  // One walk for a directed hop, TWO for an undirected one — the same arrangement item 478
  // gave the single-aggregate twin, sound for the same reason: every admitted fold is
  // order-independent, so two passes emitting out-rows then in-rows cannot be told from the
  // general path's interleaving.
  const hopDir =
    m.kind === 'match' && m.patterns.length === 1 && m.patterns[0].segments.length === 1
      ? m.patterns[0].segments[0].rel.direction
      : 'out';

  // The undirected form runs two walks (all out-rows then all in-rows) where the general path
  // interleaves them per start vertex, so no flag can make that order the general path's.
  if (orderSensitive && hopDir === 'both') {
    return null;
  }

  const turned = hopAggregateWalks(m, synthRet, cm, synthCret, hopDir, {
    idempotent: allExtrema,
    forceStartDriven: orderSensitive,
  });

  if (turned === null) {
    return null;
  }

  const { walks, noSelfLoops, looped } = turned;

  const walkRows: RowsFn = (graph, params) => {
    // See the single-aggregate twin: two walks meet a self-loop twice, and the single
    // undirected walk does not.
    const chosen = noSelfLoops && graph.selfLoopCount !== 0 ? looped : undefined;

    if (chosen === undefined && noSelfLoops && graph.selfLoopCount !== 0) {
      return null;
    }

    const state = accs.map((a) => {
      if (a.kind === 'fold') {
        return a.fold.init();
      }

      return a.kind === 'values' ? [] : undefined;
    });
    let n = 0;

    for (const walk of chosen === undefined ? walks : [chosen]) {
      const rows = walk(graph, params);

      // A DECLINE from the walk is a decline from here: the general path has a better plan.
      if (rows === null) {
        return null;
      }

      for (const row of rows) {
        n += 1;

        // An INDEX loop rather than `accs.entries()`, which allocates a tuple per accumulator
        // per row — item 469 measured that at 40-55% of a multi-aggregate scan's cost.
        for (let i = 0; i < accs.length; i += 1) {
          const a = accs[i];

          if (a.kind === 'rows') {
            continue;
          }

          const v = row[a.col];

          if (isNullish(v)) {
            continue;
          }

          if (a.kind === 'values') {
            (state[i] as unknown[]).push(v);
          } else {
            state[i] = a.fold.step(state[i], v);
          }
        }
      }
    }

    const out: Row = {};

    for (let i = 0; i < accs.length; i += 1) {
      const a = accs[i];

      if (a.kind === 'rows') {
        out[a.out] = n;
      } else if (a.kind === 'values') {
        out[a.out] = aggregateOverValues(a.name, state[i] as unknown[], a.frac);
      } else {
        out[a.out] = a.fold.finish(state[i]);
      }
    }

    return [out];
  };

  // Item 1246's per-ENDPOINT fold, consulted before the per-ROW walk above.
  //
  // A SHAPE THAT DECLINES GETS `walkRows` ITSELF, not a wrapper around it, and that is
  // load-bearing rather than tidy. The first version always returned the wrapper and tested
  // `primed !== null` inside it — one closure-captured null check per QUERY, which cannot cost
  // anything. It cost 1.06x with DISJOINT ranges on `min(a.name), max(a.name)`, a shape this fold
  // refuses outright (243633 -> 258711 us, min of three alternated rounds). That is item 762's
  // shape: a branch added to a hot closure moves the code that does not use it. Returning the bare
  // closure makes the declining path byte-identical to what it was.
  const primed = primedEndpointExtremum(m, accs, primedArgs, allExtrema);

  if (primed === null) {
    return walkRows;
  }

  return (graph, params) => {
    // Still a RUN-TIME decline: vacuity is a property of the GRAPH (see
    // `primedEndpointExtremum`), so an admitted shape can still fall back per query.
    const rows = primed(graph, params);

    return rows ?? walkRows(graph, params);
  };
};

/**
 * `MATCH (a)-[:T]->(b) RETURN DISTINCT <several columns>` — item 1825.
 *
 * WHY A SECOND ONE-HOP DISTINCT RUNG WHEN `distinctShape` EXISTS. `distinctShape` is built around
 * a single `source` reading exactly one end, so it serves ONE COLUMN and declines the rest. Items
 * 1821/1822/1824 then gave the two-hop and chain widths multi-column `DISTINCT`, which left ONE hop
 * as the only width without it — and `rung-gap-screen.mjs` reported that as an INVERSION: two-column
 * `DISTINCT` cost **32.8 ms at one hop against 9.8 at two**, 3.4x the deeper cell and **14.3x its own
 * undeduped `rows` twin (2.3 ms)**. A shorter query costing more than a longer one.
 *
 * IT DOES NOT TOUCH `detectHopProjection`'S GATE, AND THAT IS DELIBERATE. `projectionIsStreamable`
 * refuses `distinct`, and relaxing it would put `DISTINCT` into the streaming/order-plan arms that
 * module is built around — where its own comments record **~280x** for a materializing route against
 * a lazy one under a `LIMIT`. So this asks the existing rung for the SAME rows with a synthetic
 * non-distinct projection and dedupes the result, which is item 1824's trick and leaves every
 * streaming decision exactly as it was.
 *
 * NARROWED TO NO SORT AND NO WINDOW, which is what makes the dedupe sound. Dedupe keeps one row
 * per key whatever order the rows arrive in, so it COMMUTES with the walk and the answer is the same
 * SET (`order-is-unspecified`). A `SKIP`/`LIMIT` does NOT commute — row order decides WHICH rows
 * survive — and `projectionIsStreamable` admits a skip-only page, so without this narrowing the
 * rung would have inherited one.
 *
 * TWO COLUMNS OR MORE, WHICH MAKES IT DISJOINT FROM `distinctProjection` RATHER THAN MERELY
 * ORDERED AFTER IT. The first cut accepted the single-column shape as well — the rung it delegates
 * to does not care how many items there are — and relied on sitting BELOW `distinctProjection` in
 * `runLinear`'s chain, because `distinctShape`'s walk dedupes WHILE walking (breaking out of a
 * vertex's bucket at the first qualifying edge when the dedup is keyed on the start) and this cannot.
 * That ordering is exactly the dependency `rung-precedence-decides-speed` records as a repeated
 * bug source, AND IT IS NOT TESTABLE: `routes-fired.test.ts`'s helper reports which detectors FIRED,
 * not which branch won, and both routes return the same answer, so a reordering would starve the
 * specialized rung with the whole suite green. Requiring `items.length > 1` removes the dependency
 * instead of documenting it — the two detectors cannot both accept a shape, so chain order is free.
 *
 * The cost of the narrowing is bounded and known: a ONE-column one-hop `DISTINCT` that
 * `distinctShape` declines stays on the general matcher, exactly as it does today. That is a win
 * not taken, not a regression.
 *
 * THE RUNTIME DECLINE IS PRESERVED. `detectHopProjection` returns a `RowsFn`, whose `null` means
 * "at execution time the general loop has a better plan (an index seek on the end it does not
 * drive)". Swallowing that with `?? []` would be a WRONG ANSWER — an empty result where the query
 * has rows — so the null is passed straight through and this is a `RowsFn`, not an `AlwaysRowsFn`.
 */
export const detectHopDistinctProjection = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { ret } = twoClause;

  if (
    !ret.projection.distinct ||
    !plainRowProjectionIgnoringDistinct(ret.projection) ||
    // See the header: TWO columns or more, so this cannot accept a shape `distinctProjection` does.
    ret.projection.items.length < 2
  ) {
    return null;
  }

  const inner = detectHopProjection(
    clauses,
    compiled.map((c, i) =>
      i === 1 && c.kind === 'return'
        ? { ...c, projection: { ...c.projection, distinct: false } }
        : c,
    ),
  );

  if (inner === null) {
    return null;
  }

  return (graph, params) => {
    const rows = inner(graph, params);

    return rows === null ? null : distinctRows(rows);
  };
};
