/**
 * Owner ruling 2026-12-17: a `math()` variable that is not a NUMBER raises, as TinkerPop does. TinkerPop 3.7.3 and the
 * latest console agree on every row below (`podman run -i docker.io/tinkerpop/gremlin-console:3.7.3`, a TinkerGraph
 * with `allowNullPropertyValues`): `The variable _ for math() step must resolve to a Number - it is instead of type
 * null`. This engine read `Number(v)` before, so a stored null was 0 (`_ + 1` answered 1) and a string NaN (null).
 *
 * The other half: a `by('k')` whose property is ABSENT produces nothing, and that traverser is DROPPED (`[]`), even
 * when another variable in the expression would raise. An expression with no variable reads nothing, so a null
 * traverser still answers (`math('1 + 1')` is 2). The native twin is `packages/native/src/test/rulings/math-non-number.test.ts`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { mathValuesReduce } from '../../executor/aggregate/math-values-reduce.js';
import {
  V,
  as_,
  effectivePlan,
  has,
  inject,
  math,
  out,
  project,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { k: 'a', n: null } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: { k: 'b', n: 5 } });
  const c = g.addVertex({ id: 'c', labels: ['P'], properties: { k: 'c' } });

  g.addVertex({ id: 'd', labels: ['P'], properties: { k: 'd', n: 'str' } });
  g.addVertex({ id: 'e', labels: ['P'], properties: { k: 'e', n: true } });
  g.addEdge({ id: 'e1', from: b, to: a, labels: ['R'], properties: {} });
  g.addEdge({ id: 'e2', from: b, to: c, labels: ['R'], properties: {} });

  return g;
};

const raise = (variable: string, got: string): string =>
  `The variable ${variable} for math() step must resolve to a Number (got ${got})`;

const outcome = (steps: unknown[], g: Graph): unknown[] | string => {
  try {
    return toArray(traversal(...(steps as never[])), g);
  } catch (error) {
    return String(error);
  }
};

describe('math() over a non-number raises; a by() over an absent key drops (owner ruling 2026-12-17)', () => {
  const g = build();
  const CASES: [string, unknown[], unknown[] | string][] = [
    ['a stored null', [V(), has('k', 'a'), values('n'), math('_ + 1')], raise('_', 'null')],
    ['a string', [V(), has('k', 'd'), values('n'), math('_ + 1')], raise('_', 'a string')],
    ['a boolean', [V(), has('k', 'e'), values('n'), math('_ * 2')], raise('_', 'a boolean')],
    ['inject(null)', [inject(null), math('abs(_)')], raise('_', 'null')],
    ['a vertex, no by()', [V(), has('k', 'b'), math('_ + 1')], raise('_', 'an unsupported value')],
    ['by(n) over a stored null', [V(), has('k', 'a'), math('_ + 1').by('n')], raise('_', 'null')],
    ['by(n) over an absent n', [V(), has('k', 'c'), math('_ + 1').by('n')], []],
    ['by(n) over a number', [V(), has('k', 'b'), math('_ + 1').by('n')], [6]],
    [
      'a named variable over a stored null',
      [V(), has('k', 'b'), as_('x'), out(), has('k', 'a'), as_('y'), math('x + y').by('n')],
      raise('y', 'null'),
    ],
    [
      'a named variable over an absent key',
      [V(), has('k', 'b'), as_('x'), out(), has('k', 'c'), as_('y'), math('x + y').by('n')],
      [],
    ],
    [
      'two by()s dealt in turn: y reads k, a string',
      [V(), has('k', 'b'), as_('x'), out(), has('k', 'a'), as_('y'), math('x + y').by('n').by('k')],
      raise('y', 'a string'),
    ],
    [
      'a project() entry that is null',
      [V(), has('k', 'a'), project('p').by('n'), math('p + 1')],
      raise('p', 'null'),
    ],
    ['no variable at all', [V(), has('k', 'a'), values('n'), math('1 + 1')], [2]],
  ];

  for (const [name, steps, expected] of CASES) {
    test(name, () => {
      const got = outcome(steps, g);

      if (typeof expected === 'string') {
        expect(got).toContain(expected);
      } else {
        expect(got).toEqual(expected);
      }
    });
  }

  test('the absent row is dropped while the present one answers', () => {
    expect(toArray(traversal(V(), math('_ * 2').by('n'), sum()), new Graph())).toEqual([]);

    const h = new Graph();

    // Absent first, so a drop that is not reset for the next traverser shows.
    h.addVertex({ id: 'q', labels: ['P'], properties: {} });
    h.addVertex({ id: 'p', labels: ['P'], properties: { n: 4 } });
    h.addVertex({ id: 'r', labels: ['P'], properties: {} });
    expect(toArray(traversal(V(), math('_ * 2').by('n')), h)).toEqual([8]);
  });

  test('an absent by() wins over a null elsewhere in the expression: the row drops', () => {
    // x reads b's `k` (a string) — but y reads c's `n`, absent, so the traverser is gone before anything raises.
    expect(
      outcome(
        [
          V(),
          has('k', 'b'),
          as_('x'),
          out(),
          has('k', 'c'),
          as_('y'),
          math('x + y').by('k').by('n'),
        ],
        g,
      ),
    ).toEqual([]);
  });

  test('the division-by-zero check does not fire before the non-number raise', () => {
    expect(outcome([V(), has('k', 'a'), math('1 / _').by('n')], g)).toContain(raise('_', 'null'));
  });

  // Each shortcut called DIRECTLY, so the raise is the shortcut's own and not the generic step's after a decline.
  test('the values-math shortcut raises the same way', () => {
    const plan = effectivePlan(traversal(V(), values('n'), math('_ + 1'), sum()), g, false);

    expect(() => mathValuesReduce(plan, g)).toThrow(raise('_', 'null'));
  });

  // The walk-count shortcut's own raise is pinned in `walk-count-math.test.ts`, on a fixture it admits.
});
