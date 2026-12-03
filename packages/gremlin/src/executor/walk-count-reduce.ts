import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { compareTotal } from '../predicates.js';
import { chainCsrFor } from './count-shortcut.js';

type HopStep = Extract<Step, { kind: 'out' | 'in' | 'both' }>;
type Reducer = 'sum' | 'mean' | 'min' | 'max';

/**
 * `V()[.hasLabel(L)].<hops>.values(k).<sum|mean|min|max>()` from FORWARD WALK COUNTS (item 2951), for the chains
 * no fused walk takes: two hops or more with any `both` hop or a multi-label hop. `both().both().values(n).sum()`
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

  const { label, hops, key, reducer } = shape;

  // THE MULTI-TYPE GUARD (`hopChainShape`'s): a hop naming other than one label reads several buckets, and an edge
  // carrying two of them would be walked twice where the generic pipeline walks it once.
  if (graph.multiTypeEdgeCount !== 0 && hops.some((h) => h.labels.length !== 1)) {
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

  return fold(vtx, c, key, reducer);
};

const fold = (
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
const bare = (step: Step, allowed: readonly string[] = []): boolean =>
  Object.entries(step).every(
    ([f, v]) =>
      f === 'kind' ||
      allowed.includes(f) ||
      v === undefined ||
      (Array.isArray(v) && v.length === 0),
  );

const shapeOf = (
  plan: Plan,
):
  | { label: string | undefined; hops: readonly HopStep[]; key: string; reducer: Reducer }
  | undefined => {
  const { steps } = plan;
  const [source] = steps;

  if (source?.kind !== 'V' || !bare(source)) {
    return undefined;
  }

  let i = 1;
  let label: string | undefined;
  const maybeLabel = steps[i];

  if (maybeLabel?.kind === 'hasLabel') {
    if (maybeLabel.labels.length !== 1) {
      return undefined;
    }

    [label] = maybeLabel.labels;
    i += 1;
  }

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

  // ONLY THE CHAINS THE FUSED VALUES WALK DECLINES (`hop-chain-values.ts`: any `both`, or a hop naming other than
  // one edge label), and two hops or more. So this rung, tried before that walk, takes nothing it answers.
  if (hops.length < 2 || !hops.some((h) => h.kind === 'both' || h.labels.length !== 1)) {
    return undefined;
  }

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

  return { label, hops, key: values.keys[0], reducer: reduce.kind };
};
