import { describe, expect, test } from 'bun:test';

/**
 * Item 3430: `MATCH (a…) OPTIONAL MATCH (a)-…->(c) RETURN … ORDER BY … LIMIT k` through item 3426's chain page in its
 * OPTIONAL mode (a start with no chain contributes one null-padded row). ORACLE: the same query with a tautological
 * OPTIONAL `WHERE` (`b IS NOT NULL OR b IS NULL`), which the rung declines and which is true under either placement
 * item 2638 asks about. Keys tie and null rows tie, so pages are compared under the ordering contract (`validPage`).
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const slots = (text: string): string[] => {
  const [part] = (parse(text) as never as { parts: readonly never[] }).parts;

  return Object.entries(compileLinear(part) as unknown as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { n: i, k: i % 5 },
    });
  }

  let e = 0;

  // Sparse F edges, so many starts have NO F chain and contribute a null-padded row.
  for (let i = 0; i < 40; i += 1) {
    for (const to of [(i * 3 + 1) % 40, (i * 7 + 2) % 40]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 5 === 0 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN', ' WHERE b IS NOT NULL OR b IS NULL RETURN');

const CASES = [
  'MATCH (a:Q WHERE a.k < 3) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(c) RETURN a.n AS x, c.n AS y ORDER BY y DESC LIMIT 5',
  // Mostly null-padded: the F chain is rare. Nulls placed by the default ASC order, and by NULLS FIRST.
  'MATCH (a:P WHERE a.n > 5) OPTIONAL MATCH (a)-[:F]->(b)-[:F]->(c) RETURN a.n AS x, c.n AS y ORDER BY y, x LIMIT 8',
  'MATCH (a:P WHERE a.n > 5) OPTIONAL MATCH (a)-[:F]->(b)-[:E]->(c) RETURN a.n AS x, b.n AS z ORDER BY z NULLS FIRST, x LIMIT 6',
];

describe('an OPTIONAL chain page from a gated single-node match (item 3430)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(slots(text)).toContain('chainStarCount');
      expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    });
  }

  test("an OPTIONAL MATCH with a WHERE declines (item 2638 is the owner's)", () => {
    expect(slots(oracleOf(CASES[0]))).not.toContain('chainStarCount');
  });

  test('not vacuous: some page rows are null-padded', () => {
    expect(query(g, CASES[2]).some((r) => r.z === null)).toBe(true);
  });
});
