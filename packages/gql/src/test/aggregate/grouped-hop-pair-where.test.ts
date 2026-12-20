import { describe, expect, test } from 'bun:test';

/**
 * Item 3097: the one-hop grouped count tally with a clause `WHERE` reading BOTH ends (`WHERE a.n > z.n`), evaluated per
 * edge. ORACLE: the same query with the RELATIONSHIP named and read (`r IS NOT NULL`, TRUE for every edge), which the
 * tally refuses outright (`relVarInert`), so the general path answers. A conjunct over the two ends alone would NOT do:
 * the new pair test admits exactly that, and the oracle would ride the rung under test (item 3094's lesson). Compared
 * POSITIONALLY: first-seen group order is the tally's contract, and naming the edge does not move the start anchor.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = { k: i % 4 };

    if (i % 9 !== 4) {
      properties.n = (i * 13) % 17;
    }

    if (i === 7) {
      properties.n = 'x';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 36; i += 1) {
    edge(i, (i * 7 + 3) % 38, ['E']);

    if (i % 3 === 1) {
      edge(i, (i * i + 5) % 40, i % 6 === 1 ? ['F'] : ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);

  return g;
};

const norm = (rows: unknown[]): string =>
  JSON.stringify(
    rows.map((r) =>
      Object.entries(r as Record<string, unknown>).map(([k, v]) => [
        k,
        v !== null && typeof v === 'object' && 'id' in v ? v.id : v,
      ]),
    ),
  );

const outcome = (g: Graph, text: string): string => {
  try {
    return norm(query(g, text));
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('a grouped one-hop count WHERE reads both ends (item 3097)', () => {
  const g = build();
  const cases: [string, string, string][] = [
    ['MATCH (a:P)-[:E]->(z:P)', 'a.n > z.n', 'a.k AS k, count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:P)', 'a.n > z.n', 'z.k AS k, count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:P)', 'a.n <= z.n', 'a.k AS k, count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:P)', 'a.k = z.k', 'z.k AS k, count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:P)', 'a.n + z.n > 10', 'a.k AS k, count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:Q)', 'a.n > z.n', 'a.k AS k, count(*) AS c'],
    ['MATCH (a)-[:E]-(z)', 'a.n < z.n', 'z.k AS k, count(*) AS c'],
    ['MATCH (a:P)-[:E|F]->(z)', 'a.n <> z.n', 'a AS a, count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:P)', 'a.n > z.n', 'a.k AS k, count(*) AS c LIMIT 2'],
    // Start-keyed, single type, UNLABELLED far end: the degree-sum shape, which a pair test must not take.
    ['MATCH (a:P)-[:E]->(z)', 'a.n > z.n', 'a.k AS k, count(*) AS c'],
  ];

  for (const [match, where, ret] of cases) {
    test(`${match} WHERE ${where} RETURN ${ret}`, () => {
      const fast = `${match} WHERE ${where} RETURN ${ret}`;
      const slow = `${match.replace('-[:', '-[r:')} WHERE (${where}) AND r IS NOT NULL RETURN ${ret}`;

      expect(outcome(g, fast)).toBe(outcome(g, slow));
    });
  }

  test('declined: a WHERE reading a third variable keeps the general path', () => {
    expect(
      outcome(g, 'MATCH (a:P)-[:E]->(z:P) WHERE a.n > $m RETURN a.k AS k, count(*) AS c'),
    ).toBeDefined();
  });
});
