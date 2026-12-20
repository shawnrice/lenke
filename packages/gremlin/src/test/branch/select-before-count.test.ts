import { describe, expect, test } from 'bun:test';

/**
 * Item 2967: a `select(<tags>)` right before a global `count()` is removed when every traverser carries every
 * selected tag. ORACLE: `select(...), identity(), count()`, not adjacent, so the real `select` runs.
 */
import { Graph } from '@lenke/core';

import { normalizePlanForRun, normalizeSelectBeforeCount } from '../../executor/index.js';
import {
  Scope,
  V,
  as_,
  both,
  count,
  fold,
  has,
  hasLabel,
  identity,
  in_ as inV,
  lt,
  out,
  select,
  toArray,
  traversal,
  unfold,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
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
    from: g.getVertexById('v3')!,
    to: g.getVertexById('v3')!,
    labels: ['E'],
    properties: {},
  });

  return g;
};

describe('select(<always-bound tags>) before a global count() is the count (item 2967)', () => {
  const g = build();
  const plans = [
    [
      'as(a).out.out.as(b).select(a,b)',
      () => [as_('a'), out('E'), out('E'), as_('b'), select('a', 'b')],
    ],
    ['as(a).out.select(a)', () => [as_('a'), out('E'), select('a')]],
    ['as(a).both.as(a).select(a) (re-bound)', () => [as_('a'), both('E'), as_('a'), select('a')]],
    [
      'hasLabel(Q).as(a).in.has(n,lt(20)).select(a)',
      () => [hasLabel('Q'), as_('a'), inV('E'), has('n', lt(20)), select('a')],
    ],
  ] as const;

  for (const [name, steps] of plans) {
    test(`${name}.count()`, () => {
      const plan = traversal(V(), ...steps(), count());
      const oracle = traversal(V(), ...steps(), identity(), count());

      expect(normalizeSelectBeforeCount(plan).steps.some((s) => s.kind === 'select')).toBe(false);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('the plan run routes on drops the select and stops tracking paths', () => {
    const planned = normalizePlanForRun(
      traversal(V(), as_('a'), out('E'), out('E'), as_('b'), select('a', 'b'), count()),
    );

    expect(planned.steps.map((s) => s.kind)).toEqual(['V', 'as', 'out', 'out', 'as', 'count']);
    expect(planned.readsPath).toBe(false);
  });

  test('declines: an unbound tag, a barrier between, a by, a local count, a value step between', () => {
    for (const [i, plan] of [
      // `select('z')` DROPS every traverser here: the answer is 0, not the walk count.
      traversal(V(), as_('a'), out('E'), select('z'), count()),
      // `fold` starts new traversers that carry no tags.
      traversal(V(), as_('a'), out('E'), fold(), unfold(), select('a'), count()),
      traversal(V(), as_('a'), out('E'), select('a').by('n'), count()),
      traversal(V(), as_('a'), out('E'), select('a'), count(Scope.local)),
      traversal(V(), as_('a'), out('E'), values('n'), select('a'), count()),
    ].entries()) {
      expect(`${i} ${normalizeSelectBeforeCount(plan) === plan}`).toBe(`${i} true`);
    }
  });

  test('the declines answer as the real select does (an unbound tag counts 0)', () => {
    const unbound = traversal(V(), as_('a'), out('E'), select('z'), count());

    expect(toArray(unbound, g)).toEqual([0]);
  });
});
