import { describe, expect, test } from 'bun:test';

/**
 * Item 3167: the quantified-hop rung's `count(DISTINCT <expr>)` (`runReach`) dedups through `valueInterner` (item
 * 3165) instead of a `valueKey` string per reached vertex. ORACLE: the same pattern's `RETURN DISTINCT <expr>`, which
 * the rung's OTHER arm answers, deduplicating rows by `valueKey` (so it is independent of the interner), counted
 * without its null row. (A top-level `OPTIONAL MATCH` was the first oracle and is NOT one: the rung takes it too, so a
 * mutant returning -999 passed on both sides.) Keys mix `-0` / `0`, NaN, `'1'` / `1` / `true`,
 * `null`, a missing key and lists; a list goes through `valueKey`, so both tables are exercised.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const keys: unknown[] = [0, -0, 1, '1', true, Number.NaN, 'x', [1, 2], [1, 2], null, 2.5, 'true'];

  for (let i = 0; i < 60; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 13 !== 5) {
      properties.k = keys[i % keys.length];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 1) % 60}`)!,
        labels: [j === 2 ? 'E' : 'F'],
        properties: {},
      });
    }
  }

  return g;
};

describe('quantified hop count(DISTINCT …) dedups through valueInterner (item 3167)', () => {
  const g = build();

  for (const text of [
    'MATCH (a:Q)-[:F]->{1,2}(z) RETURN count(DISTINCT z.k) AS c',
    'MATCH (a:Q)-[:F]->{1,3}(z) RETURN count(DISTINCT z.k) AS c',
    'MATCH (a:P)<-[:F]-{0,2}(z) RETURN count(DISTINCT z.k) AS c',
    'MATCH (a:Q)-[:F|E]->{1,2}(z:P) RETURN count(DISTINCT z.k) AS c',
    'MATCH (a:Q)-[:F]->{1,2}(z) RETURN count(DISTINCT z.n % 4) AS c',
  ]) {
    test(text, () => {
      const distinct = query(
        g,
        text.replace(/RETURN count\(DISTINCT (.+)\) AS c$/, 'RETURN DISTINCT $1 AS k'),
      );
      const expected = distinct.filter((r) => r.k !== null).length;

      expect(distinct.length).toBeGreaterThan(2);
      expect(query(g, text)).toEqual([{ c: expected }]);
    });
  }
});
