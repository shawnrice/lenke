/**
 * Item 3284: `<vertex hops>.properties([k…]).count()` / `.values([k…]).count()` as walk weights times each reached
 * vertex's owned-property count. ORACLE: an `identity()` after the hops (the route declines). The ROUTE's own value is
 * compared, and the full run. The fixture has stored nulls, list values, vertices with no properties, and (second
 * graph) a two-label edge so the per-vertex `walkWeights` fallback runs for an unlabeled hop.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { denseWeights } from '../../executor/branch/degree-where-count.js';
import { propertyCountWalk } from '../../executor/traverse/property-count-walk.js';
import {
  V,
  count,
  hasLabel,
  identity,
  out,
  properties,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (multi: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 4 !== 0) {
      props.n = i;
    }

    // On vertices the hops REACH (a target is never 1 mod 3 here, so 1 mod 3 left the null untested).
    if (i % 3 === 2) {
      props.k = null;
    }

    if (i % 5 === 2) {
      props.s = [i, i];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  let e = 0;

  for (let i = 0; i < 24; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 1) % 24}`)!,
        labels: multi && e === 3 ? ['E', 'F'] : ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().values(k).count() (k is a stored NULL on a third of the vertices)',
    (o) => t(V(), out('E'), ...id(o), values('k'), count()),
  ],
  ['out().properties().count()', (o) => t(V(), out('E'), ...id(o), properties(), count())],
  ['out().values().count()', (o) => t(V(), out('E'), ...id(o), values(), count())],
  [
    'out().out().properties(n, k).count() (a null k counts)',
    (o) => t(V(), out('E'), out('E'), ...id(o), properties('n', 'k'), count()),
  ],
  [
    'hasLabel(Q).out().values(s, missing).count()',
    (o) => t(V(), hasLabel('Q'), out('E'), ...id(o), values('s', 'missing'), count()),
  ],
  [
    'out().properties().count() (unlabeled hop)',
    (o) => t(V(), out(), ...id(o), properties(), count()),
  ],
];

describe('a property count after hops, walk-weighted (item 3284)', () => {
  for (const multi of [false, true]) {
    const g = build(multi);

    for (const [name, mk] of SHAPES) {
      test(`${name}${multi ? ' [multi-label graph]' : ''}`, () => {
        const want = toArray(mk(true), g);

        expect(propertyCountWalk(mk(false), g, denseWeights)).toEqual(want);
        expect(propertyCountWalk(mk(true), g, denseWeights)).toBeUndefined();
        expect(toArray(mk(false), g)).toEqual(want);
      });
    }
  }

  test('not vacuous: stored-null k values are reached and counted', () => {
    const g = build(false);
    const [n] = toArray(t(V(), out('E'), values('k'), count()), g) as number[];

    expect(n).toBeGreaterThan(0);
  });

  test('declines: a prototype key, zero hops', () => {
    const g = build(false);

    for (const plan of [
      t(V(), out('E'), values('toString'), count()),
      t(V(), properties(), count()),
    ]) {
      expect(propertyCountWalk(plan, g, denseWeights)).toBeUndefined();
    }
  });
});
