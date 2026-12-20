/**
 * Item 3333: `V()[.hasLabel(L)].outE|inE|bothE(T).has(…)….[move][.dedup()].count()` with NO vertex hop runs over the
 * start vertices' own adjacency (`startEdgeCount`): the passing edges, or the DISTINCT vertices the move step reaches.
 * ORACLE: an `identity()` right after the edge step (`edgeTestOf` refuses it, so the rung declines and the pipeline
 * answers). 30 random graphs with self-loops, parallel edges, edges carrying TWO labels, two vertex labels, and a
 * missing edge property. The rung's own value is compared too, and its declines.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeFilterWalkCount } from '../../executor/traverse/edge-filter-walk-count.js';
import {
  V,
  bothE,
  count,
  dedupe,
  gt,
  has,
  hasLabel,
  hasNot,
  identity,
  inE,
  inV,
  otherV,
  outE,
  outV,
  toArray,
  traversal,
} from '../../index.js';

const randomGraph = (seed: number): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  for (let e = 0; e < 80; e += 1) {
    const from = rnd(30);
    const kind = rnd(5);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${rnd(7) === 0 ? from : rnd(30)}`)!,
      labels: kind === 0 ? ['E', 'F'] : [kind === 1 ? 'F' : 'E'],
      properties: rnd(6) === 0 ? {} : { w: rnd(5) },
    });
  }

  return g;
};

type Hop = () => ReturnType<typeof outE>;

const EDGES: [string, Hop, () => ReturnType<typeof inV>][] = [
  ['outE(E).inV', () => outE('E'), () => inV()],
  ['inE(E).outV', () => inE('E'), () => outV()],
  ['bothE(E).otherV', () => bothE('E'), () => otherV()],
  ['outE(E).outV', () => outE('E'), () => outV()],
  ['outE(E, F).inV', () => outE('E', 'F'), () => inV()],
  ['outE().inV', () => outE(), () => inV()],
  ['inE(F).otherV', () => inE('F'), () => otherV()],
];

const TESTS: [string, () => ReturnType<typeof has>[]][] = [
  ['has(w, gt(2))', () => [has('w', gt(2))]],
  ['has(w)', () => [has('w')]],
  ['hasNot(w)', () => [hasNot('w')]],
];

describe('a zero-hop edge-filtered count runs over the starts’ own adjacency (item 3333)', () => {
  const graphs = Array.from({ length: 30 }, (_, i) => randomGraph(i + 1));

  for (const [en, edge, move] of EDGES) {
    for (const [tn, tests] of TESTS) {
      for (const dedup of [false, true]) {
        for (const labelled of [true, false]) {
          // An unlabelled PLAIN count keeps its own edge-scan rung (the rung declines it).
          if (!labelled && !dedup) {
            continue;
          }

          const name = `${labelled ? 'hasLabel(Q).' : ''}${en}.${tn}${dedup ? '.dedup()' : ''}.count()`;

          test(name, () => {
            const head = labelled ? [V(), hasLabel('Q')] : [V()];
            const tail = dedup ? [dedupe(), count()] : [count()];
            const fast = traversal(...head, edge(), ...tests(), move(), ...tail);
            const slow = traversal(...head, edge(), identity(), ...tests(), move(), ...tail);

            for (const [i, g] of graphs.entries()) {
              const want = toArray(slow, g);

              expect(
                edgeFilterWalkCount(slow, g, () => undefined),
                `seed ${i}`,
              ).toBeUndefined();
              expect(
                edgeFilterWalkCount(fast, g, () => undefined),
                `seed ${i} route`,
              ).toEqual(want);
              expect(toArray(fast, g), `seed ${i}`).toEqual(want);
            }
          });
        }
      }
    }
  }

  test('not vacuous: dedup changes the count somewhere, and two-label edges and self-loops exist', () => {
    const shrinks = graphs.some((g) => {
      const [plain] = toArray(
        traversal(V(), hasLabel('Q'), outE('E'), has('w'), inV(), count()),
        g,
      );
      const [distinct] = toArray(
        traversal(V(), hasLabel('Q'), outE('E'), has('w'), inV(), dedupe(), count()),
        g,
      );

      return (distinct as number) < (plain as number);
    });

    expect(shrinks).toBe(true);
    expect(graphs.some((g) => [...g.edges].some((e) => e.labels.size === 2))).toBe(true);
    expect(graphs.some((g) => [...g.edges].some((e) => e.from === e.to))).toBe(true);
  });

  test('declines: an unlabelled plain count, a dedup of edges, a dedup with by', () => {
    const [g] = graphs;

    for (const plan of [
      traversal(V(), outE('E'), has('w', gt(1)), inV(), count()),
      traversal(V(), hasLabel('Q'), outE('E'), has('w', gt(1)), dedupe(), count()),
      traversal(V(), hasLabel('Q'), outE('E'), has('w', gt(1)), inV(), dedupe().by('w'), count()),
    ]) {
      expect(edgeFilterWalkCount(plan, g, () => undefined)).toBeUndefined();
    }
  });
});
