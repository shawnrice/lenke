import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../ast.js';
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
import { chainCsrFor } from './count-shortcut.js';
import { hopsOf, walkWeights } from './element-group-count.js';
import { adjacentEdges, otherEndpoint } from './movement.js';
import { vertexDegreeTestOf } from './runtime.js';
import {
  hasAdjacency,
  hasPassingNeighbour,
  type HopHasExistence,
  hopThenHasExistence,
  singleHopExistence,
} from './sub-plan-existence.js';
import { bare, fold, headOf, type Reducer } from './walk-count-reduce.js';

type Hops = NonNullable<ReturnType<typeof hopsOf>>;

/**
 * The walk weights over `chainCsrFor`'s flat tables — a dense array per level instead of a `Map` and a generator per
 * vertex (the order-preserving `walkWeights` measured 45 ms here). SOUND only where those tables are: `out` / `in`
 * hops (item 3083: `both` too, as the out then the in table), and one named type or no two-type edge (the tables sum per-type buckets). `undefined` otherwise.
 */
export const denseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: Hops,
): { vtx: readonly Vertex[]; ways: Float64Array } | undefined => {
  if (hops.some((h) => h.labels.length !== 1 && graph.multiTypeEdgeCount !== 0)) {
    return undefined;
  }

  // Item 3083: `both` is the out table THEN the in table (a self-loop is in both, as `both()` emits it twice).
  const tables = hops.map((h) =>
    h.kind === 'both'
      ? [chainCsrFor(graph, true, h.labels), chainCsrFor(graph, false, h.labels)]
      : [chainCsrFor(graph, h.kind === 'out', h.labels)],
  );
  const [[{ vtx, slotOf }]] = tables;
  let ways = new Float64Array(vtx.length);

  for (const v of label === undefined ? vtx : (graph.verticesByLabel.get(label) ?? [])) {
    const slot = slotOf.get(v);

    if (slot !== undefined) {
      ways[slot] += 1;
    }
  }

  for (const level of tables) {
    const next = new Float64Array(vtx.length);

    for (const { memo } of level) {
      const { flat, off, len } = memo;

      for (let slot = 0; slot < vtx.length; slot += 1) {
        const m = ways[slot];

        if (m !== 0) {
          for (let i = off[slot], end = off[slot] + len[slot]; i < end; i += 1) {
            next[flat[i]] += m;
          }
        }
      }
    }

    ways = next;
  }

  return { vtx, ways };
};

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

  return passing === undefined ? undefined : passingNeighbourTest(passing, graph);
};

/**
 * Item 3063: item 3010's `where(<hop>.has(k, p))` test over the cached CSR. The filters are evaluated ONCE PER VERTEX
 * into a mask, and a vertex passes when any neighbour slot in its dense range is set. The per-edge path ran
 * `passesAll` on `e.to` / `e.from` (a string-keyed lookup each) for every adjacent edge: `where(out().has(k, 1)).count()`
 * read 190 ms at 200,000 vertices / fanout 8. EXISTENCE is order-blind and duplicate-blind, so `chainCsrFor`'s
 * per-type bucket order and a multi-label edge appended once per label (which item 3061 could not accept for a sum)
 * change nothing here. `both` reads both directions. A vertex the tables do not know falls back to the per-edge test.
 */
const passingNeighbourTest = (check: HopHasExistence, graph: Graph): ((v: Vertex) => boolean) => {
  const { kind, labels } = check.hop;
  const tables = [kind !== 'in', kind !== 'out']
    .map((on, i) => (on ? chainCsrFor(graph, i === 0, labels) : undefined))
    .filter((t) => t !== undefined);
  const [{ slotOf, vtx }] = tables;
  // LAZY: 0 unknown, 1 passes, 2 fails. A small frontier must not pay for every vertex in the graph.
  const pass = new Uint8Array(vtx.length);
  const passes = (s: number): boolean => {
    if (pass[s] === 0) {
      const props = vtx[s].properties;
      let ok = true;

      for (let i = 0; i < check.keys.length && ok; i += 1) {
        ok = check.tests[i](props[check.keys[i]]);
      }

      pass[s] = ok ? 1 : 2;
    }

    return pass[s] === 1;
  };

  return (v) => {
    const slot = slotOf.get(v);

    if (slot === undefined) {
      return hasPassingNeighbour(v, check);
    }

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
  const passes = (u: Vertex): boolean => {
    for (let i = 0; i < check.keys.length; i += 1) {
      if (!check.tests[i](u.properties[check.keys[i]])) {
        return false;
      }
    }

    return true;
  };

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

const zeroHopWhereCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const [filter, last] = steps.slice(-2);

  if (
    head === undefined ||
    steps.length !== head.next + 2 ||
    last?.kind !== 'count' ||
    !bare(last) ||
    (filter?.kind !== 'where' && filter?.kind !== 'filter' && filter?.kind !== 'not') ||
    !('plan' in filter)
  ) {
    return undefined;
  }

  const test = vertexTestOf(filter.plan, graph);

  if (test === undefined) {
    return undefined;
  }

  const want = filter.kind !== 'not';
  let total = 0;

  for (const v of head.label === undefined
    ? graph.vertices
    : (graph.verticesByLabel.get(head.label) ?? [])) {
    if (test(v) === want) {
      total += 1;
    }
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

  const hops = hopsOf(plan, head.next, steps.length - 3);
  const test = hops === undefined ? undefined : vertexTestOf(filter.plan, graph);

  if (hops === undefined || test === undefined) {
    return undefined;
  }

  const dense = denseWeights(graph, head.label, hops);
  const vtx: Vertex[] = [];
  const kept: number[] = [];
  const pairs = dense === undefined ? walkWeights(graph, head.label, hops) : denseEntries(dense);

  for (const [v, w] of pairs) {
    if (test(v) === true) {
      vtx.push(v);
      kept.push(w);
    }
  }

  return fold(vtx, Float64Array.from(kept), read.keys[0], last.kind as Reducer);
};

const denseEntries = function* (dense: {
  vtx: readonly Vertex[];
  ways: Float64Array;
}): Iterable<readonly [Vertex, number]> {
  for (let slot = 0; slot < dense.vtx.length; slot += 1) {
    if (dense.ways[slot] !== 0) {
      yield [dense.vtx[slot], dense.ways[slot]];
    }
  }
};

export const degreeWhereCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const zeroHop =
    zeroHopWhereCount(plan, graph) ??
    optionalFilteredCount(plan, graph) ??
    degreeWhereReduce(plan, graph) ??
    // Item 3122: a `coalesce` of single vertex hops under a values reducer, as a weighted fold.
    coalesceHopReduce(plan, graph);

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

  const hops = hopsOf(plan, head.next, steps.length - 2);
  const test = hops === undefined ? undefined : vertexTestOf(filter.plan, graph);

  if (hops === undefined || test === undefined) {
    return undefined;
  }

  let total = 0;
  const dense = denseWeights(graph, head.label, hops);

  if (dense !== undefined) {
    const { vtx, ways } = dense;

    for (let slot = 0; slot < vtx.length; slot += 1) {
      if (ways[slot] !== 0 && test(vtx[slot]) === true) {
        total += ways[slot];
      }
    }

    return [total];
  }

  for (const [v, w] of walkWeights(graph, head.label, hops)) {
    if (test(v) === true) {
      total += w;
    }
  }

  return [total];
};
