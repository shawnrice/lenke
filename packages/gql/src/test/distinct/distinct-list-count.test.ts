import { describe, expect, test } from 'bun:test';

/**
 * Item 3026: `RETURN count(DISTINCT [e1, …, en])` normalizes to `WITH DISTINCT e1, …, en RETURN count(*)`. ORACLE:
 * `count(DISTINCT [e1, …, en] || [])` — the SAME list value, built by concatenation (`||`; GQL's `+` is arithmetic), which the pass does not rewrite
 * (it needs a list LITERAL), so the general aggregate answers. Rows compared WITH column names.
 */
import { Graph } from '@lenke/core';

import { normalizeDistinctListCount } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i % 5 };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    if (i === 13) {
      properties.k = '1';
    }

    if (i === 17) {
      properties.k = [1, null];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < 26; i += 1) {
    for (const to of [(i * 7 + 3) % 30, (i * i + 5) % 30]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

// VALUES only: the oracle spelling `[..] || []` is a different source text, so an unaliased item's
// column NAME differs by construction (owner ruling Q4, item 3712).
const run = (g: Graph, text: string): string =>
  JSON.stringify([...query(g, text)].map((r) => Object.values(r)));

describe('count(DISTINCT [..]) is the WITH DISTINCT spelling (item 3026)', () => {
  const g = build();

  for (const [source, list] of [
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P)', '[a.k, z.k]'],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P)', '[z.n, a.n]'],
    ['MATCH (a:P)-[:E]->(z)', '[a.k, z.k]'],
    ['MATCH (a)-[:E]->(b)-[:E]->(c)-[:E]->(z:Q)', '[a.k, z.k]'],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P)', '[a, z]'],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P)', '[a.k]'],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P)', '[a.k, b.k, z.k]'],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P)', '[[a.k, 1], z.n]'],
    ['FOR x IN [1, 2, 2, null, 3, null] FOR y IN [1, 1, 2]', '[x, y]'],
  ] as const) {
    for (const ret of ['AS c', '']) {
      const text = `${source} RETURN count(DISTINCT ${list}) ${ret}`;

      test(text, () => {
        expect(run(g, text)).toBe(run(g, text.replace(`${list})`, `${list} || [])`)));
      });
    }
  }

  test('the pass: rewrites the sole unsorted item; leaves other shapes alone', () => {
    const clausesOf = (q: string) => {
      const parsed = parse(q) as { parts?: { clauses: unknown[] }[]; clauses?: unknown[] };

      return (parsed.parts === undefined ? parsed.clauses : parsed.parts[0].clauses) as never;
    };
    const kinds = (q: string) =>
      (normalizeDistinctListCount(clausesOf(q)) as { kind: string }[]).map((c) => c.kind).join(',');

    expect(kinds('MATCH (a)-[:E]->(z) RETURN count(DISTINCT [a.k, z.k]) AS c')).toBe(
      'match,with,return',
    );

    for (const q of [
      'MATCH (a)-[:E]->(z) RETURN count(DISTINCT [a.k, z.k]) AS c, count(*) AS d',
      'MATCH (a)-[:E]->(z) RETURN count([a.k, z.k]) AS c',
      'MATCH (a)-[:E]->(z) RETURN count(DISTINCT [a.k, z.k] || []) AS c',
      'MATCH (a)-[:E]->(z) RETURN count(DISTINCT [a.k, z.k]) AS c ORDER BY c LIMIT 0',
      // ORDER BY alone (one row, so it cannot change the answer): the pass's admission is pinned, not its effect.
      'MATCH (a)-[:E]->(z) RETURN count(DISTINCT [a.k, z.k]) AS c ORDER BY c',
    ]) {
      expect(`${q} ${kinds(q)}`).toBe(`${q} match,return`);
    }
  });
});
