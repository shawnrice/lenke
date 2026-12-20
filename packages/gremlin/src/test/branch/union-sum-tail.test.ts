/**
 * Item 3174: item 3120's union sum split admits a PURE per-traverser tail between the union and the `sum`
 * (`union(b1, b2).<tail>.sum()` as `Σ <prefix>.<b_i>.<tail>.sum()`). ORACLE: an `identity()` right after the union,
 * which is not `PURE`, so the split declines and the stream runs as written. A count branch followed by a tail must
 * decline (its global count is not what flows into the tail). Answers are compared with `Object.is`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { unionSumSplit } from '../../executor/branch/union-count-split.js';
import {
  V,
  count,
  has,
  hasLabel,
  identity,
  in_,
  inE,
  lt,
  out,
  outE,
  run,
  sum,
  toArray,
  traversal,
  union,
  values,
} from '../../index.js';

const build = (floats: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = { k: i % 13 };

    if (i % 9 === 4) {
      properties.n = null;
    } else if (i % 7 !== 3) {
      properties.n = floats && i % 5 === 0 ? i + 0.25 : i * 3 - 40;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 2 ? `v${i}` : `v${(i * 7 + j * 11 + 3) % 40}`)!,
        labels: ['E'],
        properties: { w: (i + j) % 5 },
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk][] = [
  [
    'union(out(), in()).values(n).sum()',
    (o) =>
      traversal(
        V(),
        union(traversal(out('E')), traversal(in_('E'))),
        ...(id(o) as never[]),
        values('n'),
        sum(),
      ),
  ],
  [
    'union(out(), out().out()).has(k, lt(10)).values(n).sum()',
    (o) =>
      traversal(
        V(),
        union(traversal(out('E')), traversal(out('E'), out('E'))),
        ...(id(o) as never[]),
        has('k', lt(10)),
        values('n'),
        sum(),
      ),
  ],
  [
    'hasLabel(Q).union(out(), in(), out().in()).values(n).sum()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        union(traversal(out('E')), traversal(in_('E')), traversal(out('E'), in_('E'))),
        ...(id(o) as never[]),
        values('n'),
        sum(),
      ),
  ],
  [
    'union(outE(), inE()).values(w).sum()',
    (o) =>
      traversal(
        V(),
        union(traversal(outE('E')), traversal(inE('E'))),
        ...(id(o) as never[]),
        values('w'),
        sum(),
      ),
  ],
  [
    'union(out(), has(k, 99)).values(n).sum() (an empty branch)',
    (o) =>
      traversal(
        V(),
        union(traversal(out('E')), traversal(has('k', 99))),
        ...(id(o) as never[]),
        values('n'),
        sum(),
      ),
  ],
];

const same = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

describe('union(...).<pure tail>.sum() split per branch (item 3174)', () => {
  for (const floats of [false, true]) {
    const g = build(floats);

    for (const [name, mk] of SHAPES) {
      test(`${floats ? '[floats] ' : ''}${name}`, () => {
        if (!floats) {
          expect(unionSumSplit(mk(false), run, g)).toBeDefined();
        }

        expect(unionSumSplit(mk(true), run, g)).toBeUndefined();
        expect(same(toArray(mk(false), g), toArray(mk(true), g))).toBe(true);
      });
    }
  }

  test('a count branch followed by a tail declines, answers agreeing', () => {
    const g = build(false);
    const mk: Mk = (o) =>
      traversal(
        V(),
        union(traversal(out('E'), count()), traversal(in_('E'))),
        ...(id(o) as never[]),
        values('n'),
        sum(),
      );

    expect(unionSumSplit(mk(false), run, g)).toBeUndefined();
    expect(same(toArray(mk(false), g), toArray(mk(true), g))).toBe(true);
  });

  test('the no-tail form still splits (item 3120)', () => {
    const g = build(false);

    expect(
      unionSumSplit(
        traversal(V(), values('n'), union(traversal(identity()), traversal(identity())), sum()),
        run,
        g,
      ),
    ).toBeUndefined();
    expect(
      unionSumSplit(
        traversal(V(), union(traversal(values('n')), traversal(out('E'), values('n'))), sum()),
        run,
        g,
      ),
    ).toBeDefined();
  });
});
