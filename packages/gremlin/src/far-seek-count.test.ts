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
  as_,
  both,
  count,
  dedupe,
  eq,
  has,
  hasLabel,
  id,
  fold,
  hasNot,
  in_,
  limit,
  out,
  path,
  range,
  repeat,
  select,
  simplePath,
  tail,
  toArray,
  traversal,
  valueMap,
  values,
} from './index.js';

/**
 * Rows compared through JSON: a `Vertex` keeps its state in private fields and getters, so `toStrictEqual` sees no own
 * properties and calls ANY two vertices equal — vertex and path rows compared that way were vacuous (found by item
 * 2833's order mutant surviving). A vertex serializes as its id, labels and properties.
 */
const canon = (rows: readonly unknown[]): string => JSON.stringify(rows);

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
    g.addEdge({
      id: `e${j}`,
      from: vs[e.from],
      to: vs[e.to],
      labels: e.type === 'TU' ? ['T', 'U'] : [e.type],
      properties: {},
    });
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

          expect(canon(toArray(t, withIndex))).toBe(canon(want));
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

          expect(canon(toArray(t, withIndex))).toBe(canon(want));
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

  // Item 2835: the `both` twin — its loop skips starts that neighbour no seed. Positional, through JSON.
  test('both-hop far-filtered values and ids keep their rows and order', () => {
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
      const shapes = [
        traversal(V(), both('T'), has('uid', eq(uid)), values('k')),
        traversal(V(), has('k', eq(k)), both('T'), has('uid', eq(uid)), id()),
        traversal(V(), hasLabel('Q'), both('U'), has('uid', eq(uid)), values('uid')),
        traversal(V(), both('T'), has('uid', eq(uid))),
      ];

      for (const t of shapes) {
        const want = toArray(t, without);

        expect(canon(toArray(t, withIndex))).toBe(canon(want));
        compared += 1;

        if (want.length > 0) {
          nonEmpty += 1;
        }
      }
    }

    expect(compared).toBe(240);
    expect(nonEmpty).toBeGreaterThan(80);
  });

  // Item 2836: the two-hop VALUES walk (`pairSlotWalk`) masks each level to slots that can still reach a seed.
  test('two-hop far-filtered values and ids keep their rows and order', () => {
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
      const shapes = [
        traversal(V(), out('T'), out('T'), has('uid', eq(uid)), values('k')),
        traversal(V(), out('T'), in_('T'), has('uid', eq(uid)), has('k', eq(k)), id()),
        traversal(V(), in_('T'), out('U'), has('uid', eq(uid)), values('uid')),
        traversal(
          V(),
          has('k', eq(k)),
          out('T'),
          hasLabel('Q'),
          in_('T'),
          has('uid', eq(uid)),
          values('k'),
        ),
        traversal(V(), in_('T'), in_('T'), has('uid', eq(uid))),
      ];

      for (const t of shapes) {
        const want = toArray(t, without);

        expect(canon(toArray(t, withIndex))).toBe(canon(want));
        compared += 1;

        if (want.length > 0) {
          nonEmpty += 1;
        }
      }
    }

    expect(compared).toBe(300);
    expect(nonEmpty).toBeGreaterThan(80);
  });

  // Item 2838: a 3-4 hop count with an indexed TRAILING filter is answered by the reversed chain, which now seeds
  // its (formerly trailing) filter from the index instead of declining to path enumeration.
  test('three- and four-hop counts with an indexed trailing filter', () => {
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
        traversal(V(), out('T'), out('T'), out('T'), has('uid', eq(uid)), count()),
        traversal(V(), out('T'), in_('T'), out('T'), has('uid', eq(uid)), has('k', eq(k)), count()),
        traversal(V(), in_('T'), in_('T'), out('U'), out('T'), has('uid', eq(uid)), count()),
        traversal(V(), out('T'), out('T'), out('T'), hasLabel('Q'), has('uid', eq(uid)), count()),
        traversal(V(), has('k', eq(k)), out('T'), out('T'), out('T'), has('uid', eq(uid)), count()),
      ];

      for (const t of shapes) {
        const want = toArray(t, without);

        expect(canon(toArray(t, withIndex))).toBe(canon(want));
        compared += 1;

        if ((want[0] as number) > 0) {
          nonZero += 1;
        }
      }
    }

    expect(compared).toBe(300);
    expect(nonZero).toBeGreaterThan(80);
  });

  // Item 2839: the 3+ hop VALUES walk (`stackedWalk`) uses item 2836's per-level live masks. Positional, through JSON.
  test('three- and four-hop far-filtered values and ids keep their rows and order', () => {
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
      const shapes = [
        traversal(V(), out('T'), out('T'), out('T'), has('uid', eq(uid)), values('k')),
        traversal(V(), in_('T'), out('T'), in_('T'), has('uid', eq(uid)), id()),
        traversal(
          V(),
          out('T'),
          in_('U'),
          out('T'),
          has('uid', eq(uid)),
          has('k', eq(k)),
          values('uid'),
        ),
        traversal(
          V(),
          has('k', eq(k)),
          out('T'),
          hasLabel('Q'),
          out('T'),
          out('T'),
          has('uid', eq(uid)),
          id(),
        ),
        traversal(V(), out('T'), out('T'), out('T'), out('T'), has('uid', eq(uid))),
      ];

      for (const t of shapes) {
        const want = toArray(t, without);

        expect(canon(toArray(t, withIndex))).toBe(canon(want));
        compared += 1;

        if (want.length > 0) {
          nonEmpty += 1;
        }
      }
    }

    expect(compared).toBe(300);
    expect(nonEmpty).toBeGreaterThan(60);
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

        expect(canon(toArray(t, withIndex))).toBe(canon(want));
        compared += 1;

        if ((want[0] as number) > 0) {
          nonZero += 1;
        }
      }
    }

    expect(compared).toBe(600);
    expect(nonZero).toBeGreaterThan(170);
  });

  // Item 2833: the GENERAL executor prunes `V()`'s starts to those that can reach an index seed across the leading
  // hops. Compared POSITIONALLY: the pruned stream is `graph.vertices` filtered, so rows, paths and order must all be
  // identical — including under `limit`/`tail`/`range` (which see order) and a path-reading tail.
  test('general traversals behind leading hops and an indexed far filter: identical rows, paths and order', () => {
    let compared = 0;
    let nonEmpty = 0;

    for (let round = 0; round < 60; round += 1) {
      const nv = 2 + rnd(12);
      const spec: Spec = {
        labels: Array.from({ length: nv }, () => (rnd(3) === 0 ? ['P', 'Q'] : ['P'])),
        props: Array.from({ length: nv }, () => ({ uid: rnd(4), k: rnd(3) })),
        edges: Array.from({ length: rnd(3 * nv + 1) }, () => {
          const from = rnd(nv);

          const pick = rnd(12);
          const type = ['U', 'U', 'U', 'TU', 'TU', 'TU'][pick] ?? 'T';

          return { from, to: rnd(5) === 0 ? from : rnd(nv), type };
        }),
      };
      const withIndex = build(spec, true);
      const without = build(spec, false);
      const uid = rnd(4);
      const k = rnd(3);
      const f = has('uid', eq(uid));
      const shapes = [
        traversal(V(), out('T'), f, path()),
        traversal(V(), in_('T'), f, has('k', eq(k)), valueMap('k')),
        traversal(V(), both('T'), f, dedupe(), values('k')),
        traversal(V(), out(), f, limit(2), path()),
        traversal(V(), out('T'), out('T'), f, tail(1), path()),
        traversal(V(), out('T'), in_('U'), hasLabel('Q'), f, range(1, 3), id()),
        traversal(V(), out('T'), out('T'), out('T'), f, simplePath(), path()),
        traversal(V(), out('T'), hasNot('missing'), f, as_('x'), in_('T'), select('x'), id()),
        traversal(V(), out('T'), f, fold()),
      ];

      for (const t of shapes) {
        const want = toArray(t, without);

        expect(canon(toArray(t, withIndex))).toBe(canon(want));
        compared += 1;

        if (want.length > 0 && JSON.stringify(want) !== '[[]]') {
          nonEmpty += 1;
        }
      }
    }

    expect(compared).toBe(540);
    expect(nonEmpty).toBeGreaterThan(150);
  });

  // The pruned stream must keep `V()`'s order, not the reverse walk's. Edges into the hub are added in REVERSE vertex
  // order, so the hub's in-adjacency lists the starts backwards; a stream in walk order reverses the paths.
  test('the pruned starts keep V() order when the reverse walk finds them in another', () => {
    const spec: Spec = {
      // 100 unconnected vertices keep the 10 starts under the prune's quarter-of-the-graph cap.
      labels: Array.from({ length: 111 }, () => ['P']),
      props: Array.from({ length: 111 }, (_, i) => ({ uid: i === 10 ? 1 : 100 + i, k: i })),
      edges: Array.from({ length: 10 }, (_, j) => ({ from: 9 - j, to: 10, type: 'T' })),
    };
    const t = traversal(V(), out('T'), has('uid', eq(1)), path());
    const want = toArray(t, build(spec, false));

    expect(want).toHaveLength(10);
    expect(canon(toArray(t, build(spec, true)))).toBe(canon(want));
  });
});
