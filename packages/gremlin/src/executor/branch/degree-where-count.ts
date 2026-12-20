import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { matches, specializePredicate } from '../../predicates.js';
import { hopsOf, startGatesOf, walkWeights } from '../aggregate/element-group-count.js';
import { localDegreeRungs } from '../aggregate/local-degree-reduce.js';
import { bare, fold, headOf, type Reducer, vertexGateOf } from '../aggregate/walk-count-reduce.js';
import { allEqual, allPass, anyTrue } from '../all-pass.js';
import { adjacentEdges, otherEndpoint } from '../movement.js';
import { chainCsrFor, chainCsrWarm } from '../routes/count-shortcut.js';
import { denseWeights } from '../routes/dense-weights.js';
import {
  edgeHasExistence,
  hasAdjacency,
  hasPassingEdge,
  hasPassingNeighbour,
  type HopExistence,
  type HopHasExistence,
  hopThenHasExistence,
  vertexPasses,
  singleHopExistence,
} from '../routes/sub-plan-existence.js';
import { vertexDegreeTestOf } from '../runtime.js';
import { seekWorthTaking } from '../seek/index-seed.js';
import { edgeFilterWalkCount } from '../traverse/edge-filter-walk-count.js';
import { multiHopExistenceSlots } from '../traverse/multi-hop-existence.js';
import { propertyCountWalk } from '../traverse/property-count-walk.js';
import { chooseArmCount } from './choose-arm-count.js';
import { chooseArmSum } from './choose-arm-sum.js';
import { chooseConstantSum } from './choose-constant-sum.js';
/**
 * Item 3016: `V()[.hasLabel(L)].<vertex hops>.where|filter(<hop>.count().is(pred)).count()` — a walk count filtered by
 * the REACHED vertex's degree — as Σ over reached vertices of (walks reaching it) · [its degree passes], without a
 * traverser per walk. `walkWeights` (item 3011) gives the per-vertex walk counts; the test is item 2989's
 * `vertexDegreeTestOf`, the same per-vertex degree read `whereSubPlanStep` uses, so its multi-type guard and
 * predicate semantics are that route's. A count is order-free, so nothing about first-seen order matters here.
 *
 * Declined: no hop before the filter, a sub-plan that is not `[hop, count(), is(pred)]`, an unsound degree (the test
 * builder returns `undefined`), and any other step.
 */
import { coalesceHopReduce } from './coalesce-hop-reduce.js';
import { optionalMultiHopReduce } from './optional-multi-hop-reduce.js';
import { tagNeqCount } from './tag-neq-count.js';

/**
 * Item 3028: the per-vertex test a `where` / `filter` sub-plan stands for — item 2989's DEGREE test, item 1915's
 * adjacency EXISTENCE (`where(out(T))`), or item 3010's existence with `has` filters (`where(out(T).has(k, p))`). Each is
 * the same test those steps apply per traverser, so a walk count weighted by it is the generic count. At 200,000
 * vertices / fanout 8, `out().where(out().has(k, 1)).count()` ran item 3010's test over 1.6M traversers (2339 ms).
 */
const vertexTestOf = (
  plan: Plan,
  graph: Graph,
): ((v: Vertex) => boolean | undefined) | undefined => {
  const degree = vertexDegreeTestOf(plan, graph);

  if (degree !== undefined) {
    return degree;
  }

  const exists = singleHopExistence(plan);

  if (exists !== undefined) {
    return (v) => hasAdjacency(v, exists);
  }

  const passing = hopThenHasExistence(plan);

  if (passing !== undefined) {
    return passingNeighbourTest(passing, graph);
  }

  // Item 3184: an edge hop with `has` filters on the EDGE.
  const edgeHas = edgeHasExistence(plan);

  if (edgeHas !== undefined) {
    return (v) => hasPassingEdge(v, edgeHas);
  }

  // Item 3359: two hops or more, with vertex gates.
  const multi = multiHopExistenceSlots(plan, graph);

  if (multi === undefined) {
    return undefined;
  }

  const { test, slotOf } = multi;

  // A vertex the tables do not know has no edge of those types, so no walk leaves it.
  return (v) => {
    const slot = slotOf.get(v);

    return slot !== undefined && test(slot);
  };
};

/**
 * Item 3063: item 3010's `where(<hop>.has(k, p))` test over the cached CSR. The filters are evaluated ONCE PER VERTEX
 * into a mask, and a vertex passes when any neighbour slot in its dense range is set. The per-edge path ran
 * `passesAll` on `e.to` / `e.from` (a string-keyed lookup each) for every adjacent edge: `where(out().has(k, 1)).count()`
 * read 190 ms at 200,000 vertices / fanout 8. EXISTENCE is order-blind and duplicate-blind, so `chainCsrFor`'s
 * per-type bucket order and a multi-label edge appended once per label (which item 3061 could not accept for a sum)
 * change nothing here. `both` reads both directions. A vertex the tables do not know falls back to the per-edge test.
 */
