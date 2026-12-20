import { describe, expect, test } from 'bun:test';

/**
 * Item 3297: `MATCH M OPTIONAL MATCH P WITH <vars> WHERE b IS NULL RETURN count(*)` is `MATCH M WHERE NOT EXISTS { P }
 * RETURN count(*)`. Each admitted shape must REWRITE (to two clauses) and answer as the same query with `abs(1) AS one` added
 * to the WITH, which the pass declines (not bare variables) and `dropPassThroughWith` cannot drop. The fixture has
 * starts with no F edge, starts with several (each one null-padded row or none), parallel edges, a self-loop and an
 * isolated label.
 */
import { Graph } from '@lenke/core';

import { optionalNullAntiJoinCount } from '../../executor/optional/optional-null-anti-join.js';
import type { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const clausesOf = (text: string): Linear['clauses'] => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return ((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear).clauses;
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i, k: i % 4 },
    });
  }

  g.addVertex({ id: 'z', labels: ['Z'], properties: {} });

  let e = 0;
  const edge = (from: number, to: number, label: string): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [label],
      properties: { w: e % 4 },
    });
  };

  for (let i = 0; i < 24; i += 1) {
    edge(i, (i * 7 + 3) % 24, 'E');

    if (i % 4 === 1) {
      edge(i, (i * 5 + 2) % 24, 'F');
      edge(i, (i * 5 + 2) % 24, 'F');
    }
  }

  edge(9, 9, 'F');

  return g;
};

const oracleOf = (text: string): string =>
  text
    .replace(' WHERE b IS NULL', ', abs(1) AS one WHERE b IS NULL')
    .replace(' WHERE r IS NULL', ', abs(1) AS one WHERE r IS NULL');

describe('OPTIONAL MATCH then WITH … WHERE b IS NULL under count(*) is an anti-join (item 3297)', () => {
  const g = build();
  const admitted = [
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) WITH a, b WHERE b IS NULL RETURN count(*) AS c',
    'MATCH (a:P) OPTIONAL MATCH (a)<-[:F]-(b) WITH b WHERE b IS NULL RETURN count(*) AS c',
    'MATCH (a:P) OPTIONAL MATCH (a)-[r:F]->(b) WITH a, r WHERE r IS NULL RETURN count(*) AS c',
    'MATCH (a:P)-[:E]->(x) OPTIONAL MATCH (x)-[:F]->(b:Q) WITH a, b WHERE b IS NULL RETURN count(*) AS c',
    'MATCH (a:P) OPTIONAL MATCH (a)-[:F]->()-[:E]->(b) WITH b WHERE b IS NULL RETURN count(*) AS c',
    // Uncorrelated: every row of M is padded iff Z has no match at all.
    'MATCH (a:Q) OPTIONAL MATCH (b:Nope) WITH a, b WHERE b IS NULL RETURN count(*) AS c',
    'MATCH (a:Q) OPTIONAL MATCH (b:Z) WITH a, b WHERE b IS NULL RETURN count(*) AS c',
  ];

  for (const text of admitted) {
    test(text, () => {
      const oracle = clausesOf(oracleOf(text));
      const want = query(g, oracleOf(text));

      expect(optionalNullAntiJoinCount(clausesOf(text))).toHaveLength(2);
      expect(optionalNullAntiJoinCount(oracle)).toBe(oracle);
      expect(query(g, text)).toEqual(want);
    });
  }

  test('not vacuous: some Q starts have F edges and some do not', () => {
    const [{ c }] = query(g, admitted[0]);
    const [{ n }] = query(g, 'MATCH (a:Q) RETURN count(*) AS n');

    expect(c).toBeGreaterThan(0);
    expect(c).toBeLessThan(n as number);
  });

  test('declines', () => {
    for (const text of [
      // IS NOT NULL, a WHERE on the OPTIONAL clause (item 2638), a re-labelled shared node (item 2787).
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) WITH a, b WHERE b IS NOT NULL RETURN count(*) AS c',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[r:F]->(b) WHERE r.w > 1 WITH a, b WHERE b IS NULL RETURN count(*) AS c',
      'MATCH (a:Q) OPTIONAL MATCH (a:P)-[:F]->(b) WITH a, b WHERE b IS NULL RETURN count(*) AS c',
      // b bound OUTSIDE the optional clause, a non-var WITH item, DISTINCT, a non-count RETURN.
      'MATCH (a:Q), (b:P) OPTIONAL MATCH (a)-[:F]->(b) WITH a, b WHERE b IS NULL RETURN count(*) AS c',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) WITH a.k AS k, b WHERE b IS NULL RETURN count(*) AS c',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) WITH DISTINCT a, b WHERE b IS NULL RETURN count(*) AS c',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) WITH a, b WHERE b IS NULL RETURN count(a) AS c',
    ]) {
      const clauses = clausesOf(text);

      expect(optionalNullAntiJoinCount(clauses)).toBe(clauses);
    }
  });

  test('the DISTINCT decline matters: it answers differently from the anti-join count', () => {
    const [{ c: distinct }] = query(
      g,
      // A cross product repeats each x per a (the E edges here are a bijection, so a hop would not).
      'MATCH (a:P), (x:Q) OPTIONAL MATCH (x)-[:F]->(b) WITH DISTINCT x, b WHERE b IS NULL RETURN count(*) AS c',
    );
    const [{ c: anti }] = query(
      g,
      'MATCH (a:P), (x:Q) WHERE NOT EXISTS { MATCH (x)-[:F]->(b) } RETURN count(*) AS c',
    );

    expect(distinct).not.toBe(anti);
  });
});
