import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { startGatesOf } from '../aggregate/element-group-count.js';
import type { Reducer } from '../aggregate/walk-count-reduce.js';
import { fold, vertexGateOf } from '../aggregate/walk-count-reduce.js';
import { allPass } from '../all-pass.js';
import { chainCsrFor } from '../routes/count-shortcut.js';
import { denseWeights } from '../routes/dense-weights.js';
import { edgeFilterWalkCount } from './edge-filter-walk-count.js';
import { compileEdgeTests } from './edge-filtered-hop-values.js';

type Direction = 'out' | 'in' | 'both';

/** One segment of the chain: a hop over `labels` in `direction`, keeping only the edges `test` passes. */
type Segment = {
  readonly direction: Direction;
  readonly labels: readonly string[];
  readonly test: ((edge: Edge) => boolean) | undefined;
  /** Item 2969: `optional(<hop>)` — a vertex the hop leaves empty-handed passes through as itself. */
  readonly optional?: boolean;
  /**
   * Item 3344: `optional(<hop>.<vertex gates>)` — the hop keeps only a far vertex every gate passes, so a vertex whose
   * every neighbour fails passes through as itself.
   */
  readonly farGates?: readonly ((v: Vertex) => boolean)[];
};

/** Is every field but `kind` empty (builders spread optional config in holding `undefined`, item 2942)? */
const bare = (step: Step, allowed: readonly string[] = []): boolean =>
  Object.entries(step).every(
    ([f, v]) =>
      f === 'kind' ||
      allowed.includes(f) ||
      v === undefined ||
      (Array.isArray(v) && v.length === 0),
  );

/** The edge step's vertex move: `outE` -> `inV`, `inE` -> `outV`, `bothE` -> `otherV` (the far end of the edge). */
const MOVE_FOR: Readonly<Record<string, string>> = { outE: 'inV', inE: 'outV', bothE: 'otherV' };

/** The edge step's direction. */
const DIRECTION_OF: Readonly<Record<'outE' | 'inE' | 'bothE', Direction>> = {
  outE: 'out',
  inE: 'in',
  bothE: 'both',
};

/**
 * An `optional` body: one hop, then (item 3344) vertex gates on the far vertex, else `undefined`. A gate is item 3155's
 * `vertexGateOf` (`has` / `hasKey` / `hasNot` / `hasLabel`): the test the step applies to each traverser, which never
 * raises. `optional(out().hasLabel(Q)).values(n).sum()` fell to the generic pipeline (270 ms at 200,000 vertices).
 */
const optionalBody = (
  steps: readonly Step[],
): { hop: Step; gates: ((v: Vertex) => boolean)[] } | undefined => {
  const [hop, ...rest] = steps;
  const gates = rest.map((g) => vertexGateOf(g));

  return hop === undefined || gates.some((g) => g === undefined)
    ? undefined
    : { hop, gates: gates as ((v: Vertex) => boolean)[] };
};

/**
 * The chain's segments, or `undefined`. A vertex hop is one step; an edge segment is `<edge hop>.has(...)*.<move>`.
 * At least one segment must carry a `has` (a filter-free chain is the count rungs' shape) and there must be two
 * segments or more (one is item 1956's `edgeFilteredHopValues`).
 */
const segmentsOf = (
  steps: readonly Step[],
  from: number,
  end = steps.length - 1,
): Segment[] | undefined => {
  const segments: Segment[] = [];
  let i = from;

  while (i < end) {
    const s = steps[i];

    const body = s.kind === 'optional' ? optionalBody(s.plan.steps) : undefined;
    const inner = body?.hop;

    if ((s.kind === 'out' || s.kind === 'in' || s.kind === 'both') && bare(s, ['labels'])) {
      segments.push({ direction: s.kind, labels: s.labels, test: undefined });
      i += 1;
    } else if (
      (inner?.kind === 'out' || inner?.kind === 'in' || inner?.kind === 'both') &&
      bare(inner, ['labels'])
    ) {
      segments.push({
        direction: inner.kind,
        labels: inner.labels,
        test: undefined,
        optional: true,
        ...(body === undefined || body.gates.length === 0 ? {} : { farGates: body.gates }),
      });
      i += 1;
    } else if (
      (s.kind === 'outE' || s.kind === 'inE' || s.kind === 'bothE') &&
      bare(s, ['labels'])
    ) {
      let at = i + 1;

      while (steps[at]?.kind === 'has') {
        at += 1;
      }

      const move = steps[at];

      if (move?.kind !== MOVE_FOR[s.kind] || !bare(move)) {
        return undefined;
      }

      const direction = DIRECTION_OF[s.kind];
      const hasSteps = steps.slice(i + 1, at);

      segments.push({
        direction,
        labels: s.labels,
        test: hasSteps.length === 0 ? undefined : compileEdgeTests(hasSteps),
      });
      i = at + 1;
    } else {
      return undefined;
    }
  }

  // A FILTER needs two segments (one is item 1956's); an `optional` needs none other, since no rung takes it.
  const optional = segments.some((g) => g.optional === true);
  const filtered = segments.length >= 2 && segments.some((g) => g.test !== undefined);

  return optional || filtered ? segments : undefined;
};