/**
 * Item 3204: the CSR existence-with-filters test (item 3063) by SLOT, with the tables' slot index and list. A caller that
 * already holds a slot (the walk-weight loop, the zero-hop slot pass) skips `slotOf.get(v)`, a `Map` lookup per vertex
 * that was most of `where(out().has(k, 1)).count()`'s 35 ms at 200,000 vertices.
 */
const passingNeighbourSlots = (
  check: HopHasExistence,
  graph: Graph,
): {
  test: (slot: number) => boolean;
  slotOf: ReadonlyMap<Vertex, number>;
  vtx: readonly Vertex[];
} => {
  const { kind, labels } = check.hop;
  const tables = [kind !== 'in', kind !== 'out']
    .map((on, i) => (on ? chainCsrFor(graph, i === 0, labels) : undefined))
    .filter((t) => t !== undefined);
  const [{ slotOf, vtx }] = tables;
  // LAZY: 0 unknown, 1 passes, 2 fails. A small frontier must not pay for every vertex in the graph.
  const pass = new Uint8Array(vtx.length);
  const passes = (s: number): boolean => {
    if (pass[s] === 0) {
      pass[s] = vertexPasses(vtx[s], check) ? 1 : 2;
    }

    return pass[s] === 1;
  };

  const test = (slot: number): boolean => {
    for (const { memo } of tables) {
      const { flat, off, len } = memo;

      for (let i = off[slot], end = off[slot] + len[slot]; i < end; i += 1) {
        if (passes(flat[i])) {
          return true;
        }
      }
    }

    return false;
  };

  return { test, slotOf, vtx };
};

const passingNeighbourTest = (check: HopHasExistence, graph: Graph): ((v: Vertex) => boolean) => {
  const { test, slotOf } = passingNeighbourSlots(check, graph);

  return (v) => {
    const slot = slotOf.get(v);

    return slot === undefined ? hasPassingNeighbour(v, check) : test(slot);
  };
};

/**
 * Item 3204: a filter sub-plan as a SLOT test, when one is available: item 3203's degree test (warm tables only) or
 * item 3063's existence-with-filters test (whose tables `vertexTestOf` builds anyway). `undefined` otherwise.
 */
const slotTestOf = (
  plan: Plan,
  graph: Graph,
): { test: (slot: number) => boolean; vtx: readonly Vertex[] } | undefined => {
  const degree = denseDegreeTest(plan, graph);

  if (degree !== undefined) {
    return degree;
  }

  const passing =
    vertexDegreeTestOf(plan, graph) === undefined ? hopThenHasExistence(plan) : undefined;

  if (passing !== undefined) {
    return passingNeighbourSlots(passing, graph);
  }

  // Item 3359: two hops or more, with vertex gates.
  return multiHopExistenceSlots(plan, graph);
};

/**
 * Item 3064: NO hop before the filter, `V()[.hasLabel(L)].where|filter|not(<sub-plan>).count()`: each head vertex
 * weighs 1, so the count is how many pass (or, under `not`, FAIL) the same per-vertex test. These ran item 3010's
 * per-traverser `hopHasExistenceStep` (180 ms for `where(out().has(k, 1)).count()` at 200,000 vertices / fanout 8),
 * which evaluates the filters on `e.to` per edge; the test here is item 3063's CSR pass mask. A `not` keeps exactly the
 * vertices its sub-plan yields NOTHING for, which is the test's `false`.
 */
/**
 * Item 3068: `V()[.hasLabel(L)].optional(<hop>.has(k, p)…).count()`. `optional(X)` emits X's results when there are
 * any and the input itself otherwise, so the count is Σ over the head vertices of `c > 0 ? c : 1`, where `c` is how many
 * adjacent edges lead to a vertex passing the filters (each edge once: a parallel edge is two results). The filters are
 * item 3010's (`hopThenHasExistence`). Item 2027 fused `optional(<bare hop>).count()`; with a filter inside, the
 * generic `optional` ran per traverser: `optional(out().has(k, 1)).count()` read 515 ms at 200,000 vertices / fanout 8.
 * The CSR is used only where it lists each edge ONCE (one label, or no multi-type edge in the graph); otherwise the
 * per-edge buckets are walked.
 */
const optionalFilteredCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const [opt, last] = steps.slice(-2);

  if (
    head === undefined ||
    steps.length !== head.next + 2 ||
    last?.kind !== 'count' ||
    !bare(last) ||
    opt?.kind !== 'optional' ||
    !('plan' in opt)
  ) {
    return undefined;
  }

  const check = hopThenHasExistence(opt.plan);

  if (check === undefined) {
    return undefined;
  }

  const count = passingNeighbourCount(check, graph);
  let total = 0;

  for (const v of head.label === undefined
    ? graph.vertices
    : (graph.verticesByLabel.get(head.label) ?? [])) {
    total += Math.max(1, count(v));
  }

  return [total];
};

/** How many adjacent edges lead to a vertex passing `check`'s filters (multiplicity kept), per vertex. */
const passingNeighbourCount = (check: HopHasExistence, graph: Graph): ((v: Vertex) => number) => {
  const { kind, labels } = check.hop;
  const passes = (u: Vertex): boolean => vertexPasses(u, check);

  if (labels.length !== 1 && graph.multiTypeEdgeCount !== 0) {
    // The hop step's OWN iterator and endpoint: an edge carrying two of the named labels is one result, as there.
    return (v) => {
      let c = 0;

      for (const e of adjacentEdges(kind, graph, v, labels)) {
        c += passes(otherEndpoint(kind, e, v)) ? 1 : 0;
      }

      return c;
    };
  }

  const tables = [kind !== 'in', kind !== 'out']
    .map((on, i) => (on ? chainCsrFor(graph, i === 0, labels) : undefined))
    .filter((t) => t !== undefined);
  const [{ slotOf, vtx }] = tables;
  const pass = new Uint8Array(vtx.length);

  return (v) => {
    const slot = slotOf.get(v);
    let c = 0;

    for (const { memo } of tables) {
      const { flat, off, len } = memo;

      for (let i = off[slot!], end = off[slot!] + len[slot!]; i < end; i += 1) {
        const u = flat[i];

        if (pass[u] === 0) {
          pass[u] = passes(vtx[u]) ? 1 : 2;
        }

        c += pass[u] === 1 ? 1 : 0;
      }
    }

    return c;
  };
};

/**
 * Item 3203: `[out|in|both(T…), count(), is(pred)]` (item 2989's degree filter) as a test of a chain-table SLOT: the
 * degree is the sum of the hop's tables' `len[slot]` (both = out + in, so a self-loop counts from each side, as
 * `hopDegree` and the walk have it), tested with the `is` step's own predicate. Sound under `vertexDegreeOf`'s guard
 * (one label, or no edge carrying two). ONLY when every table is WARM (item 3134's policy; every table ASKED first,
 * item 3177's lesson). The adjacency read was the cost: an IN-degree test read 52 ms over 200,000 vertices against 17
 * for the out-degree one, the in-edge sets being scattered across the heap where the out-edge sets were built in order.
 */
const denseDegreeTest = (
  plan: Plan,
  graph: Graph,
): { test: (slot: number) => boolean; vtx: readonly Vertex[] } | undefined => {
  const [hop, count, is] = plan.steps;

  if (
    plan.steps.length !== 3 ||
    (hop.kind !== 'out' && hop.kind !== 'in' && hop.kind !== 'both') ||
    !bare(hop, ['labels']) ||
    count.kind !== 'count' ||
    !bare(count) ||
    is.kind !== 'is' ||
    (hop.labels.length !== 1 && graph.multiTypeEdgeCount !== 0)
  ) {
    return undefined;
  }

  const sides = hop.kind === 'both' ? [true, false] : [hop.kind === 'out'];
  const warm = sides.map((forward) => chainCsrWarm(graph, forward, hop.labels));

  if (!warm.every(Boolean)) {
    return undefined;
  }

  const tables = sides.map((forward) => chainCsrFor(graph, forward, hop.labels));
  const { pred } = is;
  const accept = specializePredicate(pred) ?? ((x: unknown) => matches(pred, x));
  const [first, second] = tables.map((t) => t.memo.len);
  // The slot list of a table just confirmed warm (every chain table numbers vertices the same way).
  const [{ vtx }] = tables;

  return second === undefined
    ? { test: (slot) => accept(first[slot]), vtx }
    : { test: (slot) => accept(first[slot] + second[slot]), vtx };
};

/** A filter step's plain hop EXISTENCES with the value they must give (`not` wants false), or `undefined`. */
const hopExistences = (step: Step): { hops: HopExistence[]; want: boolean } | undefined => {
  if ((step.kind === 'where' || step.kind === 'filter' || step.kind === 'not') && 'plan' in step) {
    const hop = singleHopExistence(step.plan);

    return hop === undefined ? undefined : { hops: [hop], want: step.kind !== 'not' };
  }

  if (step.kind === 'and' && step.plans.length > 0) {
    const hops = step.plans.map(singleHopExistence);

    return hops.every((h) => h !== undefined) ? { hops, want: true } : undefined;
  }

  return undefined;
};

