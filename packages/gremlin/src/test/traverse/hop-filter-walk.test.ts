/**
 * Item 3257: `<hops>.not|and|or(<per-vertex tests>)` then `count()` or `values(k).<reducer>()`, as a walk weighted by
 * the filter's tests; and an `and` / `or` branch of plain vertex filters (`hasKey`, `hasLabel`, …). ORACLE: an
 * `identity()` after the hops (not a hop, so the route declines and the generic pipeline runs). The fixture has
 * vertices with no out-edges, missing keys, a second label and parallel edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { degreeWhereCount } from '../../executor/branch/degree-where-count.js';
import {
  V,
  and,
  count,
  has,
  hasLabel,
  hasNot,
  identity,
  in_,
  max,
  not,
  or,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const props: Record<string, unknown> = { n: i };

    if (i % 3 !== 0) {
      props.k = i % 2;
    }

    g.addVertex({ id: `v${i}`, labels: i % 4 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  for (let i = 0; i < 40; i += 1) {
    // i % 5 === 0 has no out-edges; the rest have 1-3, one of them parallel.
    for (let j = 0; j < i % 5 && j < 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${j === 2 ? (i * 7 + 1) % 40 : (i * 7 + j * 11 + 1) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().not(out()).count()',
    (o) => traversal(V(), out('E'), ...id(o), not(traversal(out('E'))), count()),
  ],
  [
    'out().out().not(in()).count()',
    (o) => traversal(V(), out('E'), out('E'), ...id(o), not(traversal(in_('E'))), count()),
  ],
  [
    'out().not(out()).values(n).sum()',
    (o) => traversal(V(), out('E'), ...id(o), not(traversal(out('E'))), values('n'), sum()),
  ],
  [
    'out().and(out(), has(k)).count()',
    (o) =>
      traversal(V(), out('E'), ...id(o), and(traversal(out('E')), traversal(has('k'))), count()),
  ],
  [
    'out().and(out(), hasLabel(Q)).values(n).max()',
    (o) =>
      traversal(
        V(),
        out('E'),
        ...id(o),
        and(traversal(out('E')), traversal(hasLabel('Q'))),
        values('n'),
        max(),
      ),
  ],
  [
    'out().or(out(), hasNot(k)).count()',
    (o) =>
      traversal(V(), out('E'), ...id(o), or(traversal(out('E')), traversal(hasNot('k'))), count()),
  ],
  [
    'out().or(out(), has(k, 1).hasLabel(Q)).count() (a two-filter branch)',
    (o) =>
      traversal(
        V(),
        out('E'),
        ...id(o),
        or(traversal(out('E')), traversal(has('k', 1), hasLabel('Q'))),
        count(),
      ),
  ],
  [
    'out().not(out().has(k, 1)).count()',
    (o) => traversal(V(), out('E'), ...id(o), not(traversal(out('E'), has('k', 1))), count()),
  ],
];

describe('a hop walk filtered by not / and / or (item 3257)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(degreeWhereCount(plan, g)).toBeDefined();
      expect(degreeWhereCount(oracle, g)).toBeUndefined();
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('the not filter is not vacuous here: it keeps some walks and drops others', () => {
    const all = toArray(traversal(V(), out('E'), count()), g)[0] as number;
    const kept = toArray(
      traversal(V(), out('E'), not(traversal(out('E'))), count()),
      g,
    )[0] as number;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(all);
  });
});
