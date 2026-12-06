import { describe, expect, test } from 'bun:test';

/**
 * Item 2946: `repeat(<one hop>).times(k)` under a global reducer runs as its `k` written-out hops. It RAISED
 * past `REPEAT_BUDGET` (1M traversers, counted across ALL sources) where native answers (its guard is per source)
 * and where the written-out hops answer here too: a cross-engine error-against-answer divergence.
 *
 * ORACLE: the same traversal with the hops written out, which never touched the budget.
 */
import { Graph } from '@lenke/core';

import {
  V,
  count,
  dedupe,
  groupCount,
  hasLabel,
  in_ as inV,
  max,
  mean,
  min,
  out,
  repeat,
  Scope,
  sum,
  toArray,
  traversal,
  values,
} from '../index.js';
import { normalizePlanForRun, normalizeRepeatUnderReducer } from './index.js';

const build = (n: number, fanout: number): Graph => {
  const g = new Graph();

  for (let i = 0; i < n; i += 1) {
    const properties: Record<string, unknown> = i % 7 === 0 ? { n: i } : { k: i % 13, n: i };

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let e = 0; e < n * fanout; e += 1) {
    const i = e % n;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      // Split on the repeat index so one vertex's edges reach DIFFERENT targets (CLAUDE.md, items 1516/1518).
      to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / n) * 2_654_435_761) % n}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  return g;
};

const json = (g: Graph, plan: Parameters<typeof toArray>[0]): string =>
  JSON.stringify(toArray(plan, g), (_k, v: unknown) => (v instanceof Map ? [...v] : v));

describe('repeat(<hop>).times(k) under a reducer is its written-out hops (item 2946)', () => {
  const small = build(300, 3);
  const tails = [
    ['values(n).sum()', () => [values('n'), sum()]],
    ['values(n).mean()', () => [values('n'), mean()]],
    ['values(n).min()', () => [values('n'), min()]],
    ['values(n).max()', () => [values('n'), max()]],
    ['groupCount().by(k)', () => [groupCount().by('k')]],
    ['groupCount()', () => [groupCount()]],
    // Item 3332: a bare `dedup()` before the reducer, and `dedup().count()` as a tail of its own.
    ['dedup().count()', () => [dedupe(), count()]],
    ['dedup().values(n).sum()', () => [dedupe(), values('n'), sum()]],
    ['dedup().groupCount().by(k)', () => [dedupe(), groupCount().by('k')]],
  ] as const;

  for (const [name, tail] of tails) {
    for (const k of [1, 2, 3]) {
      for (const [hopName, hop] of [
        ['out(E)', () => out('E')],
        ['in(E)', () => inV('E')],
      ] as const) {
        test(`hasLabel(Q).repeat(${hopName}).times(${k}).${name}`, () => {
          const viaRepeat = traversal(
            V(),
            hasLabel('Q'),
            repeat(traversal(hop())).times(k),
            ...tail(),
          );
          const written = traversal(
            V(),
            hasLabel('Q'),
            ...Array.from({ length: k }, () => hop()),
            ...tail(),
          );

          expect(
            normalizeRepeatUnderReducer(viaRepeat).steps.some((s) => s.kind === 'repeat'),
          ).toBe(false);
          expect(json(small, viaRepeat)).toBe(json(small, written));
        });
      }
    }
  }

  test('the plan run routes on carries the written-out hops', () => {
    const planned = normalizePlanForRun(
      traversal(V(), repeat(traversal(out('E'))).times(3), values('n'), sum()),
    );

    expect(planned.steps.map((s) => s.kind)).toEqual(['V', 'out', 'out', 'out', 'values', 'sum']);
  });

  test('past the budget it ANSWERS, as the written-out hops and native do', () => {
    // 17,000 starts x 4^3 walks = 1,088,000 traversers at the third level: past REPEAT_BUDGET's 1,000,000.
    const big = build(17_000, 4);
    const viaRepeat = traversal(V(), repeat(traversal(out('E'))).times(3), values('n'), sum());
    const written = traversal(V(), out('E'), out('E'), out('E'), values('n'), sum());
    const [answer] = toArray(written, big) as number[];

    expect(answer).toBeGreaterThan(0);
    expect(toArray(viaRepeat, big)).toEqual([answer]);
  });

  test('dedup().count() past the budget ANSWERS, as the written-out hops do (item 3332)', () => {
    const big = build(17_000, 4);
    const viaRepeat = traversal(V(), repeat(traversal(out('E'))).times(3), dedupe(), count());
    const written = traversal(V(), out('E'), out('E'), out('E'), dedupe(), count());
    const [answer] = toArray(written, big) as number[];

    expect(answer).toBeGreaterThan(0);
    expect(toArray(viaRepeat, big)).toEqual([answer]);
  });

  test('declines: a row tail, emit, until, a two-step body, local scope, a traversal by, a repeat in the tail', () => {
    for (const [i, plan] of [
      // A ROW tail keeps the budget: a hub's rows would be an out-of-memory crash instead of a raise.
      traversal(V(), repeat(traversal(out('E'))).times(3), values('n')),
      traversal(
        V(),
        repeat(traversal(out('E')))
          .times(3)
          .emit(),
        values('n'),
        sum(),
      ),
      traversal(
        V(),
        repeat(traversal(out('E'))).until(traversal(hasLabel('Q'))),
        values('n'),
        sum(),
      ),
      traversal(V(), repeat(traversal(out('E'), out('E'))).times(2), values('n'), sum()),
      traversal(V(), repeat(traversal(out('E'))).times(2), values('n'), sum(Scope.local)),
      traversal(V(), repeat(traversal(out('E'))).times(2), groupCount().by(traversal(values('k')))),
      traversal(V(), repeat(traversal(out('E'))).times(17), values('n'), sum()),
      // A step other than `values(k)` between the repeat and the reducer.
      traversal(V(), repeat(traversal(out('E'))).times(2), out('E'), values('n'), sum()),
      traversal(V(), repeat(traversal(out('E'))).times(2), hasLabel('Q'), groupCount()),
      // Item 3332: a dedup with a `by` or labels, a dedup row tail, a local count, two dedups.
      traversal(V(), repeat(traversal(out('E'))).times(2), dedupe().by('k'), count()),
      traversal(V(), repeat(traversal(out('E'))).times(2), dedupe()),
      traversal(V(), repeat(traversal(out('E'))).times(2), dedupe(), count(Scope.local)),
      traversal(V(), repeat(traversal(out('E'))).times(2), dedupe(), dedupe(), count()),
    ].entries()) {
      expect(`${i} ${normalizeRepeatUnderReducer(plan) === plan}`).toBe(`${i} true`);
    }
  });

  test('count() keeps its own closed form (item 574) and is unchanged by this pass', () => {
    const plan = traversal(V(), repeat(traversal(out('E'))).times(2), count());

    expect(normalizeRepeatUnderReducer(plan)).toBe(plan);
    expect(json(small, plan)).toBe(json(small, traversal(V(), out('E'), out('E'), count())));
  });
});
