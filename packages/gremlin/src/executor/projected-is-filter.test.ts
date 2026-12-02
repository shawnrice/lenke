/**
 * Item 2905 — a LEADING `is(pred)` in a projected walk's residual filters the walk and hands the rest
 * back to the fused-residual dispatch, so every fused fold can sit behind one.
 *
 * Oracle: the same query with `fold().unfold()` inserted BEFORE the `is`, which no fused rung claims,
 * so the generic `is` and the generic tail answer. Compared as OUTCOMES — the JSON of the rows, or the
 * error's message — so a fold that faults (a `sum` over a string) must fault identically too. Over a
 * mixed-type fixture, several predicates, chained `is`, every fused tail, and across cursor chunks.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  between,
  count,
  dedupe,
  fold,
  groupCount,
  gt,
  is,
  limit,
  lt,
  max,
  min,
  neq,
  order,
  out,
  sum,
  tail,
  toArray,
  traversal,
  unfold,
  values,
  within,
} from '../index.js';
import { CURSOR_CHUNK } from './walk-cursor.js';

const mixedK = (i: number): unknown => {
  switch (i % 7) {
    case 0:
      return `s${i % 5}`;
    case 1:
      return null;
    default:
      return i % 23;
  }
};

const build = (m: number, fan: readonly number[], mixed: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < m; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['T'], properties: { k: mixed ? mixedK(i) : i % 23 } });
  }

  for (let i = 0; i < m; i += 1) {
    for (const d of fan) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 13 + d * 31) % m}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const outcome = (g: Graph, steps: unknown[]): string => {
  try {
    return JSON.stringify(
      toArray(traversal(...(steps as Parameters<typeof traversal>)), g),
      (_key, v: unknown) => (v instanceof Map ? [...v.entries()] : v),
    );
  } catch (error) {
    return `THREW ${(error as Error).message}`;
  }
};

const hops = (n: number) => Array.from({ length: n }, () => out('E'));

const PREDS = [
  () => is(gt(10)),
  () => is(lt(5)),
  () => is(within(1, 3, 's2', null)),
  () => is(neq('s1')),
  () => is(between(4, 12)),
];

const TAILS: [string, () => unknown[]][] = [
  ['rows', () => []],
  ['count', () => [count()]],
  ['sum', () => [sum()]],
  ['max', () => [max()]],
  ['min', () => [min()]],
  ['groupCount', () => [groupCount()]],
  ['dedupe', () => [dedupe()]],
  ['dedupe.count', () => [dedupe(), count()]],
  ['order.limit', () => [order(), limit(4)]],
  ['tail', () => [tail(3)]],
  ['fold', () => [fold()]],
];

describe('a leading is() over a projected walk (item 2905)', () => {
  const small = build(70, [1, 2], true);

  for (const depth of [1, 2, 3]) {
    for (const [name, tailSteps] of TAILS) {
      test(`${depth} hop(s), is(...) then ${name}: same outcome as the generic path, every predicate`, () => {
        for (const pred of PREDS) {
          const fused = outcome(small, [V(), ...hops(depth), values('k'), pred(), ...tailSteps()]);
          const generic = outcome(small, [
            V(),
            ...hops(depth),
            values('k'),
            fold(),
            unfold(),
            pred(),
            ...tailSteps(),
          ]);

          expect(fused).toBe(generic);
        }
      });
    }
  }

  test('chained is(...).is(...) filters both, in order', () => {
    const steps = [is(gt(3)), is(lt(15))];
    const fused = outcome(small, [V(), ...hops(3), values('k'), ...steps, sum()]);
    const generic = outcome(small, [
      V(),
      ...hops(3),
      values('k'),
      fold(),
      unfold(),
      ...steps,
      sum(),
    ]);

    expect(fused).toBe(generic);
    expect(fused).not.toContain('THREW');
  });

  test('not vacuous: the predicates keep some values and drop others, and a sum over strings faults', () => {
    const all = outcome(small, [V(), ...hops(2), values('k'), count()]);
    const kept = outcome(small, [V(), ...hops(2), values('k'), is(gt(10)), count()]);

    expect(Number(JSON.parse(kept)[0])).toBeGreaterThan(0);
    expect(Number(JSON.parse(kept)[0])).toBeLessThan(Number(JSON.parse(all)[0]));
    expect(outcome(small, [V(), ...hops(2), values('k'), is(neq('s1')), sum()])).toContain('THREW');
  });

  test('across cursor chunks: the filter keeps its place over 19,200 values', () => {
    const large = build(300, [1, 2, 3, 4], false);

    expect(300 * 64).toBeGreaterThan(CURSOR_CHUNK * 4);

    for (const [, tailSteps] of TAILS) {
      const fused = outcome(large, [V(), ...hops(3), values('k'), is(gt(11)), ...tailSteps()]);
      const generic = outcome(large, [
        V(),
        ...hops(3),
        values('k'),
        fold(),
        unfold(),
        is(gt(11)),
        ...tailSteps(),
      ]);

      expect(fused).toBe(generic);
    }
  });
});
