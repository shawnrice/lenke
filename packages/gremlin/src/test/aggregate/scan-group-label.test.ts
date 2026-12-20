// Item 3587: `scanGroup` (item 3558) takes a leading `hasLabel(…)`: `V().hasLabel(L).group().by(k).by(values(v).<reducer>())`
// scans the vertices carrying any of the labels, in scan order. ORACLE: the same traversal with an `identity()` after the
// `hasLabel`, which no group rung admits, compared as the Map's ENTRIES IN ORDER (first-seen key order is observable, and
// so is a `fold`'s list order). The fixture has vertices missing the key or the value, a label nobody carries, a label
// every vertex carries, and two labels.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { scanGroupRunsForTest } from '../../executor/index.js';
import {
  count,
  fold,
  group,
  hasLabel,
  identity,
  max,
  mean,
  min,
  sum,
  toArray,
  traversal,
  V,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  const labels = ['P'];

  if (i % 3 === 0) {
    labels.push('Q');
  }

  if (i % 5 === 0) {
    labels.push('R');
  }

  const properties: Record<string, unknown> = {};

  if (i % 7 !== 0) {
    properties.k = i % 4;
  }

  if (i % 6 !== 0) {
    properties.n = (i * 13) % 17;
  }

  g.addVertex({ id: `v${i}`, labels, properties });
}

const json = (t: ReturnType<typeof traversal>): string =>
  JSON.stringify(toArray(t, g), (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));

describe('the label-filtered scan group (item 3587)', () => {
  for (const [rName, reducer] of [
    ['max', max],
    ['min', min],
    ['sum', sum],
    ['mean', mean],
    ['count', count],
    ['fold', fold],
  ] as const) {
    for (const labels of [['Q'], ['Q', 'R'], ['NOPE'], ['P']] as const) {
      test(`hasLabel(${labels.join(',')}).group().by(k).by(values(n).${rName}())`, () => {
        const by = () =>
          group()
            .by('k')
            .by(traversal(values('n'), reducer()));
        const before = scanGroupRunsForTest();

        expect(json(traversal(V(), hasLabel(...labels), by()))).toBe(
          json(traversal(V(), hasLabel(...labels), identity(), by())),
        );
        expect(scanGroupRunsForTest()).toBeGreaterThan(before);
      });
    }
  }
});
