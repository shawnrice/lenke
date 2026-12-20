import { describe, expect, test } from 'bun:test';

/**
 * Item 3649: the grouped node aggregate (`detectGroupedNodeAggregate`) admits an aggregate ARGUMENT holding a subquery
 * (`sum(COUNT { (a)-[:E]->() })`), as a projected item may. ORACLE: `WITH a, abs(1) AS one`, which the rung refuses, so
 * the general grouping evaluates the same argument per binding. Compared as a multiset (and positionally under ORDER
 * BY). The route is pinned by `detectGroupedNodeAggregate` returning a function for the original text.
 */
import { Graph } from '@lenke/core';

import { detectGroupedNodeAggregate } from '../../executor/node-scan.js';
import { compileClause, type compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routeOf = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;

  return detectGroupedNodeAggregate(clauses, clauses.map(compileClause));
};

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  const properties: Record<string, unknown> = { n: i };

  if (i % 5 !== 2) {
    properties.k = i % 4 === 0 ? null : i % 3;
  }

  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let e = 0; e < 70; e += 1) {
  const from = (e * 7) % 25;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${e % 11 === 0 ? from : (e * 3 + 1) % 30}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: { w: e % 5 },
  });
}

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a grouped node aggregate over a subquery argument (item 3649)', () => {
  const heads = ['MATCH (a:P)', 'MATCH (a:Q)', 'MATCH (a:P) WHERE a.n > 4'];
  const rets = [
    'a.k AS k, sum(COUNT { (a)-[:E]->() }) AS s',
    'a.k AS k, max(COUNT { (a)<-[:F]-() }) AS m, count(*) AS c',
    'a.k AS k, avg(COUNT { (a)-[:E]->(b) WHERE b.n > 10 }) AS m',
    'a.k AS k, sum(VALUE { MATCH (a)-[e:E]->() RETURN coalesce(sum(e.w), 0) }) AS s',
    'a.k AS k, count(EXISTS { (a)-[:F]->() }) AS c',
  ];

  for (const head of heads) {
    for (const ret of rets) {
      const text = `${head} RETURN ${ret}`;

      test(text, () => {
        // A FILTERED scan declines a values aggregate (`sum` / `avg`) by the rung's own seed-hazard rule (item 553):
        // answer-checked only there.
        if (!head.includes('WHERE')) {
          expect(routeOf(text)).not.toBeNull();
        }

        expect(bag(query(g, text))).toEqual(
          bag(query(g, `${head} WITH a, abs(1) AS one RETURN ${ret}`)),
        );
      });
    }
  }

  test('ORDER BY over the aggregate: positional', () => {
    const ret = 'a.k AS k, sum(COUNT { (a)-[:E]->() }) AS s ORDER BY s DESC, k LIMIT 2';

    expect(query(g, `MATCH (a:P) RETURN ${ret}`)).toEqual(
      query(g, `MATCH (a:P) WITH a, abs(1) AS one RETURN ${ret}`),
    );
  });

  test('not vacuous: groups differ in their subquery sums', () => {
    const rows = query(g, 'MATCH (a:P) RETURN a.k AS k, sum(COUNT { (a)-[:E]->() }) AS s');
    const sums = new Set(rows.map((r) => r.s));

    expect(rows.length).toBeGreaterThan(2);
    expect(sums.size).toBeGreaterThan(1);
  });

  test('a raising subquery raises the same way', () => {
    const text = 'MATCH (a:P) RETURN a.k AS k, sum(VALUE { MATCH (a)-[:E]->(b) RETURN b.n }) AS s';
    const outcome = (q: string): string => {
      try {
        return JSON.stringify(query(g, q));
      } catch (error) {
        return `raised: ${(error as Error).message}`;
      }
    };
    const want = outcome(
      'MATCH (a:P) WITH a, abs(1) AS one RETURN a.k AS k, sum(VALUE { MATCH (a)-[:E]->(b) RETURN b.n }) AS s',
    );

    expect(want.startsWith('raised:')).toBe(true);
    expect(outcome(text)).toBe(want);
  });
});
