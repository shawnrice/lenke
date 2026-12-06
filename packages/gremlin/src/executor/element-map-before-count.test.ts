/**
 * Item 3220: a bare `valueMap` / `elementMap` / `propertyMap` right before a global `count()` is removed over an
 * ELEMENT frontier (`normalizeElementMapBeforeCount`). ORACLE: an `identity()` between the map and the count, which
 * keeps the map step. A map step SKIPS a non-element, so a frontier of plain values must not fold.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  E,
  Scope,
  T,
  V,
  count,
  elementMap,
  has,
  hasLabel,
  identity,
  inV,
  max,
  mean,
  min,
  normalizePlanForRun,
  out,
  outE,
  path,
  project,
  propertyMap,
  sum,
  toArray,
  traversal,
  valueMap,
  values,
} from '../index.js';
import { normalizeElementMapBeforeCount } from './index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['Q'] : ['P'],
      properties: i % 4 === 0 ? {} : { k: i % 2, n: i },
    });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j + 2) % 30}`)!,
        labels: ['E'],
        properties: j === 0 ? {} : { w: j },
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  ['V().valueMap().count()', (o) => traversal(V(), valueMap(), ...id(o), count())],
  [
    'V().out().elementMap().count()',
    (o) => traversal(V(), out('E'), elementMap(), ...id(o), count()),
  ],
  [
    'V().outE().elementMap().count() (edges)',
    (o) => traversal(V(), outE('E'), elementMap(), ...id(o), count()),
  ],
  [
    'V().outE().inV().propertyMap(k).count()',
    (o) => traversal(V(), outE('E'), inV(), propertyMap('k'), ...id(o), count()),
  ],
  [
    'hasLabel(Q).valueMap(true, n).count()',
    (o) => traversal(V(), hasLabel('Q'), valueMap(true, 'n'), ...id(o), count()),
  ],
  [
    'V().has(k, 1).out().elementMap(nope).count()',
    (o) => traversal(V(), has('k', 1), out('E'), elementMap('nope'), ...id(o), count()),
  ],
  [
    'out().project(a).by(n).count() (item 3222; some lack n)',
    (o) => traversal(V(), out('E'), project('a').by('n'), ...id(o), count()),
  ],
  [
    'outE().project(a, b, c).by(T.label).by(T.id).by(w).count() (edges)',
    (o) =>
      traversal(
        V(),
        outE('E'),
        project('a', 'b', 'c').by(T.label).by(T.id).by('w'),
        ...id(o),
        count(),
      ),
  ],
  [
    'V().project(a, b).by().by(k).count()',
    (o) => traversal(V(), project('a', 'b').by().by('k'), ...id(o), count()),
  ],
  ['E().elementMap().count() (item 3224)', (o) => traversal(E(), elementMap(), ...id(o), count())],
  [
    'E().has(w, 2).project(a).by(w).count()',
    (o) => traversal(E(), has('w', 2), project('a').by('w'), ...id(o), count()),
  ],
  [
    'E().inV().valueMap(n).count() (edges to vertices)',
    (o) => traversal(E(), inV(), valueMap('n'), ...id(o), count()),
  ],
];

describe('a map step before a global count is removed over elements (item 3220)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);

      expect(normalizeElementMapBeforeCount(plan)).not.toBe(plan);
      const oracle = mk(true);

      expect(normalizeElementMapBeforeCount(oracle)).toBe(oracle);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('NOT folded: a frontier of VALUES (the plan is refused, and folding would hide that)', () => {
    const plan = traversal(V(), values('n'), valueMap(), count());

    expect(normalizeElementMapBeforeCount(plan)).toBe(plan);
    expect(() => toArray(plan, g)).toThrow('frontier is a projected scalar');
  });

  test('NOT folded: a project with a NON-DEGREE traversal by (item 3222)', () => {
    const plan = traversal(V(), project('a').by(traversal(values('n'))), count());

    expect(normalizeElementMapBeforeCount(plan)).toBe(plan);
  });

  test('item 3254: a DEGREE-count by on an EDGE frontier is NOT folded (conservative: unproven there)', () => {
    const plan = traversal(V(), outE('E'), project('d').by(traversal(out('E'), count())), count());

    expect(normalizeElementMapBeforeCount(plan)).toBe(plan);
    // Probed: `out()` on an EDGE inside a `by` yields nothing (a count of 0) rather than raising, so admitting it
    // would likely be exact too; it stays refused until a test pins that.
    expect(toArray(plan, g)).toHaveLength(1);
  });

  test('item 3254: a DEGREE-count by on a VERTEX frontier folds, and answers as the oracle', () => {
    const plan = traversal(V(), out('E'), project('d').by(traversal(out('E'), count())), count());
    const oracle = traversal(
      V(),
      out('E'),
      project('d').by(traversal(out('E'), count())),
      identity(),
      count(),
    );

    expect(normalizeElementMapBeforeCount(plan)).not.toBe(plan);
    expect(toArray(plan, g)).toEqual(toArray(oracle, g));
  });

  test('item 3342: a hop-chain max / min `by` on a VERTEX frontier folds, and answers as the oracle', () => {
    for (const [name, by] of [
      ['max', () => traversal(out('E'), values('n'), max())],
      ['min', () => traversal(out('E'), out('E'), values('k'), min())],
    ] as const) {
      const plan = traversal(
        V(),
        hasLabel('Q'),
        project('d', 'm')
          .by(traversal(out('E'), count()))
          .by(by()),
        count(),
      );
      const oracle = traversal(
        V(),
        hasLabel('Q'),
        project('d', 'm')
          .by(traversal(out('E'), count()))
          .by(by()),
        identity(),
        count(),
      );

      expect(`${name} ${normalizeElementMapBeforeCount(plan) === plan}`).toBe(`${name} false`);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    }
  });

  test('item 3342: NOT folded: a sum / mean by (a string raises), an extremum over two keys, on an EDGE frontier', () => {
    for (const [i, plan] of [
      traversal(V(), project('s').by(traversal(out('E'), values('n'), sum())), count()),
      traversal(V(), project('s').by(traversal(out('E'), values('n'), mean())), count()),
      traversal(V(), project('m').by(traversal(out('E'), values('n', 'k'), max())), count()),
      traversal(V(), outE('E'), project('m').by(traversal(out('E'), values('n'), max())), count()),
      traversal(V(), project('m').by(traversal(values('n'), max())), count()),
    ].entries()) {
      expect(`${i} ${normalizeElementMapBeforeCount(plan) === plan}`).toBe(`${i} true`);
    }
  });

  test('NOT folded: a vertex hop on an E() frontier (it faults, and folding would hide that)', () => {
    const plan = traversal(E(), out('E'), elementMap(), count());

    expect(normalizeElementMapBeforeCount(plan)).toBe(plan);
  });

  test('NOT folded: a LOCAL count, and a path-reading plan', () => {
    const local = traversal(V(), out('E'), elementMap(), count(Scope.local));
    const withPath = traversal(V(), out('E'), elementMap(), count(), path());

    expect(normalizeElementMapBeforeCount(local)).toBe(local);
    expect(normalizePlanForRun(withPath).steps.some((s) => s.kind === 'elementMap')).toBe(true);
  });
});
