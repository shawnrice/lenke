/**
 * Item 3261: `<hops>.as(a).<hop>.where(neq(a)).count()` as a walk-weighted count of the hop's non-self results.
 * ORACLE: an `identity()` between the tag and the hop (so the route declines and the generic tag machinery runs). The
 * route's OWN value is compared (an earlier rung may answer `toArray(plan)`). The fixture has self-loops (one `out` /
 * `in` result, two `both` results), parallel edges and isolated vertices; a second graph adds a multi-label edge so
 * the per-edge fallback runs.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { denseWeights } from '../../executor/branch/degree-where-count.js';
import { tagNeqCount } from '../../executor/branch/tag-neq-count.js';
import {
  V,
  as_,
  both,
  count,
  eq,
  hasLabel,
  identity,
  in_,
  neq,
  out,
  toArray,
  traversal,
  where,
} from '../../index.js';

const build = (multi: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 4 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  const edge = (id: string, a: number, b: number, labels: string[] = ['E']): void => {
    g.addEdge({
      id,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      edge(`e${i}-${j}`, i, (i * 7 + j * 11 + 1) % 40);
    }
  }

  for (const v of [2, 6, 11, 17]) {
    edge(`loop${v}`, v, v);
  }

  edge('par-a', 5, 9);
  edge('par-b', 5, 9);

  if (multi) {
    edge('two-labels', 7, 7, ['E', 'F']);
    edge('two-labels-b', 8, 3, ['E', 'F']);
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().as(a).in().where(neq(a)).count()',
    (o) => t(V(), out('E'), as_('a'), ...id(o), in_('E'), where(neq('a')), count()),
  ],
  [
    'out().as(a).out().where(neq(a)).count()',
    (o) => t(V(), out('E'), as_('a'), ...id(o), out('E'), where(neq('a')), count()),
  ],
  [
    'out().as(a).both().where(neq(a)).count() (a loop is two both results)',
    (o) => t(V(), out('E'), as_('a'), ...id(o), both('E'), where(neq('a')), count()),
  ],
  [
    'V().as(a).out().where(neq(a)).count() (zero hops)',
    (o) => t(V(), as_('a'), ...id(o), out('E'), where(neq('a')), count()),
  ],
  [
    'V().hasLabel(Q).out().out().as(a).out().where(neq(a)).count()',
    (o) =>
      t(
        V(),
        hasLabel('Q'),
        out('E'),
        out('E'),
        as_('a'),
        ...id(o),
        out('E'),
        where(neq('a')),
        count(),
      ),
  ],
  [
    'out().as(a).both().where(neq(a)).count() (unlabeled)',
    (o) => t(V(), out(), as_('a'), ...id(o), both(), where(neq('a')), count()),
  ],
];

describe('as(a).hop.where(neq(a)).count() as a weighted non-self count (item 3261)', () => {
  for (const multi of [false, true]) {
    const g = build(multi);

    for (const [name, mk] of SHAPES) {
      test(`${name}${multi ? ' [multi-label graph]' : ''}`, () => {
        const want = toArray(mk(true), g);

        expect(tagNeqCount(mk(false), g, denseWeights)).toEqual(want);
        expect(tagNeqCount(mk(true), g, denseWeights)).toBeUndefined();
        expect(toArray(mk(false), g)).toEqual(want);
      });
    }
  }

  test('the self-loops matter here: dropping neq changes the count', () => {
    const g = build(false);
    const kept = toArray(t(V(), out('E'), as_('a'), both('E'), where(neq('a')), count()), g);
    const all = toArray(t(V(), out('E'), as_('a'), both('E'), count()), g);

    expect(kept).not.toEqual(all);
  });

  test('declines: eq, another tag, a two-tag where, no count', () => {
    const g = build(false);

    for (const plan of [
      t(V(), out('E'), as_('a'), in_('E'), where(eq('a')), count()),
      t(V(), out('E'), as_('a'), in_('E'), where(neq('b')), count()),
      t(V(), out('E'), as_('a'), in_('E'), as_('b'), where('b', neq('a')), count()),
      t(V(), out('E'), as_('a'), in_('E'), where(neq('a'))),
    ]) {
      expect(tagNeqCount(plan, g, denseWeights)).toBeUndefined();
    }
  });
});
