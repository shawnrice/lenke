import { describe, expect, test } from 'bun:test';

/**
 * Item 3577: the hop aggregate (`detectHopAggregate`) asks its start-only walk to push ONE row object per start for all
 * that start's edges (`shareRows`), since it reads only each row's value. ORACLE: the same query through
 * `WITH a, b, abs(1) AS one` (the general path), compared as JSON. The rows a PROJECTION returns to the caller must stay
 * distinct objects: mutating one must not change another (the copy is kept everywhere but the aggregate).
 */
import { Graph } from '@lenke/core';

import { sharedRows } from '../../executor/shared-rows.js';
import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 25; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 7 === 0 ? { n: i } : { k: i % 4, n: i },
  });
}

for (let e = 0; e < 110; e += 1) {
  const i = e % 25;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${e % 9 === 0 ? i : (i * 7 + 1 + Math.floor(e / 25)) % 25}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, b, abs(1) AS one RETURN ');
const run = (text: string): string => JSON.stringify([...query(g, text)]);

describe('the hop aggregate shares a start-only row across its edges (item 3577)', () => {
  for (const text of [
    'MATCH (a)-[:E]->(b) RETURN sum(CASE WHEN a.k = 1 THEN 1 ELSE 0 END) AS c',
    'MATCH (a)-[:E]->(b) RETURN sum(a.n) AS c',
    'MATCH (a:Q)-[:E]->(b) RETURN max(a.k) AS c',
    'MATCH (a)-[:E]->(b) RETURN count(a.k) AS c',
  ]) {
    test(text, () => {
      const before = sharedRows.runs;

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(sharedRows.runs).toBeGreaterThan(before);
    });
  }

  test('a projection returns DISTINCT row objects for one start, so the caller can mutate one safely', () => {
    const rows = [...query(g, 'MATCH (a)-[:E]->(b) RETURN a.n AS n')] as Record<string, unknown>[];
    const before = sharedRows.runs;
    const again = [...query(g, 'MATCH (a)-[:E]->(b) RETURN a.n AS n')] as Record<string, unknown>[];
    const firstStart = again.filter((r) => r.n === again[0].n);

    expect(sharedRows.runs).toBe(before);
    expect(firstStart.length).toBeGreaterThan(1);
    firstStart[0].n = 'changed';
    expect(firstStart[1].n).not.toBe('changed');
    expect(rows.length).toBe(again.length);
  });
});