/**
 * Item 3600: every check's tests return its `want` on `v`. The loop form of
 * `checks.every(({ tests, want }) => tests.every((test) => test(v) === want))`, two closures per start vertex.
 */
const everyCheckHolds = <V>(
  checks: readonly { tests: readonly ((v: V) => boolean | undefined)[]; want: boolean }[],
  v: V,
): boolean => {
  // eslint-disable-next-line prefer-for-of -- per start vertex, as `allEqual`
  for (let c = 0; c < checks.length; c += 1) {
    if (!allEqual(checks[c].tests, v, checks[c].want)) {
      return false;
    }
  }

  return true;
};

/**
 * Item 3598's fix in a sibling (item 3599): every existence check holds at `slot` (some table has a neighbour there, or
 * none does, as `want` says), by index loops. The `checks.every(({ tables, want }) => tables.some((len) => …))` form it
 * replaces captured the slot, so it built TWO closures per vertex: `not(out()).count()` allocated 400k `Function`s per
 * run at 200,000 vertices, from the cached CSR, in a 4 ms query.
 */
const slotPassesChecks = (
  checks: readonly { tables: readonly (readonly number[])[]; want: boolean }[],
  slot: number,
): boolean => {
  // eslint-disable-next-line prefer-for-of -- a calling body: `for…of` would materialize `{ value, done }` per check
  for (let c = 0; c < checks.length; c += 1) {
    const { tables, want } = checks[c];
    let any = false;

    // eslint-disable-next-line prefer-for-of -- per slot, as above
    for (let t = 0; t < tables.length && !any; t += 1) {
      any = tables[t][slot] > 0;
    }

    if (any !== want) {
      return false;
    }
  }

  return true;
};

/**
 * Item 3177: a chain of PLAIN hop existences over the cached CSR — one pass over the slots, a vertex passing when each
 * hop's slot in its table(s) is non-empty. The per-vertex closure path read each vertex's adjacency boxes per test
 * (`and(out(), in()).count()` 67-89 ms at 200,000 vertices). EXISTENCE is order- and duplicate-blind, so the tables'
 * bucket order and a multi-label edge listed per label change nothing (item 3063's argument); every chain table numbers
 * vertices the same way (eager slots). ONLY when every table is already WARM (`chainCsrWarm`, item 3134's second-ask
 * policy): building one costs ~180 ms, more than the closure path. `undefined` falls back to that path.
 */
const denseExistenceCount = (
  filters: readonly Step[],
  label: string | undefined,
  graph: Graph,
): number | undefined => {
  const parsed = filters.map(hopExistences);

  if (parsed.length === 0 || parsed.some((p) => p === undefined)) {
    return undefined;
  }

  const all = (parsed as { hops: HopExistence[]; want: boolean }[]).flatMap(({ hops, want }) =>
    hops.map(({ kind, labels }) => ({
      labels,
      want,
      sides: kind === 'both' ? [true, false] : [kind === 'out'],
    })),
  );
  /*
   * EVERY table is ASKED before deciding, with no short-circuit. `chainCsrWarm` records the ask as a side effect, so an
   * `every` stopping at the first cold table left the others unasked: the first cut built the `out` table on the
   * second run and the `in` table on the third, each run also paying the slow path (201, 210, 190, then 4 ms).
   */
  const warm = all.flatMap(({ labels, sides }) =>
    sides.map((forward) => chainCsrWarm(graph, forward, labels)),
  );

  if (!warm.every(Boolean)) {
    return undefined;
  }

  const checks: { tables: readonly number[][]; want: boolean }[] = [];
  let vtx: readonly Vertex[] | undefined;

  for (const { labels, want, sides } of all) {
    const tables = sides.map((forward) => chainCsrFor(graph, forward, labels));

    vtx ??= tables[0].vtx;
    checks.push({ tables: tables.map((t) => t.memo.len), want });
  }

  if (vtx === undefined) {
    return undefined;
  }

  let total = 0;

  for (let v = 0; v < vtx.length; v += 1) {
    if ((label === undefined || vtx[v].labelSet.has(label)) && slotPassesChecks(checks, v)) {
      total += 1;
    }
  }

  return total;
};

/** One filter step as `[its per-vertex tests, the value each must give]`, or `undefined`. */
/**
 * Item 3202: one `or` branch as a per-vertex test. A branch of `has` steps ONLY is those property tests in conjunction,
 * each the general `has` step's own (`specializePredicate ?? matches` on `v.properties[key]`); anything else is the
 * sub-plan test `vertexTestOf` hands `where`. `or(has(k, 1), has(n, lt(10))).count()` read 44-46 ms at 200,000 vertices
 * on the generic path, against ~3 for each half alone (a same-key `or` already folds to `within`, item 1312).
 */
