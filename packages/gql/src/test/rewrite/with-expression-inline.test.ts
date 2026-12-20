import { describe, expect, test } from 'bun:test';

/**
 * Item 3518: a `WITH` right before the final `RETURN` folds into it in two more cases (`inlineTrailingLet`):
 *
 * - an IDENTITY item (`WITH b`), which the post-check used to read as an unsubstituted name and decline;
 * - a ONE-item `WITH` over ANY non-aggregate expression (`WITH b.n * 2 AS x`), under the `LET` arm's once-read guard.
 *
 * ORACLE: the same query with a computed second item in the `WITH` (`abs(1) AS one`). Two items, one of them not cheap,
 * keep the `WITH` standing, so the general path answers.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 4 ? {} : { n: (i * 5) % 17, k: i % 4 },
    });
  }

  for (let e = 0; e < 70; e += 1) {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${e % 30}`)!,
      to: g.getVertexById(`v${(e * 7 + 3) % 30}`)!,
      labels: [e % 4 === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

const g = build();

const clauseCount = (text: string): number => {
  const [part] = (parse(text) as never as { parts: readonly never[] }).parts;

  return (compileLinear(part) as unknown as { clauses: readonly unknown[] }).clauses.length;
};

const rows = (text: string): string => {
  try {
    // Rows as a MULTISET: a grouped result's row order is unspecified (the 2026-11-22 ruling).
    return JSON.stringify([...query(g, text)].map((r) => JSON.stringify(r)).toSorted());
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

/** The oracle: a second, computed `WITH` item keeps the clause. */
const oracleOf = (text: string): string =>
  text.replace(/ WITH (.+?) RETURN /, ' WITH $1, abs(1) AS one RETURN ');

const FOLDS = [
  'MATCH (a)-[:E]->(b) WITH b.n * 2 AS x RETURN sum(x) AS s',
  'MATCH (a)-[:E]->(b) WITH b RETURN sum(b.n * 2) AS s',
  'MATCH (a:Q)-[:E]->(b) WITH b.n + b.k AS x RETURN x, count(*) AS c',
  'MATCH (a)-[:E]->(b) WITH b.n - 1 AS x RETURN avg(x) AS m',
  'MATCH (a)-[:E]->(b) WITH b RETURN b.k AS k, count(*) AS c',
  'MATCH (a)-[:F]->(b) WITH b.n * 3 AS x RETURN max(x) AS hi',
];

describe('a WITH before the final RETURN folds into it (item 3518)', () => {
  for (const text of FOLDS) {
    test(text, () => {
      expect(clauseCount(text)).toBe(2);
      expect(clauseCount(oracleOf(text))).toBe(3);
      expect(rows(text)).toBe(rows(oracleOf(text)));
    });
  }

  test('the once-read guard keeps a computed item read twice, or not at all', () => {
    expect(clauseCount('MATCH (a)-[:E]->(b) WITH b.n * 2 AS x RETURN x + x AS y')).toBe(3);
    expect(clauseCount('MATCH (a)-[:E]->(b) WITH b.n * 2 AS x RETURN count(*) AS c')).toBe(3);
    // A sort key and an item are two reads; so are two aggregates.
    expect(
      clauseCount('MATCH (a)-[:E]->(b) WITH b.n - 1 AS x RETURN x ORDER BY x DESC LIMIT 4'),
    ).toBe(3);
    expect(
      clauseCount('MATCH (a)-[:F]->(b) WITH b.n * 3 AS x RETURN min(x) AS lo, max(x) AS hi'),
    ).toBe(3);
    // Read zero times, the fault would vanish if the WITH were dropped.
    expect(rows('MATCH (a)-[:E]->(b) WITH b.n / 0 AS x RETURN count(*) AS c')).toStartWith(
      'raised',
    );
  });

  test('a computed item beside another item keeps the WITH, and its fault', () => {
    const text = 'MATCH (a)-[:E]->(b) WITH b.n * 2 AS x, b.n / 0 AS y RETURN sum(x) AS s';

    expect(clauseCount(text)).toBe(3);
    expect(rows(text)).toStartWith('raised');
  });

  test('a RENAMING inside a subquery (not substituted there) keeps the WITH and answers', () => {
    // `substituteVarsDeep` does not descend a subquery, so `c` survives there: only an IDENTITY binding may.
    const text = 'MATCH (a)-[:E]->(b) WITH b AS c RETURN sum(COUNT { (c)-[:E]->() }) AS s';

    expect(clauseCount(text)).toBe(3);
    expect(rows(text)).not.toStartWith('raised');
    expect(rows(text)).toBe(rows(oracleOf(text)));
  });

  test('scope is unchanged: a name the WITH dropped still raises', () => {
    expect(rows('MATCH (a)-[:E]->(b) WITH b RETURN count(a) AS c')).toStartWith('raised');
    expect(rows('MATCH (a)-[:E]->(b) WITH b.n * 2 AS x RETURN a.n AS y')).toStartWith('raised');
  });

  test('not vacuous: the computed value is what is summed', () => {
    expect(rows('MATCH (a)-[:E]->(b) WITH b.n * 2 AS x RETURN sum(x) AS s')).not.toBe(
      rows('MATCH (a)-[:E]->(b) RETURN sum(b.n) AS s'),
    );
  });
});
