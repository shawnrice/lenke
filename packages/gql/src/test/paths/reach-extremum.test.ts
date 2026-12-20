import { describe, expect, test } from 'bun:test';

/**
 * Item 3179: the quantified-hop rung answers `min` / `max` of an expression over the REACHED SET. ORACLE: the same
 * query with `WHERE z IS NOT NULL` (always true here), which the rung refuses (it carries only a start-only WHERE), so
 * the general path enumerates the walks. The fixture has SELF loops, two edge types, labels, and values mixing numbers,
 * strings, nulls and missing keys.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 50; i += 1) {
    const properties: Record<string, unknown> = { k: i % 7 };

    if (i % 11 === 3) {
      properties.n = null;
    } else if (i % 13 === 5) {
      properties.n = `s${i}`;
    } else if (i % 9 !== 2) {
      properties.n = ((i * 37) % 101) - 50;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 50; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 2 ? `v${i}` : `v${(i * 7 + j * 11 + 3) % 50}`)!,
        labels: [j === 1 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const SHAPES = [
  'MATCH (a:Q)-[:E]->{1,2}(z) RETURN min(z.n) AS m',
  'MATCH (a:Q)-[:E]->{1,3}(z) RETURN max(z.n) AS m',
  'MATCH (a:Q)-[:E]->{0,2}(z) RETURN min(z.n) AS m',
  'MATCH (a:Q)-[:E|F]->{2,3}(z) RETURN max(z.k) AS m',
  'MATCH (a:Q)<-[:E]-{1,2}(z:Q) RETURN min(z.k) AS m',
  'MATCH (a:P)-[:F]->{1,2}(z) RETURN min(DISTINCT z.n) AS m',
  'MATCH (a:Q)-[:E]->{1,2}(z) RETURN max(z.k * 2 - 1) AS m',
  'MATCH (a:None)-[:E]->{1,2}(z) RETURN min(z.n) AS m',
];

describe('min / max over a quantified hop from the reached set (item 3179)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      const oracle = text.replace(' RETURN ', ' WHERE z IS NOT NULL RETURN ');

      expect(oracle).not.toBe(text);
      expect(query(g, text)).toEqual(query(g, oracle));
    });
  }
});
