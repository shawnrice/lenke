/**
 * Item 3173: item 2951's walk-count reducer admits a `math(expr)` over `_` alone between `values(k)` and the reducer,
 * mapping each reached vertex's value. ORACLE: an `identity()` between the `math` and the reducer, which breaks the
 * shape. Every element is compared with `Object.is`. A malformed expression must raise in both spellings, and so must a
 * stored null or a string reaching `_` (TinkerPop raises; owner ruling 2026-12-17), with the same message.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { walkCountReduce } from '../../executor/aggregate/walk-count-reduce.js';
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
} from '../../index.js';

type Fixture = 'numbers' | 'nulls' | 'strings';

const build = (fixture: Fixture): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = {};

    if (fixture === 'nulls' && i % 9 === 4) {
      properties.n = null;
    } else if (fixture === 'strings' && i % 13 === 6) {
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

const raised = (f: () => unknown): string => {
  try {
    f();
  } catch (error) {
    return String(error);
  }

  return 'no raise';
};

describe('math(_) between values(k) and a walk-count reducer (item 3173)', () => {
  const g = build('numbers');

  for (const [name, mk, answers] of SHAPES) {
    test(name, () => {
      if (answers) {
        expect(walkCountReduce(effectivePlan(mk(false), g, false), g)).toBeDefined();
      }

      expect(same(toArray(mk(false), g), toArray(mk(true), g))).toBe(true);
    });
  }

  for (const fixture of ['nulls', 'strings'] as const) {
    const bad = build(fixture);
    const got = fixture === 'nulls' ? 'null' : 'a string';

    for (const [name, mk, answers] of SHAPES) {
      if (name.includes('values(w)')) {
        continue; // `w` is always a number
      }

      test(`[${fixture}] ${name} raises in both spellings`, () => {
        const fused = raised(() => toArray(mk(false), bad));

        // Called directly, a shape the rung admits DECLINES at the raise (its `folder` catches it), so the generic
        // `math` step raises the same fault in its own order.
        if (answers) {
          expect(walkCountReduce(effectivePlan(mk(false), bad, false), bad)).toBeUndefined();
        }

        expect(fused).toContain(
          `The variable _ for math() step must resolve to a Number (got ${got})`,
        );
        expect(raised(() => toArray(mk(true), bad))).toBe(fused);
      });
    }
  }

  test('not taken: a tag variable, a constant name, a by()', () => {
    for (const plan of [
      traversal(V(), out('E'), values('n'), math('_ + a'), sum()),
      traversal(V(), out('E'), values('n'), math('_ * pi'), sum()),
      traversal(V(), out('E'), values('n'), math('_ * 2').by(identity()), sum()),
    ]) {
      expect(walkCountReduce(effectivePlan(plan, g, false), g)).toBeUndefined();
    }
  });

  test('a malformed expression raises in both spellings', () => {
    expect(() => toArray(traversal(V(), out('E'), values('n'), math('_ +'), sum()), g)).toThrow();
    expect(() =>
      toArray(traversal(V(), out('E'), values('n'), math('_ +'), identity(), sum()), g),
    ).toThrow();
  });
});
