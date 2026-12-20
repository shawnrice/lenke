import { describe, expect, test } from 'bun:test';

/**
 * Item 3452: `detectNodeProjection`'s deferred sort admits a SUBQUERY sort key (`ORDER BY COUNT { (a)-[:E]->() }`, or
 * an alias naming one); one that reads a name the sort scope resolves to an output column still declines. ORACLE: a
 * `WITH a, abs(1) AS one` before the RETURN (kept, so three clauses and the general path). Pages are compared under the ordering contract: the page's keys exactly, and a tie at the
 * boundary allowed to admit any of the tied rows (`validPage`).
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 9 === 4 ? {} : { n: (i * 7) % 23 },
    });
  }

  let e = 0;

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 5; j += 1) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 3 + j * 7 + 1) % 40}`)!,
        labels: [j % 3 === 2 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();
const slot = (text: string): unknown => {
  const [part] = (parse(text) as never as { parts: readonly never[] }).parts;

  return (compileLinear(part) as unknown as { nodeProjection: unknown }).nodeProjection;
};
// A WITH carrying a non-variable item is not dropped, so the query has three clauses and no node rung takes it.
const oracleOf = (text: string): string =>
  text.replace(/^MATCH \((\w):(\w+)\)/, 'MATCH ($1:$2) WITH $1, abs(1) AS one');

const CASES = [
  'MATCH (a:Q) RETURN a.n AS n, COUNT { (a)-[:E]->() } AS d ORDER BY d DESC, n LIMIT 5',
  'MATCH (a:P) RETURN a.n AS n ORDER BY COUNT { (a)-[:F]->() } DESC, n LIMIT 4',
  'MATCH (a:P) RETURN a.n AS n, COUNT { (a)-[:E]->() } AS d ORDER BY d, n DESC LIMIT 6',
  'MATCH (a:P) RETURN a.n AS n, EXISTS { (a)-[:F]->() } AS f ORDER BY f DESC, n LIMIT 3',
];

describe('a subquery sort key on the node scan (item 3452)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(slot(text)).not.toBeNull();
      expect(slot(oracleOf(text))).toBeNull();

      const verdict = validPage((q) => query(g, q), text, oracleOf(text));

      expect(verdict).toBe('ok');
    });
  }

  test('declines a subquery key reading a name the sort scope resolves to a COLUMN (item 213), still answering', () => {
    // In sort scope `x` is the output column, so the general path correlates the subquery to it (every count is 0).
    const shadow = 'MATCH (a:P) RETURN a.n AS x ORDER BY COUNT { (a)-[:E]->(x) } DESC, x LIMIT 3';

    expect(slot(shadow)).toBeNull();
    expect(validPage((q) => query(g, q), shadow, oracleOf(shadow))).toBe('ok');
  });
});
