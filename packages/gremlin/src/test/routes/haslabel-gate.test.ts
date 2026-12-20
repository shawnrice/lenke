/**
 * Item 3215: `hasLabel(…)` after the hops is a walk-count fold GATE (item 3155's, which took `has` / `hasKey` / `hasNot`).
 * ORACLE: an `identity()` between the `hasLabel` and `values` (not a fold shape, so the generic pipeline answers). The
 * fixture has unlabelled, one-, two- and three-label vertices, and an ABSENT label.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  hasLabel,
  identity,
  in_,
  max,
  mean,
  min,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const LABELS: readonly string[][] = [[], ['P'], ['P', 'Q'], ['Q'], ['R'], ['P', 'Q', 'R']];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    g.addVertex({ id: `v${i}`, labels: LABELS[(i * 5) % LABELS.length], properties: { n: i } });
  }

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 11 === 0 ? `v${i}` : `v${(i * 13 + j * 7 + 3) % 60}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;

const shape = (pre: unknown[], gate: unknown, reduce: unknown, o: boolean): Plan =>
  traversal(
    V(),
    ...(pre as never[]),
    gate as never,
    ...((o ? [identity()] : []) as never[]),
    values('n'),
    reduce as never,
  );

const CASES: [string, unknown[], () => unknown, () => unknown][] = [
  ['out().hasLabel(Q).values(n).sum()', [out('E')], () => hasLabel('Q'), () => sum()],
  [
    'hasLabel(Q).out().hasLabel(Q).values(n).max()',
    [hasLabel('Q'), out('E')],
    () => hasLabel('Q'),
    () => max(),
  ],
  [
    // `sum`, not `min`: a min may not move when the label set changes, so it cannot tell `any` from `first` / `all`.
    'out().out().hasLabel(Q, R).values(n).sum()',
    [out('E'), out('E')],
    () => hasLabel('Q', 'R'),
    () => sum(),
  ],
  ['in().hasLabel(Z).values(n).sum() (absent label)', [in_('E')], () => hasLabel('Z'), () => sum()],
  ['out().hasLabel(P).values(n).mean()', [out('E')], () => hasLabel('P'), () => mean()],
  ['out().hasLabel(R, Q).values(n).min()', [out('E')], () => hasLabel('R', 'Q'), () => min()],
];

describe('hasLabel as a walk-count fold gate (item 3215)', () => {
  const g = build();

  for (const [name, pre, gate, reduce] of CASES) {
    test(name, () => {
      expect(toArray(shape(pre, gate(), reduce(), false), g)).toEqual(
        toArray(shape(pre, gate(), reduce(), true), g),
      );
    });
  }
});
