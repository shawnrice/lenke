import { describe, expect, test } from 'bun:test';

/**
 * Item 3654: a SORTED PAGE `WITH` of bare variables and property reads (`MATCH (a:Q) WITH a ORDER BY a.n DESC LIMIT 5
 * MATCH (a)-[:E]->(b) …`) is answered by the prefix rung (`withPrefixOf`'s `sortedPageOf`), as `MATCH … RETURN <items>
 * ORDER BY … LIMIT …`. ORACLE: the same query with `, abs(1) AS one` in the `WITH`, a computed item `sortedPageOf`
 * refuses, so the general loop answers. The fixture has heavy TIES on the sort key and NULLs, and the pages cut tie
 * groups, so WHICH tied vertices survive the page is compared too (by id, as a multiset). The route is pinned on
 * `compileLinear(...).withPrefix`.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();

for (let i = 0; i < 48; i += 1) {
  const properties: Record<string, unknown> = { k: i % 3, id: i };

  if (i % 7 !== 2) {
    properties.n = (i * 5) % 6;
  }

  g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let e = 0; e < 150; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 48}`)!,
    to: g.getVertexById(`v${(e * 7 + Math.floor(e / 48) * 5 + 1) % 48}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

const prefixRoute = (text: string): boolean => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const linear = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Parameters<
    typeof compileLinear
  >[0];

  return compileLinear(linear).withPrefix !== null;
};

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

const CASES: readonly (readonly [string, string, string])[] = [
  ['MATCH (a:Q)', 'a ORDER BY a.n DESC LIMIT 5', 'MATCH (a)-[:E]->(b) RETURN count(*) AS c'],
  ['MATCH (a:Q)', 'a ORDER BY a.n LIMIT 7', 'MATCH (a)-[:E]->(b) RETURN a.id AS i, b.id AS j'],
  ['MATCH (a:P)', 'a ORDER BY a.n DESC NULLS LAST SKIP 3 LIMIT 6', 'RETURN a.id AS i, a.n AS n'],
  [
    'MATCH (a:P)',
    'a, a.k AS k ORDER BY k, a.n DESC LIMIT 9',
    'MATCH (a)<-[:F]-(b) RETURN k, count(*) AS c',
  ],
  ['MATCH (a:Q)', 'a ORDER BY a.n DESC LIMIT 4 WHERE a.k <> 1', 'RETURN a.id AS i'],
  ['MATCH (a:P)', 'a.n AS n ORDER BY n DESC LIMIT 10', 'RETURN n, count(*) AS c'],
];

describe('a sorted-page WITH prefix (item 3654)', () => {
  for (const [head, withItems, tail] of CASES) {
    const text = `${head} WITH ${withItems} ${tail}`;
    const [items, rest] = withItems.split(/ (?=ORDER BY)/);
    const oracle = `${head} WITH ${items}, abs(1) AS one ${rest} ${tail}`;

    test(text, () => {
      expect(prefixRoute(text)).toBe(true);
      expect(prefixRoute(oracle)).toBe(false);
      expect(bag(query(g, text))).toEqual(bag(query(g, oracle)));
    });
  }

  test('ordered output after the prefix is positional', () => {
    const text =
      'MATCH (a:Q) WITH a ORDER BY a.n DESC LIMIT 8 RETURN a.id AS i, a.n AS n ORDER BY n DESC, i';
    const oracle =
      'MATCH (a:Q) WITH a, abs(1) AS one ORDER BY a.n DESC LIMIT 8 RETURN a.id AS i, a.n AS n ORDER BY n DESC, i';

    expect(query(g, text)).toEqual(query(g, oracle));
  });

  test('not vacuous: the page cuts a tie group, and the kept vertices differ from the unpaged set', () => {
    const top = query(g, 'MATCH (a:Q) WITH a ORDER BY a.n DESC LIMIT 5 RETURN a.n AS n');
    const best = top[0].n as number;
    const tied = query(g, `MATCH (a:Q) WHERE a.n = ${best} RETURN count(*) AS c`)[0].c as number;

    expect(top.length).toBe(5);
    expect(top.every((r) => r.n === best)).toBe(true);
    expect(tied).toBeGreaterThan(5);
  });

  test('declines: no LIMIT, a computed item, DISTINCT', () => {
    for (const text of [
      'MATCH (a:Q) WITH a ORDER BY a.n DESC MATCH (a)-[:E]->(b) RETURN count(*) AS c',
      'MATCH (a:Q) WITH a, a.n + 1 AS m ORDER BY m LIMIT 3 RETURN m',
      'MATCH (a:Q) WITH DISTINCT a ORDER BY a.n LIMIT 3 RETURN a.id AS i',
    ]) {
      expect(prefixRoute(text)).toBe(false);
    }
  });
});
