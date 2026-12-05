/**
 * Item 3284: `V()[.hasLabel(L)]<vertex hops>.properties([k…]).count()` or `.values([k…]).count()` as a walk-weighted
 * count: Σ over the reached vertices of walks(v) · (how many properties v emits). Both steps emit one result per OWNED
 * property, a stored null included (probed: `{n: 1, k: null, s: [1, 2]}` gives 3 either way), all of them with no key,
 * else those of the named keys v owns. `out().properties().count()` read 560-667 ms and `out().values().count()` 634
 * (200,000 vertices / fanout 8), walking a traverser per property.
 *
 * A key inherited from `Object.prototype` declines (the settled prototype-key class: `values` reads through the
 * prototype). At least one hop; the total is checked safe.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../ast.js';
import { hopsOf, walkWeights } from './element-group-count.js';
import { bare, headOf } from './walk-count-reduce.js';

type DenseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: NonNullable<ReturnType<typeof hopsOf>>,
) => { vtx: readonly Vertex[]; ways: Float64Array } | undefined;

export const propertyCountWalk = (
  plan: Plan,
  graph: Graph,
  denseWeights: DenseWeights,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const read = steps.at(-2);
  const count = steps.at(-1);

  if (
    head === undefined ||
    count?.kind !== 'count' ||
    !bare(count) ||
    (read?.kind !== 'properties' && read?.kind !== 'values') ||
    !bare(read, ['keys']) ||
    read.keys.some((k) => k in Object.prototype)
  ) {
    return undefined;
  }

  const at = steps.length - 2;
  const hops = at === head.next ? undefined : hopsOf(plan, head.next, at);

  if (hops === undefined || hops.length === 0) {
    return undefined;
  }

  const { keys } = read;
  const per = (v: Vertex): number => {
    const props = v.properties;

    if (keys.length === 0) {
      return Object.keys(props).length;
    }

    let n = 0;

    for (const k of keys) {
      if (Object.hasOwn(props, k)) {
        n += 1;
      }
    }

    return n;
  };
  const dense = denseWeights(graph, head.label, hops);
  let total = 0;

  if (dense === undefined) {
    for (const [v, w] of walkWeights(graph, head.label, hops)) {
      total += w * per(v);
    }
  } else {
    const { vtx, ways } = dense;

    for (let slot = 0; slot < vtx.length; slot += 1) {
      if (ways[slot] !== 0) {
        total += ways[slot] * per(vtx[slot]);
      }
    }
  }

  return Number.isSafeInteger(total) ? [total] : undefined;
};
