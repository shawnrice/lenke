/**
 * Item 3376: `zeroHopWhereCount`'s filter chain takes a bare vertex GATE (`has`, `hasKey`, `hasNot`, `hasLabel`,
 * `not(<gates>)`) beside its `where` / `not` / `and` / `or` filters, unless an index can seek the gate. ORACLE: an
 * `identity()` in the chain, which no filter test reads, so the rung declines and the generic path runs.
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
  hasLabel,
  hasNot,
  identity,
  in_,
  lt,
  not,
  or,
  out,
  toArray,
  traversal,
  where,
} from '../../index.js';

const LABELS: readonly string[][] = [['P', 'Q'], ['P', 'R'], ['P']];

const build = (): Graph => {
  const g = new Graph();
  const n = 48;

  for (let i = 0; i < n; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 6;
    }

    g.addVertex({ id: `v${i}`, labels: LABELS[i % 3], properties });
  }

  for (let i = 0; i < n; i += 1) {
    if (i % 7 === 6) {
      continue;
    }

    for (let j = 0; j <= i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 3) % n}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const t = traversal;
const g = build();

const CHAINS: [string, (oracle: boolean) => unknown[]][] = [
  [
    'has(k, lt(3)).where(out().out().has(k, 2))',
    (o) => [...(o ? [identity()] : []), has('k', lt(3)), where(t(out('E'), out('E'), has('k', 2)))],
  ],
  ['hasNot(k).where(out())', (o) => [...(o ? [identity()] : []), hasNot('k'), where(t(out('E')))]],
  [
    'where(in()).hasLabel(R)',
    (o) => [where(t(in_('E'))), ...(o ? [identity()] : []), hasLabel('R')],
  ],
  [
    'has(n, lt(30)).not(out().has(k, 1))',
    (o) => [...(o ? [identity()] : []), has('n', lt(30)), not(t(out('E'), has('k', 1)))],
  ],
  [
    'not(has(k)).and(out(), in())',
    (o) => [...(o ? [identity()] : []), not(t(has('k'))), and(t(out('E')), t(in_('E')))],
  ],
  [
    'has(k, lt(4)).or(out().has(k, 0), hasLabel(Q))',
    (o) => [
      ...(o ? [identity()] : []),
      has('k', lt(4)),
      or(t(out('E'), has('k', 0)), t(hasLabel('Q'))),
    ],
  ],
];

describe('a vertex gate beside a where / not / and / or filter (item 3376)', () => {
  for (const [head, headSteps] of [
    ['V()', () => [V()]],
    ['V().hasLabel(P)', () => [V(), hasLabel('P')]],
  ] as const) {
    for (const [name, chain] of CHAINS) {
      test(`${head}.${name}.count()`, () => {
        const plan = t(...(headSteps() as never[]), ...(chain(false) as never[]), count());
        const oracle = t(...(headSteps() as never[]), ...(chain(true) as never[]), count());

        expect(degreeWhereCount(plan, g)).toBeDefined();
        expect(degreeWhereCount(oracle, g)).toBeUndefined();
        expect(toArray(plan, g)).toEqual(toArray(oracle, g));
      });
    }
  }

  test('not vacuous: the gate changes the count', () => {
    const gated = t(V(), has('k', lt(3)), where(t(out('E'))), count());
    const ungated = t(V(), where(t(out('E'))), count());

    expect(degreeWhereCount(gated, g)).not.toEqual(degreeWhereCount(ungated, g));
  });

  test('an INDEXED gate declines (the generic path seeks it)', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    const plan = t(V(), has('k', eq(3)), where(t(out('E'))), count());

    expect(degreeWhereCount(plan, g)).toBeDefined();
    expect(degreeWhereCount(plan, indexed)).toBeUndefined();
    expect(toArray(plan, indexed)).toEqual(toArray(plan, g));
  });
});
