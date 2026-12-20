import { describe, expect, test } from 'bun:test';

/**
 * Item 2977: `MATCH … WITH <aggregate> [WHERE …] <more>` whose `MATCH … RETURN <that projection>` a rung answers — its
 * rows become the bindings the later clauses read. Each shape must equal the general path, reached by a vacuous
 * conjunct over TWO node variables, which no grouped rung admits (they read one variable per conjunct).
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 30; i += 1) {
    for (const [m, c] of [
      [7, 3],
      [11, 5],
    ]) {
      g.addEdge({
        id: `e${i}-${m}`,
        from: g.getVertexById(`v${i}`)!,
        // The second target is i*i+5: NOT a permutation, so in-degrees spread (1 to 14 walks per z; 7 and 11 alone
        // made every z receive ~4, and the WITH WHERE then filtered nothing).
        to: g.getVertexById(`v${(m === 7 ? i * m + c : i * i + c) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  g.addEdge({
    id: 'loop',
    from: g.getVertexById('v4')!,
    to: g.getVertexById('v4')!,
    labels: ['E'],
    properties: {},
  });

  return g;
};

const H2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';
const VACUOUS = '(a.n IS NULL OR z.n IS NOT NULL OR a.n = z.n)';
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a WITH prefix answered by a rung (item 2977)', () => {
  const g = build();
  const cases: [string, string][] = [
    ['WITH z, count(*) AS c WHERE c > 3', 'RETURN count(*) AS n'],
    ['WITH z, count(*) AS c WHERE c > 3', 'RETURN z.n AS n, c'],
    ['WITH z, count(*) AS c', 'RETURN c, count(*) AS groups'],
    ['WITH a, count(z) AS c', 'RETURN a.n AS n, c ORDER BY c DESC, n LIMIT 5'],
    ['WITH a, count(z) AS c WHERE c >= 4', 'RETURN sum(c) AS s, count(*) AS n'],
    ['WITH z.k AS k, sum(z.n) AS s', 'RETURN k, s ORDER BY s'],
    ['WITH z.k AS k, count(*) AS c WHERE k IS NOT NULL', 'RETURN max(c) AS m'],
    ['WITH z, count(*) AS c', 'MATCH (z)-[:E]->(y:Q) RETURN y.n AS y, sum(c) AS s'],
    ['WITH z, max(a.n) AS hi', 'RETURN hi, count(*) AS c'],
    ['WITH count(*) AS total', 'RETURN total * 2 AS t'],
    // Item 3648: a WITH WHERE that is NULL for some groups (`k` is null on some vertices): UNKNOWN drops the row.
    ['WITH z.k AS k, count(*) AS c WHERE k > 0', 'RETURN count(*) AS n, sum(c) AS s'],
  ];

  for (const [w, rest] of cases) {
    const text = `${H2} ${w} ${rest}`;

    test(text, () => {
      const oracle = `${H2} WHERE ${VACUOUS} ${w} ${rest}`;

      expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
    });
  }

  test('one hop, and a three-hop chain', () => {
    for (const [m, w, rest] of [
      ['MATCH (a:P)-[:E]->(z:P)', 'WITH z, count(*) AS c WHERE c > 1', 'RETURN count(*) AS n'],
      [
        'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:Q)',
        'WITH z, count(*) AS c',
        'RETURN sum(c) AS s, count(*) AS n',
      ],
    ]) {
      expect(bag([...query(g, `${m} ${w} ${rest}`)])).toEqual(
        bag([...query(g, `${m} WHERE ${VACUOUS} ${w} ${rest}`)]),
      );
    }
  });

  test('not vacuous: the WITH WHERE removes groups', () => {
    const all = [...query(g, `${H2} WITH z, count(*) AS c RETURN count(*) AS n`)];
    const some = [...query(g, `${H2} WITH z, count(*) AS c WHERE c > 3 RETURN count(*) AS n`)];

    expect((some[0] as { n: number }).n).toBeLessThan((all[0] as { n: number }).n);
    expect((some[0] as { n: number }).n).toBeGreaterThan(0);
  });

  // Item 3004: a WITH that sorts and pages over its OWN columns — top-k then another clause.
  test('a sorted, paged WITH (top-k) feeding later clauses', () => {
    for (const [w, rest] of [
      [
        'WITH z, count(*) AS c ORDER BY c DESC, z.n LIMIT 5',
        'MATCH (z)-[:E]->(y) RETURN count(*) AS n',
      ],
      ['WITH z, count(*) AS c ORDER BY c DESC, z.n LIMIT 5', 'RETURN z.n AS n, c'],
      ['WITH a, count(z) AS c ORDER BY c, a.n SKIP 2 LIMIT 4', 'RETURN sum(c) AS s, count(*) AS n'],
      ['WITH z.k AS k, count(*) AS c ORDER BY k DESC LIMIT 2', 'RETURN k, c'],
      ['WITH z, count(*) AS c ORDER BY c DESC, z.n SKIP 3', 'RETURN count(*) AS n, sum(c) AS s'],
    ] as const) {
      const text = `${H2} ${w} ${rest}`;

      expect(`${text} ${JSON.stringify(bag([...query(g, text)]))}`).toBe(
        `${text} ${JSON.stringify(bag([...query(g, `${H2} WHERE ${VACUOUS} ${w} ${rest}`)]))}`,
      );
    }
  });

  test('the route: compiled for an aggregating WITH (sorted over its columns too), not DISTINCT, plain, or a sort on a dropped variable', () => {
    expect(routes(`${H2} WITH z, count(*) AS c RETURN c`).withPrefix).not.toBeNull();
    expect(
      routes(`${H2} WITH z, count(*) AS c ORDER BY c DESC, z.n LIMIT 3 RETURN c`).withPrefix,
    ).not.toBeNull();

    for (const text of [
      `${H2} WITH z.k AS k, count(*) AS c ORDER BY z.n LIMIT 3 RETURN c`,
      `${H2} WITH DISTINCT z, count(*) AS c RETURN c`,
      `${H2} WITH z RETURN count(*) AS c`,
      `${H2} RETURN count(*) AS c`,
    ]) {
      expect(`${text} ${routes(text).withPrefix === null}`).toBe(`${text} true`);
    }
  });
});