const branchTestOf = (
  plan: Plan,
  graph: Graph,
): ((v: Vertex) => boolean | undefined) | undefined => {
  const { steps } = plan;
  // Item 3257: any vertex filter `vertexGateOf` reads (`has`, `hasKey`, `hasNot`, `hasLabel`), each the step's own test;
  // `has(k)` normalizes to `hasKey`, so `and(out(), has(k))` fell to the per-traverser path.
  const gates = steps.map(vertexGateOf);

  if (steps.length === 0 || !gates.every((g) => g !== undefined)) {
    return vertexTestOf(plan, graph);
  }

  const checks = gates as ((v: Vertex) => boolean)[];

  // One `has` (the common branch) is its own closure: no per-vertex `every` over a one-element list.
  // Item 3600: `allPass`, not `checks.every((check) => check(v))`, whose callback was a closure per vertex.
  return checks.length === 1 ? checks[0] : (v) => allPass(checks, v);
};

const filterTests = (
  step: Step | undefined,
  graph: Graph,
): { tests: ((v: Vertex) => boolean | undefined)[]; want: boolean } | undefined => {
  // Item 3376: a bare vertex GATE among the filters (`has(k, lt(50)).where(…)`), the step's own test, unless an index can
  // seek it (items 3374 / 3375: a seekable start stays with the generic path, which seeks it). It read 542 ms for
  // `hasLabel(Q).has(k, lt(50)).where(out().out().has(k, 3)).count()` at 200,000 vertices / fanout 8.
  const gate = vertexGateOf(step);

  if (gate !== undefined && step !== undefined) {
    return seekWorthTaking(step, graph.vertexPropertyIndex, graph.verticesById.size)
      ? undefined
      : { tests: [gate], want: true };
  }

  if (
    (step?.kind === 'where' || step?.kind === 'filter' || step?.kind === 'not') &&
    'plan' in step
  ) {
    const test = vertexTestOf(step.plan, graph);

    return test === undefined ? undefined : { tests: [test], want: step.kind !== 'not' };
  }

  // Item 3177: `and(a, b, …)` keeps a traverser when EVERY sub-traversal yields, so it is those tests in conjunction.
  if (step?.kind === 'and') {
    // Item 3257: a branch of plain `has` steps too (`and(out(), has(k))`), as `or` already takes (item 3202).
    const tests = step.plans.map((p) => branchTestOf(p, graph));

    return tests.every((t) => t !== undefined) ? { tests, want: true } : undefined;
  }

  // Item 3202: `or(a, b, …)` keeps a traverser when ANY sub-traversal yields: one disjunctive test.
  if (step?.kind === 'or' && step.plans.length > 0) {
    const tests = step.plans.map((p) => branchTestOf(p, graph));

    if (!tests.every((t) => t !== undefined)) {
      return undefined;
    }

    const branches = tests as ((v: Vertex) => boolean | undefined)[];
    const [first, second] = branches;
    // Two branches (the common `or`) as a plain `||`, not a per-vertex `some`.
    const either =
      branches.length === 2
        ? (v: Vertex): boolean => first(v) === true || second(v) === true
        : (v: Vertex): boolean => anyTrue(branches, v);

    return { tests: [either], want: true };
  }

  return undefined;
};

let lonesAndGated = 0;

/** How many lone-`and` zero-hop counts ran as one vertex gate (item 3602): a test's evidence of the route. */
export const loneAndGatedCountsForTest = (): number => lonesAndGated;

/** Item 3602: a lone `and` start gate's count, as ONE prebuilt vertex gate (see the call site), or `undefined`. */
const loneAndGatedCount = (
  step: Step,
  label: string | undefined,
  graph: Graph,
): unknown[] | undefined => {
  const gate = vertexGateOf(step);

  if (gate === undefined) {
    return undefined;
  }

  let n = 0;
  // `forEach` with one visitor: a calling `for…of` over a Map / Set view materializes `{ value, done }` per vertex in a
  // mixed process (items 3560 / 3587).
  const visit = (v: Vertex): void => {
    if (gate(v)) {
      n += 1;
    }
  };

  lonesAndGated += 1;

  if (label === undefined) {
    graph.verticesById.forEach(visit);
  } else {
    graph.verticesByLabel.get(label)?.forEach(visit);
  }

  return [n];
};