let preferredWalkRuns = 0;

/** How many counts item 3643 handed to `edgeFilterWalkCount`: a test's evidence of the route. */
export const preferredWalkRunsForTest = (): number => preferredWalkRuns;

/**
 * Item 3643: two or more segments, every one but the last a plain vertex hop (no edge test, no `optional`, no far
 * gates), and the last a FILTERED directed edge segment: `<hops>.outE|inE(T).has(…).inV|outV()`.
 */
const lastOnlyFiltered = (segments: readonly Segment[]): boolean => {
  const last = segments.at(-1);

  return (
    segments.length >= 2 &&
    last?.test !== undefined &&
    last.optional !== true &&
    last.farGates === undefined &&
    last.direction !== 'both' &&
    segments
      .slice(0, -1)
      .every((g) => g.test === undefined && g.optional !== true && g.farGates === undefined)
  );
};

/**
 * `V()[.hasLabel(L)].<segments>.count()` where some segment FILTERS ITS EDGES (`outE(T).has(k, p).inV()`), from
 * forward walk counts (item 2963): `C_0(s) = 1` for a start, and each edge a segment keeps adds its source's count
 * to its far end. Two filtered hops measured 168 ms through the generic pipeline, which built a traverser per edge
 * per walk; item 1956 had fused only the ONE-hop form.
 *
 * The edge tests are `compileEdgeTests`, shared with that rung, so a `has` on an edge means here exactly what
 * `dispatch.ts`'s `has` arm means. `bothE().otherV()` reads the out bucket then the in bucket, so a self-loop is
 * reached twice, as `bothE()` emits it. THE MULTI-TYPE GUARD (item 2951): a segment naming other than one label
 * reads several buckets, which would visit an edge carrying two of them twice; it declines on a graph with any
 * multi-type edge. EXPORTED for its gate test: a route choice is answer-equivalent.
 */
export const edgeFilteredChainCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const last = steps.at(-1);

  if (last?.kind !== 'count' || last.scope === 'local') {
    return undefined;
  }

  // Item 3643: plain vertex hops then ONE filtered edge segment LAST is item 3265's per-edge tally shape
  // (`edgeFilterWalkCount`), which answers it ~1.7x faster: census BDx5 `out().outE().has(w, 3).inV().count()` read
  // 122 ms here against 72 there. It is asked first; when it declines, the forward counts answer as before.
  let preferred: unknown[] | undefined;
  const walked = forwardCounts(steps, steps.length - 1, graph, (segments) => {
    if (!lastOnlyFiltered(segments)) {
      return true;
    }

    preferred = edgeFilterWalkCount(plan, graph, denseWeights);

    return preferred === undefined;
  });

  if (preferred !== undefined) {
    preferredWalkRuns += 1;

    return preferred;
  }

  if (walked === undefined) {
    return undefined;
  }

  let total = 0;

  for (const w of walked.c) {
    total += w;
  }

  return [total];
};

/**
 * Item 3133: the same forward counts under `values(k).<sum|mean|min|max>()` instead of `count()`, folded through
 * `walkCountReduce`'s exact `fold` (safe integers and `Σ|x|·C ≤ 2^53` for sum / mean; it declines what it cannot
 * answer exactly). Admitted only when a segment is an `optional`, the shape no other reducer rung takes: the
 * filtered-chain value shapes are left to the rungs that own them. `V().optional(out(E)).values(n).sum()` read
 * 114 ms at 200,000 vertices / fanout 8.
 */
export const optionalChainReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const last = steps.at(-1);
  const read = steps.at(-2);

  if (
    last === undefined ||
    !REDUCERS.has(last.kind) ||
    !bare(last) ||
    read?.kind !== 'values' ||
    read.keys.length !== 1 ||
    !bare(read, ['keys'])
  ) {
    return undefined;
  }

  const walked = forwardCounts(steps, steps.length - 2, graph);

  if (walked === undefined || !walked.segments.some((g) => g.optional === true)) {
    return undefined;
  }

  return fold(walked.vtx, walked.c, read.keys[0], last.kind as Reducer);
};

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max']);

