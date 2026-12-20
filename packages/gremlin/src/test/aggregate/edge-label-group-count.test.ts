/**
 * Item 3485: `V()[.hasLabel(L)].<outE|inE|bothE>([labels]).groupCount().by(T.label)` from bucket sizes
 * (`edgeLabelGroupCount`). ORACLE: an `identity()` after the edge step (the rung refuses it, so the generic pipeline
 * answers), compared ENTRY BY ENTRY IN ORDER, since a groupCount Map's first-seen key order is observable. The fixture
 * has three edge labels, self-loops (which `bothE` emits twice), and starts with no edges. Named labels are given in a
 * non-map order (`F`, `E`). A graph with a two-label edge must decline and still agree.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeLabelGroupCount } from '../../executor/aggregate/edge-label-group-count.js';
import {
  T,
  V,
  bothE,
  groupCount,
  hasLabel,
  identity,
  inE,
  outE,
  toArray,
  traversal,
} from '../../index.js';

const build = (twoLabel: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const edge = (a: number, b: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: {},
    });
  };

  // v20..v23 have no edges at all.
  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 7 + 3) % 20, ['E']);
    edge(i, (i * 3 + 1) % 20, i % 3 === 0 ? ['F'] : ['G']);
  }

  edge(3, 3, ['E']);
  edge(6, 6, ['F']);

  if (twoLabel) {
    edge(9, 12, ['E', 'F']);
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];
const entries = (rows: unknown[]): string =>
  JSON.stringify(rows.map((m) => [...(m as Map<unknown, unknown>).entries()]));

const SHAPES: [string, Mk][] = [
  [
    'outE().groupCount().by(label)',
    (o) => traversal(V(), outE(), ...gap(o), groupCount().by(T.label)),
  ],
  [
    'hasLabel(Q).inE().groupCount().by(label)',
    (o) => traversal(V(), hasLabel('Q'), inE(), ...gap(o), groupCount().by(T.label)),
  ],
  [
    'bothE().groupCount().by(label) (self-loops twice)',
    (o) => traversal(V(), bothE(), ...gap(o), groupCount().by(T.label)),
  ],
  [
    'hasLabel(Q).bothE(F, E).groupCount().by(label) (named, non-map order)',
    (o) => traversal(V(), hasLabel('Q'), bothE('F', 'E'), ...gap(o), groupCount().by(T.label)),
  ],
  [
    'outE(G).groupCount().by(label)',
    (o) => traversal(V(), outE('G'), ...gap(o), groupCount().by(T.label)),
  ],
];

describe('edges grouped by their label, from bucket sizes (item 3485)', () => {
  const g = build(false);

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(edgeLabelGroupCount(mk(false), g)).toBeDefined();
      expect(edgeLabelGroupCount(mk(true), g)).toBeUndefined();

      const want = entries(toArray(mk(true), g));

      expect(want).not.toBe('[[]]');
      expect(entries(toArray(mk(false), g))).toBe(want);
    });
  }

  test('a graph with a two-label edge declines, and the answer is the generic one', () => {
    const multi = build(true);

    for (const [, mk] of SHAPES) {
      expect(edgeLabelGroupCount(mk(false), multi)).toBeUndefined();
      expect(entries(toArray(mk(false), multi))).toBe(entries(toArray(mk(true), multi)));
    }
  });
});
