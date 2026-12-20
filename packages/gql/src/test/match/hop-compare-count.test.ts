import { describe, expect, test } from 'bun:test';

/**
 * Item 3138: `MATCH (a[:L])-[:T]->(z[:M]) WHERE a.k1 <op> z.k2 RETURN count(*)` over CSR number columns
 * (`detectHopCompareCount`), behind the second-ask CSR policy. ORACLE: the comparison wrapped as `(…) = TRUE`, which
 * the rung refuses, so `countShortcut`'s per-edge tally answers with the general predicate. The fixture has TIES (the
 * `<` / `<=` boundary), floats, negatives, NULL and absent values, self-loops, a two-type edge, and labels on both
 * ends. Each admitted case asserts the policy: the FIRST call on a fresh graph declines, the second answers.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string): ReturnType<typeof compileLinear> => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear);
};

const N = 28;

const build = (extra?: unknown): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = { m: (i % 5) - 2 };

    if (i % 9 === 4) {
      properties.n = null;
    } else if (i % 7 !== 3) {
      properties.n = i % 4 === 0 ? (i % 6) + 0.5 : i % 6;
    }

    if (extra !== undefined && i === 10) {
      properties.n = extra;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      let labels = ['E'];

      if (j === 2) {
        labels = i % 2 === 0 ? ['F'] : ['E', 'F'];
      }

      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 1 && i % 5 === 0 ? `v${i}` : `v${(i * 5 + j * 7 + 2) % N}`)!,
        labels,
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

const PATTERNS = ['(a)-[:E]->(z)', '(a:Q)-[:E]->(z)', '(a)<-[:F]-(z:Q)', '(a:P)-[:F]->(z:P)'];
// Item 3194: `=` and `<>` too (ties come from the integer `n` and `m` columns).
const WHERES = [
  'a.n < z.n',
  'a.n <= z.n',
  'z.n > a.n',
  'a.n >= z.m',
  'z.m <= a.n',
  'a.n = z.n',
  'z.m = a.n',
  'a.m <> z.n',
  'z.n <> a.m',
];

describe('one-hop start-vs-far comparison count (item 3138)', () => {
  for (const pattern of PATTERNS) {
    for (const where of WHERES) {
      const text = `MATCH ${pattern} WHERE ${where} RETURN count(*) AS c`;

      test(text, () => {
        const g = build();
        const slot = routes(text).chainStarCount;
        const want = query(g, `MATCH ${pattern} WHERE (${where}) = TRUE RETURN count(*) AS c`);

        // First ask in this topology generation: the CSR is not built, so the rung declines.
        expect(slot?.(g, {})).toBeUndefined();
        // Second ask: it answers, and agrees with the general predicate.
        expect(slot?.(g, {})).toEqual(want);
        expect(query(g, text)).toEqual(want);
      });
    }
  }

  test('item 3194: -0 equals 0 under =, and is not <> it (a targeted -0 to 0 edge)', () => {
    const h = new Graph();

    h.addVertex({ id: 'a', labels: ['P'], properties: { n: -0 } });
    h.addVertex({ id: 'z', labels: ['P'], properties: { n: 0 } });
    h.addVertex({ id: 'y', labels: ['P'], properties: { n: 1 } });

    for (const to of ['z', 'y']) {
      h.addEdge({
        id: `a${to}`,
        from: h.getVertexById('a')!,
        to: h.getVertexById(to)!,
        labels: ['E'],
        properties: {},
      });
    }

    for (const [where, c] of [
      ['a.n = z.n', 1],
      ['a.n <> z.n', 1],
    ] as const) {
      const text = `MATCH (a)-[:E]->(z) WHERE ${where} RETURN count(*) AS c`;
      const slot = routes(text).chainStarCount;

      slot?.(h, {});
      expect(slot?.(h, {}), where).toEqual([{ c }]);
      expect(query(h, `MATCH (a)-[:E]->(z) WHERE (${where}) = TRUE RETURN count(*) AS c`)).toEqual([
        { c },
      ]);
    }
  });

  test('a string or NaN value declines at run time; both routes agree', () => {
    for (const extra of ['x', Number.NaN, true]) {
      const g = build(extra);
      const text = 'MATCH (a)-[:E]->(z) WHERE a.n < z.n RETURN count(*) AS c';
      const slot = routes(text).chainStarCount;

      slot?.(g, {});
      expect(slot?.(g, {}), String(extra)).toBeUndefined();

      let got: unknown;
      let want: unknown;

      try {
        got = query(g, text);
      } catch (error) {
        got = String(error);
      }

      try {
        want = query(g, 'MATCH (a)-[:E]->(z) WHERE (a.n < z.n) = TRUE RETURN count(*) AS c');
      } catch (error) {
        want = String(error);
      }

      expect(got, String(extra)).toEqual(want);
    }
  });

  test('declined by the slot: a read relationship, LIMIT 0, a type alternation (two hops: item 2991)', () => {
    for (const text of [
      // A relationship variable the WHERE READS (an unused one is normalized away, so it is the anonymous form).
      'MATCH (a)-[r:E]->(z) WHERE a.n < z.n + r.w RETURN count(*) AS c',
      'MATCH (a)-[:E]->(z) WHERE a.n < z.n RETURN count(*) AS c LIMIT 0',
      'MATCH (a)-[:E|F]->(z) WHERE a.n < z.n RETURN count(*) AS c',
    ]) {
      const g = build();
      const slot = routes(text).chainStarCount;

      slot?.(g, {});
      expect(slot?.(g, {}), text).toBeUndefined();
    }
  });

  // Item 3206: the cross compare AND one-variable, non-raising conjuncts (per-vertex gates).
  for (const where of [
    'a.n < z.n AND z.m = 1',
    'a.m > 0 AND z.n >= a.n',
    'a.n <= z.n AND a.m <> 0 AND z.m IS NOT NULL',
    'z.n IS NULL AND a.n < z.m',
    'a.n = z.n AND z.m < 2 AND a.m >= -1',
    // A gate that is UNKNOWN (z.n null / absent) must drop the edge, as the general filter does.
    'a.m < z.m AND z.n > 2',
  ]) {
    const text = `MATCH (a:Q)-[:E]->(z) WHERE ${where} RETURN count(*) AS c`;

    test(`item 3206: ${text}`, () => {
      const g = build();
      const slot = routes(text).chainStarCount;
      const want = query(g, `MATCH (a:Q)-[:E]->(z) WHERE (${where}) = TRUE RETURN count(*) AS c`);

      expect(slot?.(g, {})).toBeUndefined();
      expect(slot?.(g, {})).toEqual(want);
      expect(query(g, text)).toEqual(want);
    });
  }

  test('item 3206: declined: a raising gate, a gate reading both ends, two cross compares', () => {
    for (const where of [
      'a.n < z.n AND z.m + 1 > 0',
      'a.n < z.n AND a.m = z.m',
      'a.n < z.n AND a.m < z.m',
    ]) {
      const g = build();
      const slot = routes(`MATCH (a)-[:E]->(z) WHERE ${where} RETURN count(*) AS c`).chainStarCount;

      slot?.(g, {});
      expect(slot?.(g, {}), where).toBeUndefined();
    }
  });
});
