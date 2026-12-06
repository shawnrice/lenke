import { describe, expect, test } from 'bun:test';

/**
 * Item 3145: `MATCH (a[:L]) WHERE [NOT] EXISTS { <chain from a> WHERE <far-only predicate> } RETURN count(*)` seeds the
 * chain's backward walk with the predicate (1 where TRUE, 0 for FALSE and UNKNOWN). ORACLE: the predicate wrapped as
 * `(EXISTS {…}) = TRUE` (or `NOT ((EXISTS {…}) = TRUE)`), which the rung refuses, so the general path runs the
 * subquery per candidate. Refused forms (a middle-node or correlated inner WHERE) must still agree.
 */
import { Graph } from '@lenke/core';

import { existsChainOf } from './executor/exists-chain-count.js';
import { parseQuery, query } from './index.js';

const N = 32;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 4 !== 1) {
      properties.m = i % 7;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    if (i % 6 === 5) {
      continue;
    }

    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 2 && i % 4 === 0 ? `v${i}` : `v${(i * 5 + j * 11 + 3) % N}`)!,
        labels: [j === 1 ? 'F' : 'E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

/** [outer MATCH, EXISTS body (pattern + inner WHERE), negated?] */
const CASES: [string, string, boolean][] = [
  ['MATCH (a:P)', '(a)-[:E]->(z) WHERE z.n > 20', false],
  ['MATCH (a:P)', '(a)-[:E]->(z) WHERE z.n > 20', true],
  ['MATCH (a:Q)', '(a)-[:E]->(z:Q) WHERE z.m = 3', false],
  ['MATCH (a)', '(a)-[:E]->(z) WHERE z.m > 2', false],
  ['MATCH (a)', '(a)-[:E]->(z) WHERE z.m > 2', true],
  ['MATCH (a:P)', '(a)-[:E]->(b)-[:F]->(z) WHERE z.n < 10 OR z.m = 6', false],
  ['MATCH (a:Q)', '(a)<-[:E]-(b)-[:E]->(z:P) WHERE z.n % 5 = 0', true],
  // Item 3360: the FAR node's inline map / inline WHERE seeds the walk too (`{m: null}` keeps its IS NULL meaning).
  ['MATCH (a:P)', '(a)-[:E]->(b)-[:F]->(z {m: 3})', false],
  ['MATCH (a:P)', '(a)-[:E]->(b)-[:F]->(z {m: 3})', true],
  ['MATCH (a)', '(a)-[:E]->({m: null})', false],
  ['MATCH (a:Q)', '(a)-[:E]->(b)-[:E]->(z:P {m: 2}) WHERE z.n > 4', false],
  ['MATCH (a:P)', '(a)<-[:E]-(b)-[:E]->(z WHERE z.n > 20)', true],
  ['MATCH (a)', '(a)-[:E]->()-[:F]->({m: 6, n: 13})', false],
  // Refused (item 3360): an inline map on a MIDDLE node.
  ['MATCH (a:P)', '(a)-[:E]->(b {m: 1})-[:E]->(z)', false],
  // Refused: a middle node in the WHERE, and a correlated WHERE reading the outer `a`.
  ['MATCH (a:P)', '(a)-[:E]->(b)-[:E]->(z) WHERE b.n > 10', false],
  ['MATCH (a:P)', '(a)-[:E]->(z) WHERE z.n > a.n', false],
];

describe('EXISTS with a far-only inner WHERE (item 3145)', () => {
  const g = build();

  for (const [outer, body, neg] of CASES) {
    const text = `${outer} WHERE ${neg ? 'NOT ' : ''}EXISTS { ${body} } RETURN count(*) AS c`;
    const oracle = neg
      ? `${outer} WHERE NOT ((EXISTS { ${body} }) = TRUE) RETURN count(*) AS c`
      : `${outer} WHERE (EXISTS { ${body} }) = TRUE RETURN count(*) AS c`;

    test(text, () => {
      expect(query(g, text)).toEqual(query(g, oracle));
    });
  }

  test('item 3360 route pin: an inline FAR map takes the chain rung; a middle-node map does not', () => {
    const whereOf = (text: string) =>
      (parseQuery(text) as unknown as { parts: { clauses: { where?: never }[] }[] }).parts[0]
        .clauses[0].where;
    const far = existsChainOf(
      whereOf('MATCH (a:P) WHERE EXISTS { (a)-[:E]->(b)-[:F]->(z {m: 3}) } RETURN count(*) AS c'),
      'a',
    );
    const middle = existsChainOf(
      whereOf('MATCH (a:P) WHERE EXISTS { (a)-[:E]->(b {m: 1})-[:E]->(z) } RETURN count(*) AS c'),
      'a',
    );

    expect(far?.farInline).toBeDefined();
    expect(middle).toBeUndefined();
  });

  test('the EXISTS group key (item 3002) with an inner WHERE still agrees (it declines)', () => {
    const text = 'MATCH (a:P) RETURN EXISTS { (a)-[:E]->(z) WHERE z.n > 20 } AS e, count(*) AS c';
    const rows = (q: string): string[] =>
      query(g, q)
        .map((r) => JSON.stringify(r))
        .sort();

    expect(rows(text)).toEqual(
      rows(
        'MATCH (a:P) RETURN (EXISTS { (a)-[:E]->(z) WHERE z.n > 20 }) = TRUE AS e, count(*) AS c',
      ),
    );
  });
});
