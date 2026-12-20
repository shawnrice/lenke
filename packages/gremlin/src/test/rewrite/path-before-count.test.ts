import { describe, expect, test } from 'bun:test';

/**
 * Item 2955: a bare `path()` right before a global `count()` is removed, since the count of paths is the count of
 * traversers. ORACLE: `path(), identity(), count()`, which is not adjacent, so it keeps the real `path` step.
 */
import { Graph } from '@lenke/core';

import { normalizePathBeforeCount, normalizePlanForRun } from '../../executor/index.js';
import {
  Scope,
  V,
  as_,
  both,
  count,
  gt,
  hasLabel,
  identity,
  in_ as inV,
  is,
  out,
  path,
  simplePath,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4 },
    });
  }

  for (let i = 0; i < 26; i += 1) {
    for (const d of [1, 5]) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 2 + d) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  g.addEdge({
    id: 'loop',
    from: g.getVertexById('v2')!,
    to: g.getVertexById('v2')!,
    labels: ['E'],
    properties: {},
  });

  return g;
};

describe('path() before a global count() is the count (item 2955)', () => {
  const g = build();
  const chains = [
    ['out', () => [out('E')]],
    ['out x3', () => [out('E'), out('E'), out('E')]],
    ['in x2', () => [inV('E'), inV('E')]],
    ['both x2', () => [both('E'), both('E')]],
    ['as(a) out x2', () => [as_('a'), out('E'), out('E')]],
    ['hasLabel(Q) out x2', () => [hasLabel('Q'), out('E'), out('E')]],
    ['simplePath before', () => [out('E'), out('E'), simplePath()]],
    ['values', () => [out('E'), values('k')]],
  ] as const;

  for (const [name, chain] of chains) {
    for (const [suffixName, suffix] of [
      ['', () => []],
      ['.is(gt(10))', () => [is(gt(10))]],
    ] as const) {
      test(`${name}.path().count()${suffixName}`, () => {
        const plan = traversal(V(), ...chain(), path(), count(), ...suffix());
        const oracle = traversal(V(), ...chain(), path(), identity(), count(), ...suffix());

        expect(normalizePathBeforeCount(plan).steps.some((s) => s.kind === 'path')).toBe(false);
        expect(toArray(plan, g)).toEqual(toArray(oracle, g));
      });
    }
  }

  test('not vacuous: the self-loop and the both() chain give a count well above the vertex count', () => {
    const [n] = toArray(traversal(V(), both('E'), both('E'), path(), count()), g) as number[];

    expect(n).toBeGreaterThan(60);
  });

  test('the plan run routes on drops path() and stops tracking paths, unless another step reads them', () => {
    const plain = normalizePlanForRun(traversal(V(), out('E'), out('E'), path(), count()));
    const withSimple = normalizePlanForRun(
      traversal(V(), out('E'), out('E'), simplePath(), path(), count()),
    );

    expect(plain.steps.map((s) => s.kind)).toEqual(['V', 'out', 'out', 'count']);
    expect(plain.readsPath).toBe(false);
    expect(withSimple.readsPath).toBe(true);
  });

  test('declines: a path().by(k), a local count, a path() not followed by count, a path() first', () => {
    for (const [i, plan] of [
      traversal(V(), out('E'), path().by('k'), count()),
      traversal(V(), out('E'), path(), count(Scope.local)),
      traversal(V(), out('E'), path(), identity(), count()),
      traversal(path(), count()),
    ].entries()) {
      expect(`${i} ${normalizePathBeforeCount(plan) === plan}`).toBe(`${i} true`);
    }
  });
});
