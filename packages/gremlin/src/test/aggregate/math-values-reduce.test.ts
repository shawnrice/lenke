// Item 3637: `<starts>.values(k).math(expr).sum|mean|min|max()` evaluated per value with no traverser. ORACLE: an
// `identity()` between `values` and `math`, which this rung refuses, so `mathStep` and the generic aggregate run. The
// fixture's `n` holds integers, floats (a re-association would change a float sum's bits), null, a string, a boolean,
// a list, a plain object with an `a` entry (a NAMED math variable reads it), and is missing on some vertices; one vertex
// joins the start label late (the label index's order is not the id order). An unbound name RAISES, which must match.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { mathValuesReduceRunsForTest } from '../../executor/aggregate/math-values-reduce.js';
import {
  V,
  has,
  hasLabel,
  identity,
  math,
  max,
  mean,
  min,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (odd: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 50; i += 1) {
    const properties: Record<string, unknown> = { g: i % 3 };

    if (i % 7 !== 3) {
      properties.n = i % 4 === 0 ? i * 0.1 + 1e-9 * i : i - 20;
    }

    if (odd) {
      if (i === 11) {
        properties.n = null;
      } else if (i === 12) {
        properties.n = 'abc';
      } else if (i === 13) {
        properties.n = true;
      } else if (i === 14) {
        properties.n = [1, 2];
      } else if (i === 15) {
        properties.n = { a: 5 };
      }
    }

    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  g.setVertexLabels(g.getVertexById('v1')!, ['P', 'Q']);

  return g;
};

type Step = Parameters<typeof traversal>[number];

const STARTS: [string, Step[]][] = [
  ['V()', []],
  ['hasLabel(Q)', [hasLabel('Q')]],
  ['has(g, 1)', [has('g', 1)]],
];
const EXPRS = ['_ * 2', '_ + 1.5', 'sin _', '_ / 0', 'pi * _ - 1', 'a + _', 'abs(_) % 7'];
const REDUCERS: [string, () => Step][] = [
  ['sum', () => sum()],
  ['mean', () => mean()],
  ['min', () => min()],
  ['max', () => max()],
];

const outcome = (run: () => unknown[]): unknown[] | string => {
  try {
    return run();
  } catch (e) {
    return `raised: ${String(e)}`;
  }
};

describe('values(k).math(expr) folded into a terminal reducer (item 3637)', () => {
  // Every value is a plain object, so a NAMED variable resolves through its entry on every start (not only `_`).
  test("a named variable reads an object value's entry", () => {
    const g = new Graph();

    for (let i = 0; i < 12; i += 1) {
      g.addVertex({ id: `o${i}`, labels: ['P'], properties: { n: { a: i * 1.5, b: -i } } });
    }

    for (const [expr, reducer] of [
      ['a + 1', sum],
      ['a * b', min],
      ['a - b', max],
    ] as const) {
      const expected = toArray(traversal(V(), values('n'), identity(), math(expr), reducer()), g);
      const before = mathValuesReduceRunsForTest();

      expect(toArray(traversal(V(), values('n'), math(expr), reducer()), g)).toEqual(expected);
      expect(mathValuesReduceRunsForTest() - before).toBe(1);
    }
  });

  for (const odd of [false, true]) {
    const g = build(odd);

    for (const [sn, start] of STARTS) {
      for (const expr of EXPRS) {
        for (const [rn, reducer] of REDUCERS) {
          test(`${odd ? '(odd values) ' : ''}${sn}.values(n).math(${expr}).${rn}()`, () => {
            const expected = outcome(() =>
              toArray(traversal(V(), ...start, values('n'), identity(), math(expr), reducer()), g),
            );
            const before = mathValuesReduceRunsForTest();
            const got = outcome(() =>
              toArray(traversal(V(), ...start, values('n'), math(expr), reducer()), g),
            );

            if (typeof expected === 'string' || typeof got === 'string') {
              expect(got).toEqual(expected);

              return;
            }

            // `Object.is` per element: a float sum's bits, NaN, -0.
            expect(got.length).toBe(expected.length);
            got.forEach((x, i) => {
              expect(Object.is(x, expected[i])).toBe(true);
            });
            expect(mathValuesReduceRunsForTest() - before).toBe(1);
          });
        }
      }
    }
  }
});
