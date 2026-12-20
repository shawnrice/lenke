/**
 * Item 3225: `<hops>.choose(<vertex filters>, A, B).sum()` with constant / one-key `values` arms as a weighted sum.
 * ORACLE: an `identity()` appended to the TEST (not a gate, so the rung declines and `chooseStep` runs). The fixture
 * has missing keys, two-label vertices and self-loops; a second fixture adds stored nulls, floats and strings, where
 * the rung must DECLINE and the answer still match.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { chooseArmSum } from '../../executor/branch/choose-arm-sum.js';
import {
  V,
  both,
  choose,
  constant,
  has,
  hasLabel,
  hasNot,
  identity,
  in_,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (odd: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 50; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 4 !== 0) {
      props.k = i % 3;
    }

    if (odd && i % 7 === 3) {
      props.n = null;
    } else if (odd && i % 9 === 2) {
      props.n = i % 2 === 0 ? i + 0.5 : `s${i}`;
    } else if (i % 5 !== 1) {
      props.n = i * 3 - 40;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  for (let i = 0; i < 50; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 13 === 0 ? `v${i}` : `v${(i * 7 + j * 11 + 3) % 50}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = (o: boolean, ...steps: unknown[]): ReturnType<typeof traversal> =>
  traversal(...((o ? [...steps, identity()] : steps) as never[]));

const SHAPES: [string, Mk][] = [
  [
    'out().choose(has(k), values(n), constant(0)).sum()',
    (o) =>
      traversal(
        V(),
        out('E'),
        choose(t(o, has('k')), traversal(values('n')), traversal(constant(0))),
        sum(),
      ),
  ],
  [
    'V().choose(hasLabel(Q), constant(-3), values(n)).sum() (no hop)',
    (o) =>
      traversal(
        V(),
        choose(t(o, hasLabel('Q')), traversal(constant(-3)), traversal(values('n'))),
        sum(),
      ),
  ],
  [
    'hasLabel(Q).out().in().choose(has(k, 1).hasNot(n), values(n), values(k)).sum()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        out('E'),
        in_('E'),
        choose(t(o, has('k', 1), hasNot('n')), traversal(values('n')), traversal(values('k'))),
        sum(),
      ),
  ],
  // Item 3347: a `both()` hop on the unordered dense weights (the out table then the in table).
  [
    'hasLabel(Q).both().choose(hasLabel(Q), values(n), constant(2)).sum()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        both('E'),
        choose(t(o, hasLabel('Q')), traversal(values('n')), traversal(constant(2))),
        sum(),
      ),
  ],
  [
    'out().choose(has(k, 9), values(n), values(nope)).sum() (no term at all: null)',
    (o) =>
      traversal(
        V(),
        out('E'),
        choose(t(o, has('k', 9)), traversal(values('n')), traversal(values('nope'))),
        sum(),
      ),
  ],
  // Item 3498: a ONE-HOP arm, summed over the reached vertex's neighbours.
  [
    'out().choose(has(k), out().values(n), constant(1)).sum() (a hop arm)',
    (o) =>
      traversal(
        V(),
        out('E'),
        choose(t(o, has('k')), traversal(out('E'), values('n')), traversal(constant(1))),
        sum(),
      ),
  ],
  [
    'V().choose(hasLabel(Q), in().values(n), both().values(k)).sum() (two hop arms, no head hop)',
    (o) =>
      traversal(
        V(),
        choose(
          t(o, hasLabel('Q')),
          traversal(in_('E'), values('n')),
          traversal(both('E'), values('k')),
        ),
        sum(),
      ),
  ],
  [
    'out().choose(has(k, 1), constant(5), out().values(nope)).sum() (a hop arm with no term)',
    (o) =>
      traversal(
        V(),
        out('E'),
        choose(t(o, has('k', 1)), traversal(constant(5)), traversal(out('E'), values('nope'))),
        sum(),
      ),
  ],
  [
    'out().choose(has(k), out().values(n), both().values(k)).sum() (UNTYPED hop arms: the adjacentEdges path)',
    (o) =>
      traversal(
        V(),
        out('E'),
        choose(t(o, has('k')), traversal(out(), values('n')), traversal(both(), values('k'))),
        sum(),
      ),
  ],
  [
    'out().choose(has(k), out().values(nope), in().values(nope)).sum() (hop arms, no term at all: null)',
    (o) =>
      traversal(
        V(),
        out('E'),
        choose(
          t(o, has('k')),
          traversal(out('E'), values('nope')),
          traversal(in_('E'), values('nope')),
        ),
        sum(),
      ),
  ],
];

describe('choose(<vertex filters>, A, B).sum() as a weighted sum (item 3225)', () => {
  for (const odd of [false, true]) {
    const g = build(odd);

    for (const [name, mk] of SHAPES) {
      test(`${name}${odd ? ' [nulls, floats, strings: declines]' : ''}`, () => {
        const plan = mk(false);
        const oracle = mk(true);

        expect(chooseArmSum(oracle, g)).toBeUndefined();

        if (!odd) {
          expect(chooseArmSum(plan, g)).toBeDefined();
        }

        let want: unknown;
        let wantError: unknown;

        try {
          want = toArray(oracle, g);
        } catch (error) {
          wantError = error;
        }

        if (wantError === undefined) {
          expect(toArray(plan, g)).toEqual(want as unknown[]);
        } else {
          expect(() => toArray(plan, g)).toThrow();
        }
      });
    }
  }

  test('item 3498: a two-step arm is only `<hop>.values(k)`; a second hop declines', () => {
    const g = build(false);
    const plan = traversal(
      V(),
      out('E'),
      choose(traversal(has('k')), traversal(out('E'), out('E')), traversal(constant(1))),
      sum(),
    );

    expect(chooseArmSum(plan, g)).toBeUndefined();
  });

  test('the no-term case answers NO ROW (owner ruling Q1, item 3727)', () => {
    const g = build(false);

    const noTerm = SHAPES.find(([name]) => name.includes('(no term at all: null)'));

    expect(toArray(noTerm![1](false), g)).toEqual([]);
  });

  test('the second fixture really DECLINES (a null, float or string term is reached)', () => {
    expect(chooseArmSum(SHAPES[0][1](false), build(true))).toBeUndefined();
  });

  test('a NULL term is skipped by the generic sum (null-only sums to [null]), so the rung declines it', () => {
    const g = new Graph();

    g.addVertex({ id: 'a', labels: ['P'], properties: { n: null } });
    g.addVertex({ id: 'b', labels: ['P'], properties: { n: null } });

    const plan = traversal(
      V(),
      choose(traversal(hasLabel('P')), traversal(values('n')), traversal(constant(1))),
      sum(),
    );

    expect(chooseArmSum(plan, g)).toBeUndefined();
    expect(toArray(plan, g)).toEqual([null]);
  });
});
