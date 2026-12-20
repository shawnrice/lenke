import { describe, expect, test } from 'bun:test';

/**
 * Item 3594: `E()[.has*…].inV()|outV().count()` drops the move (`normalizeEdgeMoveBeforeCount`). ORACLE: the same
 * traversal with an `identity()` before the move, which the pass refuses (the frontier is `E()` then `has*` only), so
 * the move runs per edge. The fixture has two edge types, a self-loop, edges missing the key, a stored null and an
 * isolated vertex.
 */
import { Graph } from '@lenke/core';

import { normalizePlanForRun } from '../../executor/index.js';
import {
  E,
  as_,
  bothV,
  count,
  has,
  hasLabel,
  hasNot,
  identity,
  inV,
  otherV,
  outV,
  Scope,
  toArray,
  traversal,
  V,
  within,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 12; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
}

for (let e = 0; e < 40; e += 1) {
  const from = e % 11;
  const to = e === 7 ? from : (e * 5 + 2) % 11;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${to}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: e % 6 === 0 ? {} : { w: e % 9 === 3 ? null : e % 3 },
  });
}

type Step = Parameters<typeof traversal>[number];

const CASES: [string, Step[], Step][] = [
  ['E().inV().count()', [], inV()],
  ['E().outV().count()', [], outV()],
  ['E().has(w,2).inV().count()', [has('w', 2)], inV()],
  ['E().hasLabel(F).outV().count()', [hasLabel('F')], outV()],
  ['E().hasNot(w).inV().count()', [hasNot('w')], inV()],
  [
    'E().has(w,within(0,1)).hasLabel(E).outV().count()',
    [has('w', within(0, 1)), hasLabel('E')],
    outV(),
  ],
];

describe('an edge-to-vertex move before count() is dropped (item 3594)', () => {
  for (const [name, filters, move] of CASES) {
    test(name, () => {
      const plan = traversal(E(), ...filters, move, count());
      const oracle = traversal(E(), ...filters, identity(), move, count());

      expect(normalizePlanForRun(plan).steps.map((s) => s.kind)).toEqual([
        'E',
        ...plan.steps.slice(1, -2).map((s) => s.kind),
        'count',
      ]);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
      expect(toArray(plan, g)[0]).toBeGreaterThan(0);
    });
  }

  test('left alone: bothV, otherV, a labelled move, a non-filter before it, a local count, a V() start', () => {
    expect(() => toArray(traversal(V(), inV(), count()), g)).toThrow('requires an edge');

    for (const plan of [
      traversal(V(), inV(), count()),
      traversal(E(), bothV(), count()),
      traversal(E(), otherV(), count()),
      traversal(E(), inV(), as_('x'), count()),
      traversal(E(), identity(), inV(), count()),
      traversal(E(), inV(), count(Scope.local)),
    ]) {
      expect(normalizePlanForRun(plan).steps.map((s) => s.kind)).toContain(
        plan.steps.find((s) => s.kind === 'bothV' || s.kind === 'otherV' || s.kind === 'inV')!.kind,
      );
    }
  });
});
