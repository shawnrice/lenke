/**
 * Item 3173: item 2951's walk-count reducer admits a `math(expr)` over `_` alone between `values(k)` and the reducer,
 * mapping each reached vertex's value (`_` is `Number(value)`, so a stored null is `f(0)`, counted). ORACLE: an
 * `identity()` between the `math` and the reducer, which breaks the shape. Every element is compared with `Object.is`.
 * A malformed expression must raise in both spellings.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  both,
  effectivePlan,
  identity,
  math,
  max,
  mean,
  min,
  out,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../index.js';
import { walkCountReduce } from './walk-count-reduce.js';

const build = (withStrings: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 9 === 4) {
      properties.n = null;
    } else if (withStrings && i % 13 === 6) {
      properties.n = i % 2 === 0 ? '7' : 'x';
    } else if (i % 7 !== 3) {
      properties.n = i * 3 - 50;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 3) % 40}`)!,
        labels: ['E'],
        properties: { w: (i + j) % 6 },
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk, boolean][] = [
  [
    'out().values(n).math(_ * 2).sum()',
    (o) => traversal(V(), out('E'), values('n'), math('_ * 2'), ...(id(o) as never[]), sum()),
    true,
  ],
  [
    'out().values(n).math(_ + 1).mean()',
    (o) => traversal(V(), out('E'), values('n'), math('_ + 1'), ...(id(o) as never[]), mean()),
    true,
  ],
  [
    'out().values(n).math(_ * 3 - 4).max()',
    (o) => traversal(V(), out('E'), values('n'), math('_ * 3 - 4'), ...(id(o) as never[]), max()),
    true,
  ],
  [
    'out().values(n).math(_ % 5).min()',
    (o) => traversal(V(), out('E'), values('n'), math('_ % 5'), ...(id(o) as never[]), min()),
    // `-50 % 5` is `-0`, which min / max decline.
    false,
  ],
  [
    'out().out().values(n).math(_ * 2).sum()',
    (o) =>
      traversal(V(), out('E'), out('E'), values('n'), math('_ * 2'), ...(id(o) as never[]), sum()),
    true,
  ],
  [
    'both().values(n).math(_ - 1).sum()',
    (o) => traversal(V(), both('E'), values('n'), math('_ - 1'), ...(id(o) as never[]), sum()),
    true,
  ],
  [
    'out().outE().values(w).math(_ * 10).sum()',
    (o) =>
      traversal(
        V(),
        out('E'),
        outE('E'),
        values('w'),
        math('_ * 10'),
        ...(id(o) as never[]),
        sum(),
      ),
    true,
  ],
  // Declines in the rung (a fraction, a -0), the generic answer standing.
  [
    'out().values(n).math(_ / 3).sum()',
    (o) => traversal(V(), out('E'), values('n'), math('_ / 3'), ...(id(o) as never[]), sum()),
    false,
  ],
  [
    'out().values(n).math(-_).max()',
    (o) => traversal(V(), out('E'), values('n'), math('-_'), ...(id(o) as never[]), max()),
    false,
  ],
];

const same = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

describe('math(_) between values(k) and a walk-count reducer (item 3173)', () => {
  for (const strings of [false, true]) {
    const g = build(strings);

    for (const [name, mk, answers] of SHAPES) {
      test(`${strings ? '[strings] ' : ''}${name}`, () => {
        if (answers && !strings) {
          expect(walkCountReduce(effectivePlan(mk(false), g, false), g)).toBeDefined();
        }

        expect(same(toArray(mk(false), g), toArray(mk(true), g))).toBe(true);
      });
    }
  }

  test('not taken: a tag variable, a constant name, a by()', () => {
    const g = build(false);

    for (const plan of [
      traversal(V(), out('E'), values('n'), math('_ + a'), sum()),
      traversal(V(), out('E'), values('n'), math('_ * pi'), sum()),
      traversal(V(), out('E'), values('n'), math('_ * 2').by(identity()), sum()),
    ]) {
      expect(walkCountReduce(effectivePlan(plan, g, false), g)).toBeUndefined();
    }
  });

  test('a malformed expression raises in both spellings', () => {
    const g = build(false);

    expect(() => toArray(traversal(V(), out('E'), values('n'), math('_ +'), sum()), g)).toThrow();
    expect(() =>
      toArray(traversal(V(), out('E'), values('n'), math('_ +'), identity(), sum()), g),
    ).toThrow();
  });
});
