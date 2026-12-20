/**
 * Item 3059 — a trailing `outE(L)` / `inE(L)` / `bothE(L)` directly before `count()` counts as `out(L)` / `in(L)` /
 * `both(L)`: one per qualifying edge either way. `out().inE().count()` read 1682 ms against `in().out().count()`'s ~0
 * at 200,000 vertices. The ORACLE puts an `identity()` between the edge step and the count, which the fold does not
 * match. The fixture has SELF-LOOPS (counted twice by `bothE` and `both` alike), PARALLEL edges and two edge types.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  both,
  bothE,
  count,
  effectivePlan,
  has,
  hasLabel,
  identity,
  inE,
  in_,
  out,
  outE,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();
const M = 24;

for (let i = 0; i < M; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { k: i % 4 } });
}

let e = 0;
const edge = (from: number, to: number, label: string): void => {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${to}`)!,
    labels: [label],
    properties: { w: e % 3 },
  });
  e += 1;
};

for (let i = 0; i < M; i += 1) {
  edge(i, (i * 5 + 1) % M, 'E');
  edge(i, (i * 7 + 2) % M, i % 2 === 0 ? 'E' : 'F');
}

edge(4, 4, 'E');
edge(9, 9, 'F');
edge(1, 2, 'E');
edge(1, 2, 'E');

const n = (t: ReturnType<typeof traversal>): unknown => toArray(t, g);

describe('a trailing edge step under count() counts as its vertex step (item 3059)', () => {
  const edges = [
    ['outE(E)', () => outE('E')],
    ['inE(E)', () => inE('E')],
    ['bothE(E)', () => bothE('E')],
    ['outE()', () => outE()],
    ['bothE()', () => bothE()],
    ['inE(F)', () => inE('F')],
  ] as const;
  const heads = [
    ['V()', () => [V()]],
    ['V().out(E)', () => [V(), out('E')]],
    ['V().hasLabel(Q).in(E)', () => [V(), hasLabel('Q'), in_('E')]],
    ['V().both(E).has(k,1)', () => [V(), both('E'), has('k', 1)]],
  ] as const;

  for (const [hn, head] of heads) {
    for (const [en, step] of edges) {
      test(`${hn}.${en}.count()`, () => {
        expect(n(traversal(...head(), step(), count()))).toEqual(
          n(traversal(...head(), step(), identity(), count())),
        );
      });
    }
  }

  test('the plan: only a DIRECTLY trailing edge step is rewritten', () => {
    const kinds = (t: ReturnType<typeof traversal>): string[] =>
      effectivePlan(t, g, false).steps.map((s) => s.kind);

    expect(kinds(traversal(V(), out('E'), inE('E'), count()))).toEqual(['V', 'out', 'in', 'count']);
    // A step between could read the EDGE: the edge step must stay.
    expect(kinds(traversal(V(), outE('E'), values('w'), count()))).toContain('outE');
    expect(kinds(traversal(V(), outE('E'), has('w', 1), count()))).toContain('outE');
    // And only under a COUNT: an edge step that ENDS the plan feeds its EDGES onward (here to an edge property read,
    // which a vertex would not carry).
    expect(kinds(traversal(V(), out('E'), outE('E'), values('w')))).toContain('outE');
    expect(
      (n(traversal(V(), out('E'), outE('E'), values('w'))) as unknown[]).length,
    ).toBeGreaterThan(0);
  });

  test('not vacuous: the counts differ by edge type and include the self-loops', () => {
    expect(n(traversal(V(), bothE('E'), count()))).not.toEqual(
      n(traversal(V(), bothE('F'), count())),
    );
    expect(n(traversal(V(), bothE(), count()))).toEqual([2 * (2 * M + 4)]);
  });
});
