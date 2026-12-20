import { describe, expect, test } from 'bun:test';

/**
 * Item 2998: one aggregate whose argument reads BOTH ends of a chain, folded over distinct (start, far) pairs weighted
 * by their walk counts. ORACLE: the same query with a conjunct reading a MIDDLE node — vacuous under nulls — which the
 * rung refuses (its WHERE may read only the two ends).
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectChainPairAggregate } from '../../executor/aggregate/chain-fold-levels.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { k: i % 4 };

    if (i % 11 !== 4) {
      properties.n = i % 9 === 2 ? null : (i * 7) % 13;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  // Item 3055: a TRIANGLE (27 -> 28, 27 -> 29, 28 -> 29, then on to 0), so one frontier holds a vertex AND its
  // successor. A level walk whose `acc` and `nextAcc` ever alias inflates 29's weight with 28's; a self-loop cannot
  // show that (it zeroes before it writes).
  edge(27, 28, ['E']);
  edge(27, 29, ['E']);
  edge(28, 29, ['E']);
  edge(29, 0, ['E']);

  return g;
};

const VACUOUS_MIDDLE = '(b.n IS NULL OR b.n IS NOT NULL)';

describe('an aggregate over an expression of both chain ends (item 2998)', () => {
  const g = build();
  const chains = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)-[:E]->(b)<-[:E]-(z)',
    'MATCH (a)-[:F]->(b)-[:E]->(c:Q)-[:E]->(z:P)',
  ];
  const aggs = [
    'sum(a.n % 7 + z.n % 5)',
    'avg(a.n + z.n)',
    'min(z.n - a.n)',
    'max(a.k * 10 + z.k)',
    'count(a.n + z.n)',
    'count(DISTINCT a.k + z.k)',
    'sum(DISTINCT a.k * z.k)',
    'avg(DISTINCT a.k + z.k)',
    'max(CASE WHEN a.n > z.n THEN a.n ELSE z.n END)',
    'count(DISTINCT [a.k, z.k])',
    'min(a.k + z.n)',
    'sum(a.k)',
  ];

  for (const chain of chains) {
    for (const agg of aggs) {
      for (const where of ['', 'a.n > 2', 'a.k <> z.k']) {
        const w = where === '' ? '' : ` WHERE ${where}`;
        const text = `${chain}${w} RETURN ${agg} AS x`;

        test(text, () => {
          const oracle = `${chain} WHERE ${where === '' ? '' : `(${where}) AND `}${VACUOUS_MIDDLE} RETURN ${agg} AS x`;

          expect([...query(g, text)]).toEqual([...query(g, oracle)]);
        });
      }
    }
  }

  test('not vacuous: the pairs repeat (walk weights > 1), and the WHERE changes the answer', () => {
    const one = (q: string) => ([...query(g, q)][0] as { x: number }).x;
    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';

    expect(one(`${chain} RETURN count(a.k + z.k) AS x`)).toBeGreaterThan(
      one(`${chain} WITH DISTINCT a, z RETURN count(*) AS x`),
    );
    expect(one(`${chain} WHERE a.k <> z.k RETURN sum(a.k + z.k) AS x`)).not.toBe(
      one(`${chain} RETURN sum(a.k + z.k) AS x`),
    );
  });

  // A ROUTE CHOICE IS ANSWER-EQUIVALENT (the path-walk twin answers the same), so the rung is asked directly.
  test('the rung: admits a two-end argument (with an end-only WHERE); declines a middle read in either place', () => {
    const asks = (text: string): boolean => {
      const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
      const [{ clauses }] = parsed.parts;

      return detectChainPairAggregate(clauses, clauses.map(compileClause)) !== null;
    };
    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';

    expect(asks(`${chain} RETURN sum(a.n + z.n) AS x`)).toBe(true);
    expect(asks(`${chain} WHERE a.k <> z.k RETURN max(a.n - z.n) AS x`)).toBe(true);
    expect(asks(`${chain} RETURN sum(a.n + b.n) AS x`)).toBe(false);
    expect(asks(`${chain} WHERE b.n > 2 RETURN sum(a.n + z.n) AS x`)).toBe(false);
    expect(asks(`${chain} RETURN sum(a.n) AS x`)).toBe(false);
  });
});
