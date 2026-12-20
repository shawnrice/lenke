import { describe, expect, test } from 'bun:test';

/**
 * Item 3182: the degree histogram (`WITH a, count(*) AS d RETURN d, count(*)`) and a fold over it (`… WITH d, count(*)
 * AS c RETURN <fold of c>`), tallied from per-start walk counts. ORACLE: a vacuous `WHERE d > 0` on the first `WITH`,
 * which this rung and item 3116's fold refuse. Each query runs TWICE (the second-ask CSR gate sends the first run
 * elsewhere). Rows compare as sorted multisets: group order is unspecified.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 80; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  for (let i = 0; i < 80; i += 1) {
    // Out-degrees 0..4 (i % 5), so the histogram has several buckets and starts with no edge drop out.
    // UNEVEN buckets (degree 1 is far more common), so the frequencies' min and max differ.
    for (let j = 0; j < (i < 50 ? i % 5 : 1); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 13 + 1) % 80}`)!,
        labels: ['F'],
        properties: {},
      });
    }
  }

  return g;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

const SHAPES = [
  'MATCH (a:P)-[:F]->(z) WITH a, count(*) AS d RETURN d, count(*) AS c',
  'MATCH (a:P)-[:F]->(z) WITH a, count(z) AS d RETURN count(a) AS c, d',
  'MATCH (a:Q)-[:F]->(z) WITH count(a) AS d, a RETURN d AS deg, count(*) AS c',
  'MATCH (a:P)-[:F]->()-[:F]->(z) WITH a, count(*) AS d RETURN d, count(*) AS c',
  'MATCH (a:P)-[:F]->(z) WITH a, count(z) AS d WITH d, count(a) AS c RETURN max(c) AS m',
  'MATCH (a:P)-[:F]->(z) WITH a, count(*) AS d WITH d, count(*) AS c RETURN min(c) AS m',
  'MATCH (a:P)-[:F]->(z) WITH a, count(*) AS d WITH d, count(*) AS c RETURN sum(c) AS m',
  'MATCH (a:P)-[:F]->(z) WITH a, count(*) AS d WITH d, count(*) AS c RETURN avg(c) AS m',
  'MATCH (a:P)-[:F]->(z) WITH a, count(*) AS d WITH d, count(*) AS c RETURN count(*) AS m',
  'MATCH (a:P)-[:F]->(z) WITH a, count(*) AS d WITH d, count(*) AS c RETURN count(c) AS m',
  'MATCH (a:None)-[:F]->(z) WITH a, count(*) AS d RETURN d, count(*) AS c',
  'MATCH (a:None)-[:F]->(z) WITH a, count(*) AS d WITH d, count(*) AS c RETURN max(c) AS m',
  'MATCH (a:None)-[:F]->(z) WITH a, count(*) AS d WITH d, count(*) AS c RETURN count(*) AS m',
];

describe('degree histogram from per-start walk counts (item 3182)', () => {
  for (const text of SHAPES) {
    test(text, () => {
      const g = build();
      // The vacuous WHERE goes at the END of the first WITH (before the next WITH / RETURN), whatever its item order.
      const start = text.indexOf(' WITH ') + 6;
      const end = Math.min(
        ...[' WITH ', ' RETURN '].map((k) => text.indexOf(k, start)).filter((x) => x !== -1),
      );
      const oracle = `${text.slice(0, end)} WHERE d > 0${text.slice(end)}`;
      const want = canon(query(g, oracle));

      expect(oracle).not.toBe(text);

      for (let run = 0; run < 2; run += 1) {
        expect(canon(query(g, text))).toEqual(want);
      }
    });
  }

  test('a selective WITH WHERE is NOT ignored (the rung declines it; the general path filters)', () => {
    const g = build();
    const all = query(g, 'MATCH (a:P)-[:F]->(z) WITH a, count(*) AS d RETURN d, count(*) AS c');
    const want = canon(all.filter((r) => (r.d as number) > 2));

    for (let run = 0; run < 2; run += 1) {
      expect(
        canon(
          query(
            g,
            'MATCH (a:P)-[:F]->(z) WITH a, count(*) AS d WHERE d > 2 RETURN d, count(*) AS c',
          ),
        ),
      ).toEqual(want);
    }

    expect(want.length).toBeGreaterThan(0);
    expect(want.length).toBeLessThan(all.length);
  });
});
