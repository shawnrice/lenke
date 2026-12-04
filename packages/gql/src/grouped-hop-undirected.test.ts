import { describe, expect, test } from 'bun:test';

/**
 * Item 3096: `MATCH (a)-[:T]-(z) RETURN <key of one end>, count(*)` — the undirected one-hop grouped count on the
 * tally's per-edge walk. ORACLE: the same query with a conjunct reading BOTH ends (item 3095's rule), which this rung
 * refuses (its `WHERE` may read only the keyed end). Compared POSITIONALLY: first-seen group order is the tally's
 * contract. The fixture has undirected self-loops (matched once), parallel edges, a two-type edge and mixed labels.
 */
import { Graph } from '@lenke/core';

import { query } from './index.js';

const labelsOf = (i: number): string[] => {
  if (i % 3 === 0) {
    return ['P', 'Q'];
  }

  return i % 5 === 1 ? ['R'] : ['P'];
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 36; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: labelsOf(i),
      properties: i % 7 === 2 ? { n: i } : { n: i, k: i % 4 },
    });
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

  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 33, ['E']);

    if (i % 4 === 1) {
      edge(i, (i * i + 5) % 36, i % 8 === 1 ? ['F'] : ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(12, 12, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);
  edge(34, 2, ['E']);

  return g;
};

const BOTH_ENDS = '(a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)';

describe('an undirected one-hop grouped count (item 3096)', () => {
  const g = build();
  const cases: [string, string, string | undefined][] = [
    ['MATCH (a:P)-[:E]-(z:P)', 'z.k AS k, count(*) AS c', undefined],
    ['MATCH (a:P)-[:E]-(z:P)', 'a.k AS k, count(*) AS c', undefined],
    ['MATCH (a)-[:E]-(z)', 'z.k AS k, count(*) AS c', undefined],
    ['MATCH (a:Q)-[:E]-(z)', 'z.k AS k, count(*) AS c', undefined],
    ['MATCH (a)-[:E]-(z:R)', 'a.k AS k, count(*) AS c', undefined],
    // Keyed on the START with an UNLABELLED far end: the shape a degree sum would take, which `both` must not.
    ['MATCH (a:P)-[:E]-(z)', 'a.k AS k, count(*) AS c', undefined],
    ['MATCH (a)-[:E|F]-(z)', 'z.k AS k, count(*) AS c', undefined],
    ['MATCH (a:P)-[:E]-(z)', 'z AS z, count(*) AS c', undefined],
    ['MATCH (a:P)-[:E]-(z:P)', 'z.k AS k, count(*) AS c', 'z.n > 5'],
    ['MATCH (a:P)-[:E]-(z:P)', 'z.k AS k, count(*) AS c LIMIT 2', undefined],
    ['MATCH (:P)-[:E]-(z:P)', 'z.k AS k, count(*) AS c', undefined],
    // Two different labels: the ORACLE's `WHERE` moves the general path's anchor (see the note below).
    ['MATCH (a:P)-[:E]-(z:R)', 'z.k AS k, count(*) AS c', undefined],
  ];

  for (const [match, ret, where] of cases) {
    test(`${match}${where === undefined ? '' : ` WHERE ${where}`} RETURN ${ret}`, () => {
      const fast = `${match}${where === undefined ? '' : ` WHERE ${where}`} RETURN ${ret}`;
      // The anonymous-start case binds no `a`, so its oracle names the start.
      const oracleMatch = match.replace('(:P)', '(a:P)');
      const slow = `${oracleMatch} WHERE ${where === undefined ? '' : `(${where}) AND `}${BOTH_ENDS} RETURN ${ret}`;
      const norm = (rows: unknown[]) =>
        JSON.stringify(
          rows.map((r) =>
            Object.entries(r as Record<string, unknown>).map(([k, v]) => [
              k,
              v !== null && typeof v === 'object' && 'id' in v ? v.id : v,
            ]),
          ),
        );

      // WHERE THE LABELS DIFFER (or only the far end has one), the oracle's own `WHERE` moves the general path's
      // ANCHOR, so its group order is not the unfiltered query's: compared as a MULTISET there. The rung's order was
      // checked against the PRE-CHANGE engine on the identical query text instead, and matched in every case
      // (item 3096's entry).
      const anchorMoves =
        !/\(a(:[A-Z])?\)-\[[^\]]*\]-\(z\)/.test(match) &&
        !/\(a:P\)-\[[^\]]*\]-\(z:P\)/.test(match) &&
        !match.includes('(:P)');
      const fastRows = norm(query(g, fast));
      const slowRows = norm(query(g, slow));

      if (anchorMoves) {
        expect([...JSON.parse(fastRows)].map((r) => JSON.stringify(r)).sort()).toEqual(
          [...JSON.parse(slowRows)].map((r) => JSON.stringify(r)).sort(),
        );
      } else {
        expect(fastRows).toBe(slowRows);
      }
    });
  }
});
