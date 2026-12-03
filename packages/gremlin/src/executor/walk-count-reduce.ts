import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { compareTotal } from '../predicates.js';
import { chainCsrFor } from './count-shortcut.js';

type HopStep = Extract<Step, { kind: 'out' | 'in' | 'both' }>;
type EdgeHopStep = Extract<Step, { kind: 'outE' | 'inE' | 'bothE' }>;
export type Reducer = 'sum' | 'mean' | 'min' | 'max';

/**
 * `V()[.hasLabel(L)].<hops>.values(k).<sum|mean|min|max>()` from FORWARD WALK COUNTS (item 2951), for the chains
 * no fused walk takes: two hops or more with any `both` hop or a multi-label hop. Item 2954 adds an EDGE hop last
 * (`…out().outE().values(w).sum()`), after any vertex hops. `both().both().values(n).sum()`
 * was 859 ms through the generic pipeline while `both().both().count()` answered from degrees in 0.0.
 *
 * `C_0(v) = 1` for each start; `C_j(w) = Σ C_{j-1}(v)` over the hop's edges `v -> w` (`both` adds the out bucket and
 * the in bucket, so a self-loop counts twice, as `both()` emits it twice). The far vertex `z` then stands for `C(z)`
 * traversers, and the reducer folds `x(z)` with that weight.
 *
 * `hop-chain-values.ts` declines `both` for EMISSION ORDER ("four interleaved orders rather than one"). Under a
 * global reducer the order is only observable through the reducer, and this rung admits only where it is not:
 *
 * - `sum` / `mean`: every value a SAFE INTEGER and `Σ |x|·C ≤ 2^53`, so every partial sum in any order is exact
 *   (item 2948's gate). A fraction, a non-number (the generic `sum` RAISES) or a larger total declines.
 * - `min` / `max`: primitives only, and no `-0`, the one value that ties (`0`) yet is a different answer; the
 *   first-seen tie rule is then unobservable.
 *
 * An absent key and a stored null contribute nothing; nothing numeric answers `null` (`aggregateNumber` /
 * `aggregateComparable`). EXPORTED for its gate test: a route choice is answer-equivalent.
 */
export const walkCountReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const shape = shapeOf(plan);

  if (shape === undefined) {
    return undefined;
  }

  const { label, hops, edgeHop, distinct, key, reducer } = shape;

  // THE MULTI-TYPE GUARD (`hopChainShape`'s): a hop naming other than one label reads several buckets, and an edge
  // carrying two of them would be walked twice where the generic pipeline walks it once.
  if (
    graph.multiTypeEdgeCount !== 0 &&
    (hops.some((h) => h.labels.length !== 1) ||
      (edgeHop !== undefined && edgeHop.labels.length !== 1))
  ) {
    return undefined;
  }

  const first = chainCsrFor(graph, true, hops[0].labels);
  const { vtx } = first;
  const n = vtx.length;
  let c = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    c[v] = label === undefined || vtx[v].labels.has(label) ? 1 : 0;
  }

  for (const hop of hops) {
    const next = new Float64Array(n);
    const directions = hop.kind === 'both' ? [true, false] : [hop.kind === 'out'];

    for (const forward of directions) {
      const { flat, off, len } = chainCsrFor(graph, forward, hop.labels).memo;

      for (let v = 0; v < n; v += 1) {
        const w = c[v];

        if (w !== 0) {
          for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
            next[flat[j]] += w;
          }
        }
      }
    }

    c = next;
  }

  if (distinct) {
    for (let v = 0; v < n; v += 1) {
      c[v] = c[v] === 0 ? 0 : 1;
    }
  }

  return edgeHop === undefined
    ? fold(vtx, c, key, reducer)
    : edgeFold(vtx, c, edgeHop, key, reducer);
};

