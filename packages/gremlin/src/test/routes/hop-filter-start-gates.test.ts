/**
 * Item 3382: three walk rungs in `degree-where-count.ts` take vertex GATES on the starts (`gatedHops`): the walked
 * `where` / `filter` count (items 3016 / 3028), `degreeWhereReduce` (item 3084, a `values(k)` reducer after the
 * filter) and `hopFilterWalk` (item 3257, `not` / `and` / `or`). ORACLE: an `identity()` between the head and the gates,
 * which ends the gate parse so every rung declines and the generic per-traverser path runs.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { degreeWhereCount } from '../../executor/branch/degree-where-count.js';
import {
  V,
  and,
  count,
  eq,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  in_,
  lt,
  max,
  not,
  or,
  out,
  sum,
  toArray,
  traversal,
  values,
  where,
} from '../../index.js';

const LABELS: readonly string[][] = [['P', 'Q'], ['P', 'R'], ['P']];

const build = (): Graph => {
  const g = new Graph();
  const n = 45;

  for (let i = 0; i < n; i += 1) {
    const properties: Record<string, unknown> = { n: i * 3 - 40 };

    if (i % 5 !== 2) {
      properties.k = i % 7;
    }

    g.addVertex({ id: `v${i}`, labels: LABELS[i % 3], properties });
  }

  for (let i = 0; i < n; i += 1) {
    if (i % 9 === 8) {
      continue;
    }

    for (let j = 0; j <= i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${j === 2 && i % 4 === 0 ? i : (i * 7 + j * 11 + 3) % n}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const t = traversal;
const g = build();

const GATES: [string, () => unknown[]][] = [
  ['has(k, lt(3))', () => [has('k', lt(3))]],
  ['hasNot(k)', () => [hasNot('k')]],
  ['hasLabel(R)', () => [hasLabel('R')]],
  ['hasKey(k).has(n, lt(40))', () => [hasKey('k'), has('n', lt(40))]],
  ['not(has(k, lt(3)))', () => [not(t(has('k', lt(3))))]],
];

const TAILS: [string, () => unknown[]][] = [
  // The walked `where` count (items 3016 / 3028).
  [
    'out().where(out().has(k, 3)).count()',
    () => [out('E'), where(t(out('E'), has('k', 3))), count()],
  ],
  ['out().out().where(in()).count()', () => [out('E'), out('E'), where(t(in_('E'))), count()]],
  // `degreeWhereReduce` (item 3084).
  ['out().where(out()).values(n).sum()', () => [out('E'), where(t(out('E'))), values('n'), sum()]],
  [
    'in().where(out().has(k, 2)).values(n).max()',
    () => [in_('E'), where(t(out('E'), has('k', 2))), values('n'), max()],
  ],
  // `hopFilterWalk` (item 3257).
  ['out().not(out()).count()', () => [out('E'), not(t(out('E'))), count()]],
  ['out().and(out(), has(k)).count()', () => [out('E'), and(t(out('E')), t(has('k'))), count()]],
  [
    'out().or(in(), hasNot(k)).values(n).sum()',
    () => [out('E'), or(t(in_('E')), t(hasNot('k'))), values('n'), sum()],
  ],
];

describe('start gates in the walked where / not / and / or rungs (item 3382)', () => {
  for (const [head, headSteps] of [
    ['V()', () => [V()]],
    ['V().hasLabel(P)', () => [V(), hasLabel('P')]],
  ] as const) {
    for (const [gateName, gates] of GATES) {
      for (const [tailName, tail] of TAILS) {
        test(`${head}.${gateName}.${tailName}`, () => {
          const plan = t(
            ...(headSteps() as never[]),
            ...(gates() as never[]),
            ...(tail() as never[]),
          );
          const oracle = t(
            ...(headSteps() as never[]),
            identity(),
            ...(gates() as never[]),
            ...(tail() as never[]),
          );

          expect(degreeWhereCount(plan, g)).toBeDefined();
          expect(degreeWhereCount(oracle, g)).toBeUndefined();
          expect(JSON.stringify(degreeWhereCount(plan, g))).toBe(
            JSON.stringify(toArray(oracle, g)),
          );
        });
      }
    }
  }

  test('not vacuous: the gate changes each rung’s answer', () => {
    // A `max` can legitimately agree (the maximal reached vertex is also reached from a gated start); counts and sums
    // cannot on this fixture.
    for (const [, tail] of TAILS.filter(([name]) => !name.endsWith('max()'))) {
      expect(degreeWhereCount(t(V(), has('k', lt(3)), ...(tail() as never[])), g)).not.toEqual(
        degreeWhereCount(t(V(), ...(tail() as never[])), g),
      );
    }
  });

  test('the walkWeights fallback (a two-type edge, an untyped hop) takes the gates', () => {
    const mixed = build();

    mixed.addEdge({
      id: 'two-type',
      from: mixed.getVertexById('v1')!,
      to: mixed.getVertexById('v4')!,
      labels: ['E', 'F'],
      properties: {},
    });

    for (const tail of [
      () => [out(), where(t(out('E'))), count()],
      () => [out(), where(t(out('E'))), values('n'), sum()],
      () => [out(), not(t(out('E'))), count()],
    ]) {
      const plan = t(V(), has('k', lt(3)), ...(tail() as never[]));
      const oracle = t(V(), identity(), has('k', lt(3)), ...(tail() as never[]));

      expect(degreeWhereCount(plan, mixed)).toBeDefined();
      expect(degreeWhereCount(plan, mixed)).toEqual(toArray(oracle, mixed));
    }
  });

  test('an INDEXED start gate declines (the generic path seeks it), and answers the same', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    for (const tail of TAILS.map(([, x]) => x)) {
      const plan = t(V(), has('k', eq(3)), ...(tail() as never[]));

      expect(degreeWhereCount(plan, g)).toBeDefined();
      expect(degreeWhereCount(plan, indexed)).toBeUndefined();
      expect(JSON.stringify(toArray(plan, indexed))).toBe(JSON.stringify(toArray(plan, g)));
    }
  });
});