/**
 * Item 3177: a CHAIN of filters too — `where(out()).where(in())`, `filter(a).filter(b)`, `and(a, b)`, mixed with `not`.
 * A traverser survives the chain exactly when it passes each filter in turn, and every test here is a function of the
 * vertex alone, so the count is the vertices passing all of them. One filter is item 3016's shape unchanged.
 * `and(out(), in()).count()` read 89 ms at 200,000 vertices / fanout 8, against one filter's 13.
 */
const zeroHopWhereCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const last = steps.at(-1);

  if (head === undefined || steps.length < head.next + 2 || last?.kind !== 'count' || !bare(last)) {
    return undefined;
  }

  const dense = denseExistenceCount(steps.slice(head.next, -1), head.label, graph);

  if (dense !== undefined) {
    return [dense];
  }

  // Item 3203: one `where` / `filter` DEGREE filter, as a pass over the warm tables' slots.
  const lone = steps.length === head.next + 2 ? steps[head.next] : undefined;
  // Item 3583: `not(<sub-plan>)` is the same slot test NEGATED: it keeps a vertex exactly when `where` drops it. Census
  // BE16 `V().not(out().has(k, 1)).count()` scanned each vertex's bucket instead (191 ms, 200k objects), against
  // BE11's `where` spelling of the same test at 30. A vertex OUTSIDE the slot table would be kept by `not` and never
  // visited by this loop, so `not` takes it only when the table covers every vertex. That guard is a SURVIVOR by item
  // 1016's rule: the slot tables are built over every vertex today (mutating it away moved no answer), and it is kept
  // as the statement this negation depends on.
  const negate = lone?.kind === 'not';
  const candidate =
    (lone?.kind === 'where' || lone?.kind === 'filter' || negate) && 'plan' in lone
      ? slotTestOf(lone.plan, graph)
      : undefined;
  const slotTest =
    candidate !== undefined && negate && candidate.vtx.length !== graph.vertexCount
      ? undefined
      : candidate;

  if (slotTest !== undefined) {
    const { vtx, test } = slotTest;
    let n = 0;

    notSlotRuns += negate ? 1 : 0;

    for (let v = 0; v < vtx.length; v += 1) {
      if ((head.label === undefined || vtx[v].labelSet.has(head.label)) && test(v) !== negate) {
        n += 1;
      }
    }

    return [n];
  }

  const chain = steps.slice(head.next, -1);

  // A lone `and` kept its fused per-traverser path while the tables are cold: it measured 102-105 ms on a first run
  // against this function's closure loop's 121-137. Item 3602: when `vertexGateOf` reads the `and` (item 3601: every
  // branch a gate chain or a one-hop gate) it is ONE prebuilt test per vertex, no tables and no per-vertex closures.
  // `V().and(out(), has(k, 1)).count()` read 130-144 ms / 5.8M objects on that per-traverser path.
  if (chain.length === 1 && chain[0].kind === 'and') {
    return loneAndGatedCount(chain[0], head.label, graph);
  }

  const filters = chain.map((s) => filterTests(s, graph));

  if (filters.some((f) => f === undefined)) {
    return undefined;
  }

  const checks = filters as { tests: ((v: Vertex) => boolean | undefined)[]; want: boolean }[];
  let total = 0;
  // Item 3615: `forEach` with one visitor, not `for (const v of graph.vertices)`: that getter returns a fresh iterator,
  // and with a CALLING body the loop materialized an iterator result per vertex in a mixed process (census BI17,
  // rewritten by item 3380 to `V().where(outE().has(w, 1)).count()`: 200,000 objects a run in the BI family). Item
  // 3614's fix in a sibling.
  const one = checks.length === 1 && checks[0].tests.length === 1 ? checks[0] : undefined;
  const visit =
    one === undefined
      ? (v: Vertex): void => {
          if (everyCheckHolds(checks, v)) {
            total += 1;
          }
        }
      : (v: Vertex): void => {
          if (one.tests[0](v) === one.want) {
            total += 1;
          }
        };

  if (head.label === undefined) {
    graph.verticesById.forEach(visit);
  } else {
    graph.verticesByLabel.get(head.label)?.forEach(visit);
  }

  return [total];
};

/**
 * Item 3084: `<hops>.where|filter(<per-vertex test>).values(k).sum|mean|min|max()` — the reached vertices' values, each
 * weighted by its walks `C(v)` when it passes the test, through `walkCountReduce`'s exact `fold`: safe integers with
 * `Σ|x|·C ≤ 2^53` for sum / mean, primitives without `-0` for min / max, and `undefined` (the generic pipeline)
 * for anything it cannot answer exactly. `out().where(out().count().is(gt(5))).values(n).sum()` read 979 ms at 200,000
 * vertices / fanout 8.
 */
const REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max']);

