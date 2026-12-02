/**
 * Item 2829: `filteredHopCount` (`V().out(T).has(k, v).count()` and kin) seeks the FAR end through an index when one
 * serves a far filter, instead of scanning every vertex. The oracle is the same traversal on the same graph built
 * WITHOUT the index (nothing to seek, so the rung scans as before). Covered: `out` / `in_` / `both`, an indexed
 * equality alone, combined with a second (unindexed) filter — which the seek over-approximates, so it must still be
 * applied per candidate — and with a far `hasLabel`; self-loops, parallel edges and a second edge type.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  both,
  count,
  dedupe,
  eq,
  has,
  hasLabel,
  id,
  in_,
  out,
  repeat,
  toArray,
  traversal,
  values,
} from './index.js';

let seed = 0x2829;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

type Spec = {
  labels: string[][];
  props: { uid: number; k: number }[];
  edges: { from: number; to: number; type: string }[];
};

const build = (spec: Spec, indexed: boolean): Graph => {
  const g = new Graph();

  if (indexed) {
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['uid'] });
  }

  const vs = spec.labels.map((labels, i) =>
    g.addVertex({ id: `v${i}`, labels, properties: spec.props[i] }),
  );

  spec.edges.forEach((e, j) => {
    g.addEdge({ id: `e${j}`, from: vs[e.from], to: vs[e.to], labels: [e.type], properties: {} });
  });

  return g;
};

describe('the far-filtered hop count seeks an indexed far filter (item 2829)', () => {
  test('indexed against unindexed: directions, compound filters, far labels', () => {
    let compared = 0;
    let nonZero = 0;

    for (let round = 0; round < 60; round += 1) {
      const nv = 2 + rnd(12);
      const spec: Spec = {
        labels: Array.from({ length: nv }, () => (rnd(3) === 0 ? ['P', 'Q'] : ['P'])),
        props: Array.from({ length: nv }, () => ({ uid: rnd(4), k: rnd(3) })),
        edges: Array.from({ length: rnd(3 * nv + 1) }, () => {
          const from = rnd(nv);

          return { from, to: rnd(5) === 0 ? from : rnd(nv), type: rnd(4) === 0 ? 'U' : 'T' };
        }),
      };
      const withIndex = build(spec, true);
      const without = build(spec, false);
      const uid = rnd(4);
      const k = rnd(3);

      for (const hop of [out('T'), in_('T'), both('T')]) {
        const shapes = [
          traversal(V(), hop, has('uid', eq(uid)), count()),
          traversal(V(), hop, has('uid', eq(uid)), has('k', eq(k)), count()),
          traversal(V(), hop, hasLabel('Q'), has('uid', eq(uid)), count()),
        ];

        for (const t of shapes) {
          const want = toArray(t, without);

          expect(toArray(t, withIndex)).toStrictEqual(want);
          compared += 1;

          if ((want[0] as number) > 0) {
            nonZero += 1;
          }
        }
      }
    }

    expect(compared).toBe(540);
    expect(nonZero).toBeGreaterThan(150);
  });

  // Item 2830: the ROW-returning twin (`farMaskDrain`), compared POSITIONALLY — the seeded drain promises the same rows
  // in the same order as the full mask-and-drain, so `toStrictEqual` on the arrays, not a multiset.
  test('far-filtered values and ids, with and without a start filter, in identical order', () => {
    let compared = 0;
    let nonEmpty = 0;

    for (let round = 0; round < 60; round += 1) {
      const nv = 2 + rnd(12);
      const spec: Spec = {
        labels: Array.from({ length: nv }, () => (rnd(3) === 0 ? ['P', 'Q'] : ['P'])),
        props: Array.from({ length: nv }, () => ({ uid: rnd(4), k: rnd(3) })),
        edges: Array.from({ length: rnd(3 * nv + 1) }, () => {
          const from = rnd(nv);

          return { from, to: rnd(5) === 0 ? from : rnd(nv), type: rnd(4) === 0 ? 'U' : 'T' };
        }),
      };
      const withIndex = build(spec, true);
      const without = build(spec, false);
      const uid = rnd(4);
      const k = rnd(3);

      for (const hop of [out('T'), in_('T')]) {
        const shapes = [
          traversal(V(), hop, has('uid', eq(uid)), values('k')),
          traversal(V(), has('k', eq(k)), hop, has('uid', eq(uid)), values('k')),
          traversal(V(), hasLabel('Q'), hop, has('uid', eq(uid)), id()),
        ];

        for (const t of shapes) {
          const want = toArray(t, without);

          expect(toArray(t, withIndex)).toStrictEqual(want);
          compared += 1;

          if (want.length > 0) {
            nonEmpty += 1;
          }
        }
      }
    }

    expect(compared).toBe(360);
    expect(nonEmpty).toBeGreaterThan(100);
  });

  // Item 2831: the TWO-hop counts seed their filtered run (the trailing one, or the one between the hops) from the
  // index. A second unindexed filter and a start filter ride along; `repeat(...).times(2)` lowers to the same rung.
  test('two-hop counts with an indexed trailing or interior filter', () => {
    let compared = 0;
    let nonZero = 0;

    for (let round = 0; round < 60; round += 1) {
      const nv = 2 + rnd(12);
      const spec: Spec = {
        labels: Array.from({ length: nv }, () => (rnd(3) === 0 ? ['P', 'Q'] : ['P'])),
        props: Array.from({ length: nv }, () => ({ uid: rnd(4), k: rnd(3) })),
        edges: Array.from({ length: rnd(3 * nv + 1) }, () => {
          const from = rnd(nv);

          return { from, to: rnd(5) === 0 ? from : rnd(nv), type: rnd(4) === 0 ? 'U' : 'T' };
        }),
      };
      const withIndex = build(spec, true);
      const without = build(spec, false);
      const uid = rnd(4);
      const k = rnd(3);
      const shapes = [
        traversal(V(), out('T'), out('T'), has('uid', eq(uid)), count()),
        traversal(V(), out('T'), in_('T'), has('uid', eq(uid)), has('k', eq(k)), count()),
        traversal(V(), has('k', eq(k)), out('T'), out('T'), has('uid', eq(uid)), count()),
        traversal(V(), out('T'), has('uid', eq(uid)), in_('T'), count()),
        traversal(V(), in_('T'), has('uid', eq(uid)), has('k', eq(k)), out('T'), count()),
        traversal(V(), hasLabel('Q'), out('T'), has('uid', eq(uid)), out('T'), count()),
        traversal(V(), repeat(out('T')).times(2), has('uid', eq(uid)), count()),
        // Item 2832: the DISTINCT far count (`filteredDistinctHopCount`) seeks too.
        traversal(V(), out('T'), has('uid', eq(uid)), dedupe(), count()),
        traversal(V(), in_('T'), has('uid', eq(uid)), has('k', eq(k)), dedupe(), count()),
        traversal(
          V(),
          has('k', eq(k)),
          out('T'),
          hasLabel('Q'),
          has('uid', eq(uid)),
          dedupe(),
          count(),
        ),
      ];

      for (const t of shapes) {
        const want = toArray(t, without);

        expect(toArray(t, withIndex)).toStrictEqual(want);
        compared += 1;

        if ((want[0] as number) > 0) {
          nonZero += 1;
        }
      }
    }

    expect(compared).toBe(600);
    expect(nonZero).toBeGreaterThan(170);
  });
});
