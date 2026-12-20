/**
 * Item 3481: `where(<hop>.<gates>)` and `not(<hop>.<gates>)` as VERTEX GATES (`vertexGateOf`'s `hopGateOf`), and a
 * start-gated-only chain count on item 3292's dense walk (`gatedWalkCount`) when a start gate is one the plain chain
 * routes cannot parse. ORACLE: the same traversal with an `identity()` inside the gate's sub-plan (not a gate, so
 * every walk rung declines and the generic pipeline answers). The fixture has dead ends, a self-loop, parallel edges,
 * a second label, and missing keys. The GATE is also pinned directly against the adjacency.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { vertexGateOf } from '../../executor/branch/vertex-gate.js';
import {
  V,
  both,
  count,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  lt,
  not,
  out,
  toArray,
  traversal,
  where,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 7 === 4 ? {} : { k: i % 4 },
  });
}

let e = 0;
const edge = (a: number, b: number, label: string): void => {
  e += 1;
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${a}`)!,
    to: g.getVertexById(`v${b}`)!,
    labels: [label],
    properties: {},
  });
};

// v24..v29 have no out-edges.
for (let i = 0; i < 24; i += 1) {
  edge(i, (i * 5 + 1) % 30, 'E');
  edge(i, (i * 7 + 2) % 30, i % 4 === 0 ? 'F' : 'E');
}

edge(3, 3, 'E');
edge(5, 9, 'E');
edge(5, 9, 'E');

type Mk = (o: boolean) => ReturnType<typeof traversal>;
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  // Item 3482: TWO gates after a single-label hop, which the fast path must apply both of.
  [
    'where(out(E).has(k, gt(0)).has(k, lt(3))).out().count()',
    (o) =>
      traversal(
        V(),
        where(traversal(out('E'), ...gap(o), has('k', gt(0)), has('k', lt(3)))),
        out('E'),
        count(),
      ),
  ],
  [
    'hasLabel(Q).where(out().has(k, 3)).out().out().count()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        where(traversal(out('E'), ...gap(o), has('k', 3))),
        out('E'),
        out('E'),
        count(),
      ),
  ],
  [
    'not(out().has(k, 3)).out().count()',
    (o) => traversal(V(), not(traversal(out('E'), ...gap(o), has('k', 3))), out('E'), count()),
  ],
  [
    'where(in(F)).both().out().count()',
    (o) => traversal(V(), where(traversal(in_('F'), ...gap(o))), both('E'), out('E'), count()),
  ],
  [
    'not(both().hasLabel(Q)).in().count()',
    (o) => traversal(V(), not(traversal(both('E'), ...gap(o), hasLabel('Q'))), in_('E'), count()),
  ],
  [
    'where(out().has(k, gt(1))).out(E, F).out().count() (an unlabelled-ish union hop)',
    (o) =>
      traversal(
        V(),
        where(traversal(out(), ...gap(o), has('k', gt(1)))),
        out('E', 'F'),
        out('E'),
        count(),
      ),
  ],
];

describe('where / not over a hop as vertex gates (item 3481)', () => {
  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const want = toArray(mk(true), g);

      expect(want[0]).toBeGreaterThan(0);
      expect(toArray(mk(false), g)).toEqual(want);
    });
  }

  test('the gate pin: where(out(E).has(k, 3)) and not(…) against the adjacency', () => {
    const plan = traversal(out('E'), has('k', 3));
    const yes = vertexGateOf(where(plan)({ steps: [] } as never).steps[0]);
    const no = vertexGateOf(not(plan)({ steps: [] } as never).steps[0]);
    let passing = 0;
    let total = 0;

    for (const v of g.vertices) {
      const want = [...(v.adjFrom?.get('E') ?? [])].some((x) => x.to.properties.k === 3);

      expect(`${v.id} ${yes!(v)} ${no!(v)}`).toBe(`${v.id} ${want} ${!want}`);
      passing += want ? 1 : 0;
      total += 1;
    }

    // Not vacuous: some vertices pass and some do not.
    expect(passing > 0 && passing < total).toBe(true);
  });
});
