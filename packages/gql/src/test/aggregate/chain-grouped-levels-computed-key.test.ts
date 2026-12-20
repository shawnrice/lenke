/**
 * Item 2926 — `chainGroupedLevels` groups by a COMPUTED key on one chain node, not only a property:
 * `MATCH (a)-…->(z) RETURN a.n % 10 AS g, count(*)` from the walk counts instead of a per-path walk.
 *
 * ORACLE: the general path, forced by `WHERE (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)` (TRUE for every `a`; the level
 * rungs refuse any `WHERE`). Unordered results compare as MULTISETS (group order is walk order); an `ORDER BY`
 * on the key, unique per group, compares POSITIONALLY. Keys cover nulls (an absent `k`), booleans, strings and a
 * `CASE` that yields either the list `[1, 2]` or its look-alike string `'[n1,n2,]'`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const g = new Graph();
const M = 40;

for (let i = 0; i < M; i += 1) {
  const properties: Record<string, unknown> = { n: (i * 13) % 17, s: `s${i % 5}` };

  if (i % 3 !== 0) {
    properties.k = i % 4;
  }

  g.addVertex({ id: `v${i}`, labels: ['P'], properties });
}

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + d * 11) % M}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const CHAINS: [string, string][] = [
  ['2 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) '],
  ['3 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) '],
];
const GENERAL = 'WHERE (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) ';

type Row = Record<string, unknown>;

const run = (text: string): Row[] => query(g as never, text);
const bag = (rows: readonly Row[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();
const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

const KEYS = (v: string): string[] => [
  `${v}.n % 4`,
  `${v}.k + 1`,
  `${v}.n > 8`,
  `${v}.k IS NULL`,
  `toString(${v}.n % 3)`,
  `size(${v}.s) + ${v}.n % 2`,
  `coalesce(${v}.k, -1)`,
  `CASE WHEN ${v}.n % 2 = 0 THEN [1, 2] ELSE '[n1,n2,]' END`,
];

describe('chainGroupedLevels groups by a computed key on one chain node (item 2926)', () => {
  for (const [label, chain] of CHAINS) {
    for (const v of ['a', 'b', 'z']) {
      for (const key of KEYS(v)) {
        test(`${label}: RETURN ${key} AS g, count(*): takes the rung, multiset of the general path`, () => {
          const tail = `RETURN ${key} AS g, count(*) AS c`;

          expect(routes(chain + tail)).toContain('chainGroupedLevels');
          expect(bag(run(chain + tail))).toStrictEqual(bag(run(chain + GENERAL + tail)));
        });
      }
    }

    for (const tail of [
      'RETURN a.n % 4 AS g, count(*) AS c ORDER BY g DESC',
      'RETURN z.n % 5 AS g, count(*) AS c ORDER BY g SKIP 1 LIMIT 3',
      'RETURN toString(a.n % 3) AS g, count(*) AS c ORDER BY g',
    ]) {
      test(`${label}: ${tail}: positionally the general path`, () => {
        expect(routes(chain + tail)).toContain('chainGroupedLevels');
        expect(run(chain + tail)).toStrictEqual(run(chain + GENERAL + tail));
      });
    }

    test(`${label}: LET g = a.n % 4 … GROUP BY g: multiset of the general path`, () => {
      const fused = `${chain}LET g = a.n % 4 RETURN g, count(*) AS c GROUP BY g`;
      const general = `${chain}${GENERAL}LET g = a.n % 4 RETURN g, count(*) AS c GROUP BY g`;

      expect(routes(fused)).toContain('chainGroupedLevels');
      expect(bag(run(fused))).toStrictEqual(bag(run(general)));
    });
  }

  test('not vacuous: the CASE key yields BOTH the list and its look-alike string, as separate groups', () => {
    const rows = run(
      `${CHAINS[1][1]}RETURN CASE WHEN a.n % 2 = 0 THEN [1, 2] ELSE '[n1,n2,]' END AS g, count(*) AS c`,
    );

    expect(rows).toHaveLength(2);
    expect(rows.some((r) => Array.isArray(r.g))).toBe(true);
    expect(rows.some((r) => r.g === '[n1,n2,]')).toBe(true);
  });

  test('a key reading two chain nodes still declines this rung', () => {
    expect(routes(`${CHAINS[1][1]}RETURN a.n + z.n AS g, count(*) AS c`)).not.toContain(
      'chainGroupedLevels',
    );
  });
});
