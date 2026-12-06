import { describe, expect, test } from 'bun:test';

/**
 * Item 3159: a sort key reading an IDENTITY output column (`RETURN a … ORDER BY a.n`) no longer counts as reading the
 * output (`orderNeedsOutput`), because the column overlays the binding with the same value. The hop rungs refused the
 * flag. ORACLE: `RETURN m AS a … ORDER BY a.n`, the same question whose column `a` is NOT an identity, so the key still
 * reads the output and the old route answers. Covers the hop page (start and far ends), the general path (two hops, an
 * aggregate, DISTINCT, a WITH), and a DUPLICATE name, which must keep the overlay.
 */
import { Graph } from '@lenke/core';

import { compileClause } from './executor/rewrites.js';
import { validPage } from './fixtures/validPage.js';
import { query } from './index.js';
import { parse } from './parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    const properties: Record<string, unknown> = { k: i % 4 };

    // A MISSING key every 11th; otherwise UNIQUE, so the order is total and positional comparison is fair.
    if (i % 11 !== 5) {
      properties.n = (i * 37) % 61;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 19 + 3) % 60}`)!,
        labels: [j === 1 ? 'F' : 'E'],
        properties: { w: (i + j) % 5 },
      });
    }
  }

  return g;
};

/** `[the query, its oracle]`: the oracle renames the variable `v` to `m` and aliases it back. */
const pair = (text: string, v: string): [string, string] => {
  const oracle = text
    .replace(new RegExp(`\\(${v}(:|\\))`), '(m$1')
    .replace(new RegExp(`RETURN( DISTINCT)? ${v}([ ,])`), `RETURN$1 m AS ${v}$2`)
    .replace(new RegExp(`WITH ${v}([ ,])`), `WITH m AS ${v}$1`);

  return [text, oracle];
};

const CASES: [string, string][] = [
  pair('MATCH (a:P)-[:E]->(z) RETURN a ORDER BY a.n LIMIT 7', 'a'),
  pair('MATCH (a:P)-[:E]->(z) RETURN a ORDER BY a.n DESC, z.n SKIP 2 LIMIT 9', 'a'),
  pair('MATCH (a:Q)-[:E]->(z) RETURN a ORDER BY a.n + a.k', 'a'),
  // `RETURN z ORDER BY z.n NULLS FIRST LIMIT 12` moved to its own contract test (item 3410).
  pair('MATCH (a:P)<-[:F]-(z) RETURN z, a.k AS k ORDER BY z.n DESC LIMIT 5', 'z'),
  pair('MATCH (a:P)-[:E]->()-[:E]->(z) RETURN a ORDER BY a.n, z.n LIMIT 8', 'a'),
  pair('MATCH (a:P)-[:E]->(z) RETURN a, count(*) AS c ORDER BY a.n LIMIT 6', 'a'),
  pair('MATCH (a:P)-[:E]->(z) RETURN DISTINCT a ORDER BY a.n DESC LIMIT 6', 'a'),
  // Written by hand: after `WITH m AS a` only `a` is in scope, so the second MATCH keeps `(a)`.
  [
    'MATCH (a:P)-[:E]->(z) WITH a ORDER BY a.n LIMIT 4 MATCH (a)-[:F]->(y) RETURN count(y) AS c',
    'MATCH (m:P)-[:E]->(z) WITH m AS a ORDER BY a.n LIMIT 4 MATCH (a)-[:F]->(y) RETURN count(y) AS c',
  ],
];

const needsOutput = (text: string): boolean | undefined => {
  const { parts } = parse(text) as unknown as {
    parts: { clauses: readonly Parameters<typeof compileClause>[0][] }[];
  };
  const ret = parts[0].clauses.map(compileClause).find((c) => c.kind === 'return');

  return ret?.kind === 'return' ? ret.projection.orderNeedsOutput : undefined;
};

describe('a sort key reading an identity output column (item 3159)', () => {
  const g = build();

  for (const [text, oracle] of CASES) {
    test(text, () => {
      expect(oracle).not.toBe(text);
      expect(JSON.stringify(query(g, text))).toBe(JSON.stringify(query(g, oracle)));
    });
  }

  // Item 3410: a far-keyed page whose key TIES (null `n` at its head) rides the level page, which may keep different
  // tied members than the general sweep; the contract allows that, so it is checked as a VALID page against the sweep
  // (a read relationship keeps the oracle off the page; the renamed oracle above cannot carry the hidden key column).
  test('MATCH (a)-[:E]->(z) RETURN z ORDER BY z.n NULLS FIRST LIMIT 12', () => {
    expect(
      validPage(
        (q) => query(g, q),
        'MATCH (a)-[:E]->(z) RETURN z ORDER BY z.n NULLS FIRST LIMIT 12',
        'MATCH (a)-[r:E]->(z) WHERE r IS NOT NULL RETURN z ORDER BY z.n NULLS FIRST LIMIT 12',
      ),
    ).toBe('ok');
  });

  test('the flag: an identity column is not an output read; an alias or a duplicate still is', () => {
    expect(needsOutput('MATCH (a:P) RETURN a ORDER BY a.n')).toBe(false);
    expect(needsOutput('MATCH (a:P) RETURN a AS a ORDER BY a.n')).toBe(false);
    expect(needsOutput('MATCH (m:P) RETURN m AS a ORDER BY a.n')).toBe(true);
    expect(needsOutput('MATCH (a:P) RETURN a, a.k AS a ORDER BY a.n')).toBe(true);
    expect(needsOutput('MATCH (a:P) RETURN a.k AS a ORDER BY a.n')).toBe(true);
    // The variable `a` is returned under ANOTHER name while `a` names a number: not an identity.
    expect(needsOutput('MATCH (a:P) RETURN a AS b, a.k AS a ORDER BY a.n')).toBe(true);
  });

  test('a duplicate name keeps the overlay, answering as the general path does', () => {
    const text = 'MATCH (a:P)-[:E]->(z) RETURN a, a.k AS a ORDER BY a.n LIMIT 5';

    expect(JSON.stringify(query(g, text))).toBe(
      JSON.stringify(
        query(g, 'MATCH (m:P)-[:E]->(z) RETURN m AS a, m.k AS a ORDER BY a.n LIMIT 5'),
      ),
    );
  });
});