/**
 * Item 3382: the hop chain between the head and `to`, after any vertex GATES on the starts (item 3377's `startGatesOf`,
 * which declines an index-seekable gate, so the generic path seeks it), and the gates as one start test. `hops` is
 * `undefined` when the rung must decline. Before this, a gate after the head ended the hop parse: at 200,000 vertices /
 * fanout 8, `hasLabel(Q).has(k, lt(50)).out().where(out().has(k, 3)).count()` read 303 ms against the ungated 25.
 */
const gatedHops = (
  plan: Plan,
  next: number,
  to: number,
  graph: Graph,
): { hops: ReturnType<typeof hopsOf>; startTest: ((v: Vertex) => boolean) | undefined } => {
  const start = startGatesOf(plan, next, graph);

  return start === undefined
    ? { hops: undefined, startTest: undefined }
    : { hops: hopsOf(plan, start.from, to), startTest: start.startTest };
};

const degreeWhereReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const [filter, read, last] = steps.slice(-3);

  if (
    head === undefined ||
    steps.length < head.next + 4 ||
    last === undefined ||
    !REDUCERS.has(last.kind) ||
    !bare(last) ||
    read?.kind !== 'values' ||
    read.keys.length !== 1 ||
    (filter?.kind !== 'where' && filter?.kind !== 'filter') ||
    !('plan' in filter)
  ) {
    return undefined;
  }

  // Item 3382: vertex GATES on the starts too (`gatedHops`).
  const { hops, startTest } = gatedHops(plan, head.next, steps.length - 3, graph);
  const test = hops === undefined ? undefined : vertexTestOf(filter.plan, graph);

  if (hops === undefined || test === undefined) {
    return undefined;
  }

  const dense = denseWeights(graph, head.label, hops, undefined, startTest);
  const vtx: Vertex[] = [];
  const kept: number[] = [];

  // Item 3621: the dense arrays by index, as in `hopFilterWalk` below; the sparse walk keeps its pairs.
  if (dense === undefined) {
    for (const [v, w] of walkWeights(graph, head.label, hops, startTest)) {
      if (test(v) === true) {
        vtx.push(v);
        kept.push(w);
      }
    }
  } else {
    for (let slot = 0; slot < dense.vtx.length; slot += 1) {
      if (dense.ways[slot] !== 0 && test(dense.vtx[slot]) === true) {
        vtx.push(dense.vtx[slot]);
        kept.push(dense.ways[slot]);
      }
    }
  }

  return fold(vtx, Float64Array.from(kept), read.keys[0], last.kind as Reducer);
};

/**
 * Item 3257: `<hops>.not|and|or(<per-vertex tests>)` then a bare `count()` or `values(k).sum|mean|min|max()`, as a walk
 * weighted by the filter's `filterTests` (the zero-hop chain's own, item 3177: `not` keeps a vertex whose test is
 * `false`, `undefined` fails both). `where` / `filter` keep item 3016 / 3084's tuned paths above. After a hop these
 * ran per traverser: `out().not(out()).count()` 890 ms and `out().and(out(), has(k)).count()` 2219 at 200,000
 * vertices / fanout 8, against `out().where(out()).count()`'s 22.
 */
const hopFilterWalk = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const last = steps.at(-1);
  const reduce = last !== undefined && REDUCERS.has(last.kind);
  const at = steps.length - (reduce ? 3 : 2);
  const filter = steps[at];
  const read = steps[at + 1];

  if (
    head === undefined ||
    at <= head.next ||
    last === undefined ||
    !bare(last) ||
    (last.kind !== 'count' && !reduce) ||
    (reduce && (read?.kind !== 'values' || read.keys.length !== 1 || !bare(read, ['keys']))) ||
    (filter?.kind !== 'not' && filter?.kind !== 'and' && filter?.kind !== 'or')
  ) {
    return undefined;
  }

  // Item 3382: vertex GATES on the starts too (`gatedHops`).
  const { hops, startTest } = gatedHops(plan, head.next, at, graph);
  const parsed = hops === undefined ? undefined : filterTests(filter, graph);

  if (hops === undefined || parsed === undefined) {
    return undefined;
  }

  const { tests, want } = parsed;
  const keep =
    tests.length === 1
      ? (v: Vertex): boolean => tests[0](v) === want
      : (v: Vertex): boolean => allEqual(tests, v, want);
  const dense = denseWeights(graph, head.label, hops, undefined, startTest);
  const vtx: Vertex[] = [];
  const kept: number[] = [];
  let total = 0;
  // Item 3621: the DENSE arrays are read by index, not through `denseEntries`' `[vertex, ways]` pair per reached slot
  // (census U12 `out().not(out()).count()`: 200,000 arrays a run; items 3572 / 3588's fix in a sibling). The sparse
  // walk keeps its pairs.
  const take = (v: Vertex, w: number): void => {
    if (!keep(v)) {
      return;
    }

    if (reduce) {
      vtx.push(v);
      kept.push(w);
    } else {
      total += w;
    }
  };

  if (dense === undefined) {
    for (const [v, w] of walkWeights(graph, head.label, hops, startTest)) {
      take(v, w);
    }
  } else {
    for (let slot = 0; slot < dense.vtx.length; slot += 1) {
      if (dense.ways[slot] !== 0) {
        take(dense.vtx[slot], dense.ways[slot]);
      }
    }
  }

  if (!reduce) {
    return [total];
  }

  return fold(
    vtx,
    Float64Array.from(kept),
    (read as Extract<Step, { kind: 'values' }>).keys[0],
    last.kind as Reducer,
  );
};

