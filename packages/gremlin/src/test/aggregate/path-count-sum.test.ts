/**
 * Item 3488: `V()[.hasLabel(L)].<vertex hops>.path()[.by(…)].count(local).sum()` as `(hops + 1) · <chain>.count()`
 * (`pathCountSumSplit`). ORACLE: an `identity()` before `path()` (not a vertex hop, so the split declines and the
 * generic pipeline builds every path). The fixture has a vertex WITHOUT the `by` key (a `null` in the path, not a
 * dropped element), dead ends and a self-loop. An empty chain must decline and answer the generic `[null]`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { pathCountSumSplit } from '../../executor/order/skip-count.js';
import {
  Scope,
  T,
  V,
  both,
  count,
  hasLabel,
  identity,
  in_,
  out,
  path,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 24; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 5 === 2 ? {} : { n: i },
  });
}

for (let i = 0; i < 20; i += 1) {
  g.addEdge({
    id: `e${i}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 3) % 24}`)!,
    labels: ['E'],
    properties: {},
  });
}

g.addEdge({
  id: 'loop',
  from: g.getVertexById('v3')!,
  to: g.getVertexById('v3')!,
  labels: ['E'],
  properties: {},
});

type Mk = (o: boolean) => ReturnType<typeof traversal>;
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().out().path().count(local).sum()',
    (o) => traversal(V(), out('E'), out('E'), ...gap(o), path(), count(Scope.local), sum()),
  ],
  [
    'hasLabel(Q).out().path().by(n).count(local).sum() (a missing key is a null)',
    (o) =>
      traversal(V(), hasLabel('Q'), out('E'), ...gap(o), path().by('n'), count(Scope.local), sum()),
  ],
  [
    'in().both().out().path().by(n).by(T.id).count(local).sum()',
    (o) =>
      traversal(
        V(),
        in_('E'),
        both('E'),
        out('E'),
        ...gap(o),
        path().by('n').by(T.id),
        count(Scope.local),
        sum(),
      ),
  ],
];

describe('a vertex-hop path counted locally and summed (item 3488)', () => {
  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(pathCountSumSplit(mk(false), run, g)).toBeDefined();
      expect(pathCountSumSplit(mk(true), run, g)).toBeUndefined();

      const want = toArray(mk(true), g);

      expect(want[0]).toBeGreaterThan(0);
      expect(toArray(mk(false), g)).toEqual(want);
    });
  }

  test('a TRAVERSAL by declines: it can RAISE on an element, which the split would hide', () => {
    // An empty traversal `by` leaves the count alone (it measured equal), but a traversal can evaluate anything per
    // element, an error included, and the generic pipeline must be the one to raise it.
    const plan = traversal(
      V(),
      out('E'),
      path().by(traversal(out('E'), values('n'))),
      count(Scope.local),
      sum(),
    );

    expect(pathCountSumSplit(plan, run, g)).toBeUndefined();
  });

  test('an empty chain declines and answers the generic null', () => {
    const empty = traversal(V(), hasLabel('Z'), out('E'), path(), count(Scope.local), sum());

    expect(pathCountSumSplit(empty, run, g)).toBeUndefined();
    expect(toArray(empty, g)).toEqual(
      toArray(
        traversal(V(), hasLabel('Z'), out('E'), identity(), path(), count(Scope.local), sum()),
        g,
      ),
    );
  });
});
