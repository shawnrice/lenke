/**
 * Item 3279: `<pure prefix>.local(<pure body>.sum()).sum()` is normalized to `<prefix>.<body>.sum()`. ORACLE: an
 * `identity()` before the outer `sum()` (the pass declines; per-traverser sums run). Integer answers compare EXACTLY; a
 * float answer compares to item 2401's precision contract (re-association), 1e-9 relative, as `closeEnough` does. The
 * fixture mixes vertices with and without out-neighbours carrying `n`, stored nulls, and float values.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeLocalSumSum } from '../../executor/aggregate/local-sum-sum.js';
import {
  V,
  gt,
  hasLabel,
  identity,
  is,
  local,
  mean,
  out,
  path,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 6 === 1) {
      props.n = null;
    } else if (i % 4 !== 0) {
      props.n = i;
    }

    props.f = i / 7;
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 1) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const outer = (body: ReturnType<typeof traversal>, o: boolean): never[] =>
  (o ? [local(body), identity(), sum()] : [local(body), sum()]) as never[];

const EXACT: [string, Mk][] = [
  ['integers', (o) => t(V(), out('E'), ...outer(t(out('E'), values('n'), sum()), o))],
  ['a filtered body', (o) => t(V(), ...outer(t(out('E'), values('n'), is(gt(10)), sum()), o))],
  ['an all-empty body: null', (o) => t(V(), ...outer(t(out('Z'), values('n'), sum()), o))],
  [
    'an empty prefix: null',
    (o) => t(V(), hasLabel('Z'), ...outer(t(out('E'), values('n'), sum()), o)),
  ],
];

describe('local(X.sum()).sum() as the flat sum of X (item 3279)', () => {
  const g = build();

  for (const [name, mk] of EXACT) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(normalizeLocalSumSum(plan)).not.toBe(plan);
      expect(normalizeLocalSumSum(oracle)).toBe(oracle);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('floats: within the precision contract (re-association)', () => {
    const mk: Mk = (o) => t(V(), out('E'), ...outer(t(out('E'), values('f'), sum()), o));
    const [got] = toArray(mk(false), g) as number[];
    const [want] = toArray(mk(true), g) as number[];

    expect(normalizeLocalSumSum(mk(false))).not.toBe(mk(false));
    expect(Math.abs(got - want)).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(want)));
  });

  test('declines: a mean outside, a body without sum, a path reader', () => {
    for (const plan of [
      t(V(), local(t(out('E'), values('n'), sum())), mean()),
      t(V(), local(t(out('E'), values('n'))), sum()),
      t(V(), local(t(out('E'), values('n'), sum())), path(), sum()),
    ]) {
      expect(normalizeLocalSumSum(plan)).toBe(plan);
    }
  });
});