/** The forward walk counts of `V()[.hasLabel(L)].<segments>` over `steps[..end)`, or `undefined` off-shape. */
const forwardCounts = (
  steps: readonly Step[],
  end: number,
  graph: Graph,
  /** Item 3643: a last say on the parsed segments; `false` declines before any table is built. */
  admit?: (segments: readonly Segment[]) => boolean,
): { vtx: readonly Vertex[]; c: Float64Array; segments: readonly Segment[] } | undefined => {
  const [source, maybeLabel] = steps;

  if (source?.kind !== 'V' || !bare(source)) {
    return undefined;
  }

  const label =
    maybeLabel?.kind === 'hasLabel' && maybeLabel.labels.length === 1
      ? maybeLabel.labels[0]
      : undefined;

  if (maybeLabel?.kind === 'hasLabel' && label === undefined) {
    return undefined;
  }

  // Item 3383: vertex GATES on the starts (item 3377's `startGatesOf`, declining an index-seekable one), applied to the
  // initial counts. `hasLabel(Q).has(k, lt(50)).out(E).optional(out(E)).count()` read 394 ms at 200,000 vertices /
  // fanout 8, against the ungated 12.
  const start = startGatesOf({ steps }, label === undefined ? 1 : 2, graph);

  if (start === undefined) {
    return undefined;
  }

  const { from, startTest } = start;
  const segments = segmentsOf(steps, from, end);

  if (
    segments === undefined ||
    (graph.multiTypeEdgeCount !== 0 && segments.some((g) => g.labels.length !== 1)) ||
    (admit !== undefined && !admit(segments))
  ) {
    return undefined;
  }

  // The slot numbering every chain table shares (`chainCsrFor`'s, cached per topology).
  const { vtx, slotOf } = chainCsrFor(graph, true, segments[0].labels);
  let c: Float64Array = new Float64Array(vtx.length);

  for (let v = 0; v < vtx.length; v += 1) {
    c[v] =
      (label === undefined || vtx[v].labelSet.has(label)) &&
      (startTest === undefined || startTest(vtx[v]))
        ? 1
        : 0;
  }

  for (const segment of segments) {
    c =
      segment.test === undefined
        ? stepUnfiltered(graph, vtx, c, segment)
        : stepSegment(vtx, slotOf, c, segment);
  }

  return { vtx, c, segments };
};

/**
 * An UNFILTERED segment's forward step over `chainCsrFor`'s cached slot tables (item 2969): the per-vertex bucket
 * maps cost ~18x the table walk on `optional(out())` at 50,000 vertices. `len[v]` is the kept-edge count the
 * `optional` pass-through needs. Same slot numbering as `stepSegment`'s `slotOf` (every chain table shares it).
 */
const stepUnfiltered = (
  graph: Graph,
  vtx: readonly Vertex[],
  c: Float64Array,
  { direction, labels, optional, farGates }: Segment,
): Float64Array => {
  const n = vtx.length;
  const next = new Float64Array(n);
  // Item 3344: the far-vertex verdict of every gate, once per vertex (a mask read in the edge loop).
  const mask = farGates === undefined ? undefined : new Uint8Array(n);

  if (mask !== undefined && farGates !== undefined) {
    for (let u = 0; u < n; u += 1) {
      mask[u] = allPass(farGates, vtx[u]) ? 1 : 0;
    }
  }

  const tables =
    direction === 'both'
      ? [chainCsrFor(graph, true, labels).memo, chainCsrFor(graph, false, labels).memo]
      : [chainCsrFor(graph, direction === 'out', labels).memo];

  for (let v = 0; v < n; v += 1) {
    const w = c[v];

    if (w === 0) {
      continue;
    }

    let kept = 0;

    for (const { flat, off, len } of tables) {
      for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
        if (mask === undefined || mask[flat[j]] === 1) {
          next[flat[j]] += w;
          kept += 1;
        }
      }
    }

    if (optional === true && kept === 0) {
      next[v] += w;
    }
  }

  return next;
};

/** One segment's forward step: every kept edge adds its source's count to its far end. */
const stepSegment = (
  vtx: readonly Vertex[],
  slotOf: ReadonlyMap<Vertex, number>,
  c: Float64Array,
  { direction, labels, test, optional }: Segment,
): Float64Array => {
  const next = new Float64Array(vtx.length);
  const sides = direction === 'both' ? [true, false] : [direction === 'out'];

  for (let v = 0; v < vtx.length; v += 1) {
    const w = c[v];

    if (w === 0) {
      continue;
    }

    let kept = 0;

    for (const forward of sides) {
      const byType = forward ? vtx[v].adjFrom : vtx[v].adjTo;

      if (byType === undefined) {
        continue;
      }

      if (labels.length === 0) {
        for (const bucket of byType.values()) {
          kept += addKept(bucket, forward, test, slotOf, next, w);
        }

        continue;
      }

      // Item 3573: the named buckets read in place, in `labels` order (what `bucketsOf` returned), rather than gathered
      // into a fresh array per reached vertex: census BDx5 `V().out(E).outE(E).has(w, 3).inV().count()` made 200k.
      for (const t of labels) {
        const bucket = byType.get(t);

        if (bucket !== undefined) {
          kept += addKept(bucket, forward, test, slotOf, next, w);
        }
      }
    }

    // `optional(<hop>)`: a vertex the hop leaves empty-handed passes through as itself (item 2969).
    if (optional === true && kept === 0) {
      next[v] += w;
    }
  }

  return next;
};

/** Add `w` to the far end of every edge in `bucket` that `test` keeps. */
const addKept = (
  bucket: ReadonlySet<Edge>,
  forward: boolean,
  test: ((edge: Edge) => boolean) | undefined,
  slotOf: ReadonlyMap<Vertex, number>,
  next: Float64Array,
  w: number,
): number => {
  let kept = 0;

  for (const edge of bucket) {
    if (test === undefined || test(edge)) {
      next[slotOf.get(forward ? edge.to : edge.from) ?? 0] += w;
      kept += 1;
    }
  }

  return kept;
};
