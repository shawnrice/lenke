/**
 * Item 3282: `<pure vertex prefix>.outE|inE|bothE(T).<edge filters>.bothV().dedup().count()` as a set of endpoints.
 * ORACLE: an `identity()` before the `dedup` (the split declines). The split's OWN value is compared, and the full run,
 * on three internal paths: the O(V) CSR count (bare `V()`, no filter), the edge scan with every vertex reached (a
 * filter), and the scan with a REACHED set (a hop or label prefix). The fixture has self-loops, parallel edges,
 * isolated vertices and edge properties; a second graph adds a two-label edge, which sends an unlabeled hop to the scan.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeEndpointsDedupCount } from '../../executor/aggregate/edge-endpoints-dedup.js';
import { run } from '../../executor/index.js';
import {
  V,
  bothE,
  bothV,
  count,
  dedupe,
  gt,
  has,
  hasLabel,
  identity,
  inE,
  out,
  outE,
  path,
  toArray,
  traversal,
} from '../../index.js';

const build = (multi: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const edge = (a: number, b: number, labels: string[], w: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: { w },
    });
  };

  // v20..v29 stay isolated.
  for (let i = 0; i < 20; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      edge(i, (i * 7 + j * 3 + 1) % 20, [j === 1 ? 'F' : 'E'], i % 5);
    }
  }

  edge(4, 4, ['E'], 9);
  edge(6, 7, ['E'], 1);
  edge(6, 7, ['E'], 1);

  if (multi) {
    edge(8, 21, ['E', 'F'], 3);
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const tail = (o: boolean): never[] =>
  (o ? [bothV(), identity(), dedupe(), count()] : [bothV(), dedupe(), count()]) as never[];

const SHAPES: [string, Mk][] = [
  ['V().outE(E) (CSR count)', (o) => t(V(), outE('E'), ...tail(o))],
  ['V().inE(F) (CSR count)', (o) => t(V(), inE('F'), ...tail(o))],
  [
    'V().outE(E).has(w, gt(2)) (scan, all reached)',
    (o) => t(V(), outE('E'), has('w', gt(2)), ...tail(o)),
  ],
  [
    'V().hasLabel(Q).bothE(E) (scan, reached set)',
    (o) => t(V(), hasLabel('Q'), bothE('E'), ...tail(o)),
  ],
  ['out().outE(E) (scan, reached by a hop)', (o) => t(V(), out('E'), outE('E'), ...tail(o))],
  ['V().outE() (unlabeled)', (o) => t(V(), outE(), ...tail(o))],
];

describe('the distinct endpoints of an edge frontier (item 3282)', () => {
  for (const multi of [false, true]) {
    const g = build(multi);

    for (const [name, mk] of SHAPES) {
      test(`${name}${multi ? ' [multi-label graph]' : ''}`, () => {
        const want = toArray(mk(true), g);

        expect(edgeEndpointsDedupCount(mk(false), run, g)).toEqual(want);
        expect(edgeEndpointsDedupCount(mk(true), run, g)).toBeUndefined();
        expect(toArray(mk(false), g)).toEqual(want);
      });
    }
  }

  test('not vacuous: isolated vertices are excluded, and the filter narrows the set', () => {
    const g = build(false);
    const [all] = toArray(t(V(), outE('E'), ...tail(false)), g) as number[];
    const [filtered] = toArray(t(V(), outE('E'), has('w', gt(2)), ...tail(false)), g) as number[];

    expect(all).toBeLessThan(30);
    expect(filtered).toBeLessThan(all);
  });

  test('declines: no edge step, a path reader', () => {
    const g = build(false);

    for (const plan of [
      t(V(), out('E'), dedupe(), count()),
      t(V(), outE('E'), bothV(), dedupe(), path(), count()),
    ]) {
      expect(edgeEndpointsDedupCount(plan, run, g)).toBeUndefined();
    }
  });
});