/**
 * The edge tail (item 2954): every edge leaving (`outE`), entering (`inE`) or touching (`bothE`: both buckets, so a
 * self-loop twice, as `bothE()` emits it) a vertex `v` is reached `C(v)` times, so its `values(k)` folds with that
 * weight. Each wanted bucket is read once per vertex; the multi-type guard has cleared, so no edge is in two of them.
 */
const edgeFold = (
  vtx: readonly {
    adjFrom?: ReadonlyMap<string, ReadonlySet<{ properties: Readonly<Record<string, unknown>> }>>;
    adjTo?: ReadonlyMap<string, ReadonlySet<{ properties: Readonly<Record<string, unknown>> }>>;
  }[],
  c: Float64Array,
  edgeHop: EdgeHopStep,
  key: string,
  reducer: Reducer,
): unknown[] | undefined => {
  const edges: { properties: Readonly<Record<string, unknown>> }[] = [];
  const weights: number[] = [];
  const sides = edgeHop.kind === 'bothE' ? [true, false] : [edgeHop.kind === 'outE'];

  for (let v = 0; v < vtx.length; v += 1) {
    const w = c[v];

    if (w === 0) {
      continue;
    }

    for (const forward of sides) {
      const byType = forward ? vtx[v].adjFrom : vtx[v].adjTo;

      if (byType === undefined) {
        continue;
      }

      const buckets =
        edgeHop.labels.length === 0
          ? [...byType.values()]
          : edgeHop.labels.map((t) => byType.get(t)).filter((b) => b !== undefined);

      for (const bucket of buckets) {
        for (const e of bucket) {
          edges.push(e);
          weights.push(w);
        }
      }
    }
  }

  return fold(edges, Float64Array.from(weights), key, reducer);
};

/** EXPORTED for item 2962's tag-compare tails, which fold far vertices with the same gates. */
export const fold = (
  vtx: readonly { properties: Readonly<Record<string, unknown>> }[],
  c: Float64Array,
  key: string,
  reducer: Reducer,
): unknown[] | undefined => {
  let total = 0;
  let magnitude = 0;
  let count = 0;
  let best: unknown = null;
  let seen = false;

  for (let v = 0; v < vtx.length; v += 1) {
    const w = c[v];
    const bag = vtx[v].properties;

    if (w === 0 || !Object.hasOwn(bag, key)) {
      continue;
    }

    const x = bag[key];

    if (x === null) {
      continue;
    }

    if (reducer === 'sum' || reducer === 'mean') {
      if (typeof x !== 'number' || !Number.isSafeInteger(x)) {
        return undefined;
      }

      magnitude += Math.abs(x) * w;

      if (magnitude > 2 ** 53) {
        return undefined;
      }

      total += x * w;
      count += w;
    } else if (
      x === undefined ||
      typeof x === 'object' ||
      typeof x === 'function' ||
      Object.is(x, -0)
    ) {
      return undefined;
    } else if (!seen) {
      best = x;
      seen = true;
    } else {
      const cmp = compareTotal(x, best);

      if (reducer === 'min' ? cmp < 0 : cmp > 0) {
        best = x;
      }
    }
  }

  if (reducer === 'min' || reducer === 'max') {
    return [best];
  }

  if (count === 0) {
    return [null];
  }

  return [reducer === 'sum' ? total : total / count];
};

/** Is every field but `kind` empty (builders spread optional config in holding `undefined`, item 2942)? */
export const bare = (step: Step, allowed: readonly string[] = []): boolean =>
  Object.entries(step).every(
    ([f, v]) =>
      f === 'kind' ||
      allowed.includes(f) ||
      v === undefined ||
      (Array.isArray(v) && v.length === 0),
  );

/** A bare `V()` and an optional single-label `hasLabel`: the start label and the index after them. */
export const headOf = (
  steps: readonly Step[],
): { label: string | undefined; next: number } | undefined => {
  const [source, maybeLabel] = steps;

  if (source?.kind !== 'V' || !bare(source)) {
    return undefined;
  }

  if (maybeLabel?.kind !== 'hasLabel') {
    return { label: undefined, next: 1 };
  }

  return maybeLabel.labels.length === 1 ? { label: maybeLabel.labels[0], next: 2 } : undefined;
};

