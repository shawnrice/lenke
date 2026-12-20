/**
 * Item 3230: `<pure prefix>.label().dedup().count()` as the key count of `<prefix>.label().groupCount()`. ORACLE: an
 * `identity()` between `label()` and `dedup()` (the split refuses it). The fixture has UNLABELLED vertices (a `null`
 * label), multi-label vertices (the first label counts) and self-loops.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { labelDedupeCountSplit } from '../../executor/order/skip-count.js';
import {
  V,
  both,
  count,
  dedupe,
  hasLabel,
  identity,
  in_,
  label,
  out,
  toArray,
  traversal,
} from '../../index.js';

const LABELS: readonly string[][] = [[], ['P'], ['Q', 'P'], ['R'], ['P', 'Q']];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: LABELS[i % LABELS.length], properties: {} });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 7 === 0 ? `v${i}` : `v${(i * 11 + j * 5 + 1) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().label().dedup().count()',
    (o) => traversal(V(), out('E'), label(), ...id(o), dedupe(), count()),
  ],
  [
    'in().in().label().dedup().count()',
    (o) => traversal(V(), in_('E'), in_('E'), label(), ...id(o), dedupe(), count()),
  ],
  [
    'hasLabel(R).both().label().dedup().count()',
    (o) => traversal(V(), hasLabel('R'), both('E'), label(), ...id(o), dedupe(), count()),
  ],
  [
    'hasLabel(Z).out().label().dedup().count() (empty: 0)',
    (o) => traversal(V(), hasLabel('Z'), out('E'), label(), ...id(o), dedupe(), count()),
  ],
];

describe('label().dedup().count() as the label groupCount size (item 3230)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(labelDedupeCountSplit(plan, run, g)).toBeDefined();
      expect(labelDedupeCountSplit(oracle, run, g)).toBeUndefined();
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('the fixture reaches the null label and several first labels', () => {
    expect(toArray(SHAPES[0][1](false), g)).toEqual([4]);
  });

  test('declines: a dedup with a by or labels', () => {
    for (const plan of [
      traversal(V(), out('E'), label(), dedupe().by(traversal(identity())), count()),
      traversal(V(), out('E'), label(), dedupe('x'), count()),
    ]) {
      expect(labelDedupeCountSplit(plan, run, g)).toBeUndefined();
    }
  });
});
