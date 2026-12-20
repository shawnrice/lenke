import { describe, expect, test } from 'bun:test';

/**
 * Item 3420: `optionalEdgeFilterOf` tests a relationship-only WHERE that cannot raise through its LIFTED predicate, and
 * keeps the compiled expression for one that can, because the lifted form checks equality conjuncts first and could
 * skip a raise the AND would hit. The rungs that use it (items 3285 / 3286 / 510) answer as the general path does.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 0 ? { n: i } : { n: i, k: i % 4 },
    });
  }

  let e = 0;

  for (let i = 0; i < 24; i += 1) {
    for (const to of [(i * 5 + 1) % 24, (i * 7 + 2) % 24, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        // `s` is numeric text on most edges and non-numeric on some, so a CAST raises there.
        properties:
          e % 7 === 3
            ? { s: 'x' }
            : { w: e % 9 === 4 ? null : e % 5, s: e % 11 === 0 ? 'bad' : `${e}` },
      });
    }
  }

  return g;
};

const g = build();
const sorted = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();
const run = (text: string): unknown => {
  try {
    return sorted(query(g, text));
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};
const oracleOf = (text: string): string =>
  text.includes('OPTIONAL')
    ? text.replace(' RETURN', ' AND e IS NOT NULL OR e IS NULL RETURN')
    : text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' AND path_length(p) > 0 RETURN');

describe('the relationship-only edge filter, lifted when it cannot raise (item 3420)', () => {
  for (const text of [
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w < 2 RETURN b.k AS k, count(*) AS c',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w = 3 OR e.w IS NULL RETURN a.k AS k, count(*) AS c',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w <> 0 RETURN a.k AS k, max(b.n) AS m',
  ]) {
    test(text, () => {
      expect(run(text)).toEqual(run(oracleOf(text)));
    });
  }

  test('a WHERE that CAN raise keeps the compiled test (it raises as before this item)', () => {
    // The equality is written SECOND: the lifted test would check it first and skip the CAST that raises, so the rung
    // keeps the compiled test and raises exactly as it did before item 3420. (The GENERAL path orders conjuncts
    // cheapest-first and does not raise here; that asymmetry is the accepted filter-order ruling, not this item's.)
    const text =
      'MATCH (a:Q)-[e:E]->(b) WHERE CAST(e.s AS INTEGER) > 0 AND e.w = 99 RETURN a.k AS k, count(*) AS c';

    expect(String(run(text))).toStartWith('raised:');
  });
});