let notSlotRuns = 0;

/** How many `not(…).count()` plans the negated slot test answered: a test's evidence of the route (item 3583). */
export const notSlotRunsForTest = (): number => notSlotRuns;

export const degreeWhereCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const zeroHop =
    zeroHopWhereCount(plan, graph) ??
    optionalFilteredCount(plan, graph) ??
    degreeWhereReduce(plan, graph) ??
    // Item 3122: a `coalesce` of single vertex hops under a values reducer, as a weighted fold.
    coalesceHopReduce(plan, graph) ??
    // Item 3480: `optional(<two or more vertex hops>)` under a values reducer or a count, as a weighted fold.
    optionalMultiHopReduce(plan, graph) ??
    // Item 3186: `choose(<per-vertex test>, constant(a), constant(b)).sum()` from the passing count.
    chooseConstantSum(plan, graph, vertexTestOf) ??
    // Item 3225: hops and a `values(k)` arm too, with a vertex-filter test, as a weighted sum.
    chooseArmSum(plan, graph) ??
    // Item 3258: the same choose shape under a count, each arm as a per-vertex result count.
    chooseArmCount(plan, graph, denseWeights) ??
    // Item 3261: `<hops>.as(a).<hop>.where(neq(a)).count()`, the hop minus self-loops, walk-weighted.
    tagNeqCount(plan, graph, denseWeights) ??
    // Item 3265: `<hops>.outE|inE|bothE(T).has(…)[.inV].count()`, the passing adjacent edges, walk-weighted.
    edgeFilterWalkCount(plan, graph, denseWeights) ??
    // Item 3284: `<hops>.properties|values([k…]).count()`, each reached vertex's owned-property count, walk-weighted.
    propertyCountWalk(plan, graph, denseWeights) ??
    // Item 3290: `<hops>.local(<hop>.limit(n)).count()`, walks times min(n, degree).
    // Item 3625: and `<hops>.local(<hop>.count()).max|min|sum()`, the reached vertices' degrees folded directly.
    localDegreeRungs(plan, graph, denseWeights) ??
    hopFilterWalk(plan, graph);

  if (zeroHop !== undefined) {
    return zeroHop;
  }

  const { steps } = plan;
  const head = headOf(steps);
  const filter = steps.at(-2);
  const last = steps.at(-1);

  if (
    head === undefined ||
    steps.length < head.next + 3 ||
    last?.kind !== 'count' ||
    !bare(last) ||
    (filter?.kind !== 'where' && filter?.kind !== 'filter') ||
    !('plan' in filter)
  ) {
    return undefined;
  }

  // Item 3382: vertex GATES on the starts too (`gatedHops`).
  const { hops, startTest } = gatedHops(plan, head.next, steps.length - 2, graph);
  const test = hops === undefined ? undefined : vertexTestOf(filter.plan, graph);

  if (hops === undefined || test === undefined) {
    return undefined;
  }

  let total = 0;
  const dense = denseWeights(graph, head.label, hops, undefined, startTest);

  if (dense !== undefined) {
    const { vtx, ways } = dense;

    // Item 3203: a degree filter reads the tables' slot lengths when they are warm, not each vertex's adjacency boxes.
    const slotTest = slotTestOf(filter.plan, graph)?.test;

    for (let slot = 0; slot < vtx.length; slot += 1) {
      if (
        ways[slot] !== 0 &&
        (slotTest === undefined ? test(vtx[slot]) === true : slotTest(slot))
      ) {
        total += ways[slot];
      }
    }

    return [total];
  }

  for (const [v, w] of walkWeights(graph, head.label, hops, startTest)) {
    if (test(v) === true) {
      total += w;
    }
  }

  return [total];
};

// Item 3347: `denseWeights` moved to `dense-weights.ts` (it closed an import cycle with `choose-arm-sum.ts`); re-exported
// for its existing importers.
export { denseWeights };
