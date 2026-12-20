// Item 3597: `hasNot(k…)` is a vertex filter in every rung that reads `asVertexFilter` / `collectVertexFilters`
// (two-hop and longer chain counts, the chain values walk, the start-filtered values walk, the choose and edge-filtered
// walks), tested by PRESENCE in the bag (`!hasSomeKey`), the generic `hasNot` step's own rule. ORACLE: an `identity()`
// right after the filters, which no rung admits, so the pipeline runs. The fixture has vertices missing the key, a stored
// null AND a stored `undefined` (both PRESENT to `hasNot`, which drops them: a rung that tested `value === undefined`
// would keep the stored `undefined` and disagree, and that reading is item 2916's open owner question, not this one's),
// two edge types and a self-loop.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { asVertexFilter } from '../../executor/routes/count-shortcut.js';
import {
  V,
  both,
  count,
  gt,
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

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  const properties: Record<string, unknown> = { n: i };

  if (i % 3 === 1) {
    properties.k = i;
  } else if (i % 7 === 0) {
    properties.k = null;
  } else if (i % 11 === 2) {
    properties.k = undefined;
  }

  if (i % 4 === 0) {
    properties.b = i;
  }

  g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let e = 0; e < 140; e += 1) {
  const from = e % 40;
  const to = e === 13 ? from : (e * 7 + 3 + Math.floor(e / 40)) % 40;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${to}`)!,
    labels: [e % 3 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

type Step = Parameters<typeof traversal>[number];

const CASES: [string, Step[], Step[]][] = [
  ['hasNot(k).out(E).out(E).count()', [hasNot('k')], [out('E'), out('E'), count()]],
  ['hasNot(k).in(E).out(F).count()', [hasNot('k')], [in_('E'), out('F'), count()]],
  [
    'hasNot(k).out(E).out(E).out(E).count()',
    [hasNot('k')],
    [out('E'), out('E'), out('E'), count()],
  ],
  ['hasNot(k).both(E).out(E).count()', [hasNot('k')], [both('E'), out('E'), count()]],
  [
    'hasLabel(Q).hasNot(k).out(E).out(E).count()',
    [hasLabel('Q'), hasNot('k')],
    [out('E'), out('E'), count()],
  ],
  ['hasNot(k, b).out(E).out(E).count()', [hasNot('k', 'b')], [out('E'), out('E'), count()]],
  [
    'hasNot(k).has(n, gt(5)).out(E).out(E).count()',
    [hasNot('k'), has('n', gt(5))],
    [out('E'), out('E'), count()],
  ],
  [
    'hasNot(k).out(E).out(E).values(n).sum()',
    [hasNot('k')],
    [out('E'), out('E'), values('n'), sum()],
  ],
  ['hasNot(k).out(E).values(n).sum()', [hasNot('k')], [out('E'), values('n'), sum()]],
];

describe('hasNot as a vertex filter in the fused rungs (item 3597)', () => {
  for (const [name, filters, tail] of CASES) {
    test(name, () => {
      const expected = toArray(traversal(V(), ...filters, identity(), ...tail), g);

      expect(toArray(traversal(V(), ...filters, ...tail), g)).toEqual(expected);
      expect(expected[0]).toBeGreaterThan(0);
    });
  }

  // Row-producing shapes (no reducer) reach the values walks that read `compileGates`. Rows compared as a multiset:
  // walk order is not contracted.
  for (const [name, filters, tail] of [
    ['hasNot(k).out(E).values(n)', [hasNot('k')], [out('E'), values('n')]],
    ['hasNot(k).out(E).out(E).values(n)', [hasNot('k')], [out('E'), out('E'), values('n')]],
    [
      'hasLabel(Q).hasNot(k, b).out(F).values(n)',
      [hasLabel('Q'), hasNot('k', 'b')],
      [out('F'), values('n')],
    ],
  ] as [string, Step[], Step[]][]) {
    test(name, () => {
      const sorted = (xs: unknown[]): unknown[] => [...xs].sort((x, y) => Number(x) - Number(y));
      const expected = sorted(toArray(traversal(V(), ...filters, identity(), ...tail), g));

      expect(sorted(toArray(traversal(V(), ...filters, ...tail), g))).toEqual(expected);
      expect(expected.length).toBeGreaterThan(0);
    });
  }

  test('not vacuous: the stored null is dropped by hasNot, a key written as undefined is absent and kept', () => {
    const kept = toArray(traversal(V(), hasNot('k'), values('n')), g);

    // n = 2's vertex was written `k: undefined`, which is ABSENT since item 3696 (owner ruling 2026-12-09).
    expect(kept).toContain(2);
    expect(kept).not.toContain(0);
    expect(kept).toContain(3);
  });

  test('the route: asVertexFilter admits hasNot with keys as itself, and nothing else new', () => {
    const [notK] = traversal(hasNot('k')).steps;
    const [notNone] = traversal(hasNot()).steps;
    const [ident] = traversal(identity()).steps;

    expect(asVertexFilter(notK) === notK).toBe(true);
    expect(asVertexFilter(notNone)).toBeUndefined();
    expect(asVertexFilter(ident)).toBeUndefined();
  });
});