/**
 * What follows the vertex hops: a bare `dedup()` (item 2957), an edge hop (item 2954), or nothing, in which case the
 * vertex chain must be one the fused values walk declines. `consumed` is how many steps it took.
 */
const afterHops = (
  tailHop: Step | undefined,
  hops: readonly HopStep[],
): { edgeHop: EdgeHopStep | undefined; distinct: boolean; consumed: number } | undefined => {
  // Item 2957: a bare `dedup()` (no `by`, no labels) right after the vertex hops keeps each reached vertex once, so
  // its weight is 1, not `C(v)`. Any chain of one or more vertex hops: no fused walk takes this shape.
  // (A bare `V().dedup()` is refused later by `hops.length === 0`; a check here survived its mutant: redundant.)
  if (tailHop?.kind === 'dedupe' && bare(tailHop)) {
    return { edgeHop: undefined, distinct: true, consumed: 1 };
  }

  if (tailHop?.kind === 'outE' || tailHop?.kind === 'inE' || tailHop?.kind === 'bothE') {
    // A bare `V().outE()` (no vertex hop) is refused later by the `hops.length === 0` test; a check here was a
    // surviving mutant, i.e. redundant.
    return bare(tailHop, ['labels'])
      ? { edgeHop: tailHop, distinct: false, consumed: 1 }
      : undefined;
  }

  // TWO HOPS OR MORE, any vertex chain (item 3030). Until then only the chains the fused values walk DECLINES were
  // admitted, an ownership rule rather than a correctness one: this rung's exactness gate (safe integers, `Σ|x|·C ≤
  // 2^53`; primitives without `-0` for min / max) declines whatever it cannot answer EXACTLY, and the fused walk below
  // it then answers as before. Where it admits, its answer is the walk's. At 200,000 vertices / fanout 8 the fused walk
  // paid per WALK (12.8M at three hops, 831 ms) for what the counts give in O(V + E) per hop.
  if (hops.length < 2) {
    return undefined;
  }

  return { edgeHop: undefined, distinct: false, consumed: 0 };
};

const shapeOf = (
  plan: Plan,
):
  | {
      label: string | undefined;
      hops: readonly HopStep[];
      edgeHop: EdgeHopStep | undefined;
      /** Item 2957: a bare `dedup()` after the vertex hops — each reached vertex counts ONCE. */
      distinct: boolean;
      key: string;
      reducer: Reducer;
    }
  | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined) {
    return undefined;
  }

  const { label } = head;
  let { next: i } = head;

  const hops: HopStep[] = [];

  for (
    let s = steps[i];
    s?.kind === 'out' || s?.kind === 'in' || s?.kind === 'both';
    s = steps[i]
  ) {
    if (!bare(s, ['labels'])) {
      return undefined;
    }

    hops.push(s);
    i += 1;
  }

  // Item 2954: an EDGE hop last (`outE` / `inE` / `bothE`), whose `values(k)` reads the EDGES, after at least one
  // vertex hop (a bare `V().outE()` is the one-hop edge walks' shape, not this one's).
  const after = afterHops(steps[i], hops);

  if (after === undefined) {
    return undefined;
  }

  const { edgeHop, distinct } = after;

  i += after.consumed;

  const [values, reduce, ...rest] = steps.slice(i);

  if (
    hops.length === 0 ||
    rest.length > 0 ||
    values?.kind !== 'values' ||
    values.keys.length !== 1 ||
    (reduce?.kind !== 'sum' &&
      reduce?.kind !== 'mean' &&
      reduce?.kind !== 'min' &&
      reduce?.kind !== 'max') ||
    reduce.scope === 'local'
  ) {
    return undefined;
  }

  return { label, hops, edgeHop, distinct, key: values.keys[0], reducer: reduce.kind };
};
