import { describe, expect, test } from 'bun:test';

/**
 * Item 3296: a correlated subquery read as a CONSTANT. `freePredicateVars` treated every subquery pattern variable as
 * bound, so `EXISTS { (x)-[:F]->() }` reported no free variable and conjunct classifiers evaluated it ONCE, unbound —
 * `MATCH (a:P)-[:E]->(x) WHERE EXISTS { MATCH (x)-[:F]->() } RETURN count(*)` answered 24 where its rows were 6. The
 * compile-time scope check now records each subquery's outer reads. ORACLE: the same head returning its variables as
 * ROWS, counted (and grouped) in the test, so no count rung can answer both sides.
 */
import { Graph } from '@lenke/core';

import { freePredicateVars } from '../../executor/expr-analysis.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const CASES: [string, string, string | null][] = [
  // [WHERE-carrying head, the variables to return, a group key column or null]
  [
    'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c:Q) } }',
    'a',
    null,
  ],
  ['MATCH (a:Q) WHERE EXISTS { (a)-[:E]->(b) WHERE b.n > 5 }', 'a', 'a.n'],
  ['MATCH (a:P)-[:E]->(x) WHERE EXISTS { MATCH (x)-[:F]->() }', 'a, x', null],
  ['MATCH (a:P)-[:E]->(x) WHERE NOT EXISTS { MATCH (x)-[:F]->(b:Q) }', 'a, x', null],
  ['MATCH (a:Q)-[:E]->(b) WHERE EXISTS { (b)-[:F]->() }', 'a, b', 'a.n'],
  ['MATCH (a:Q)-[:E]->(b) WHERE NOT EXISTS { (b)-[:F]->() }', 'a, b', 'a.n'],
  ['MATCH (a:Q)-[r:E]->(b) WHERE EXISTS { (b)-[:F]->() } AND r.w > 1', 'a, b', null],
  ['MATCH (a:P) WHERE COUNT { (a)-[:E]->() } > 1', 'a', null],
];

const randomGraph = (seed: number): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    // The HIGH bits: an LCG mod 2^31's low bits have a tiny period, and `x % n` on them made 1395 of 1400 edges `F`
    // and left ZERO E two-paths in all 40 graphs (item 3298 measured it; CLAUDE.md's degenerate-fixture rule).
    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: rnd(10) },
    });
  }

  for (let e = 0; e < 45; e += 1) {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${rnd(30)}`)!,
      to: g.getVertexById(`v${rnd(30)}`)!,
      labels: [rnd(4) === 0 ? 'F' : 'E'],
      properties: { w: rnd(5) },
    });
  }

  return g;
};

const answers = (g: Graph, head: string, vars: string, key: string | null): [string, string] => {
  const rows = query(g, `${head} RETURN ${vars}${key === null ? '' : `, ${key} AS gk`}`);

  if (key === null) {
    return [String(rows.length), String(query(g, `${head} RETURN count(*) AS c`)[0].c)];
  }

  const m = new Map<string, number>();

  for (const r of rows) {
    const k = JSON.stringify(r.gk);

    m.set(k, (m.get(k) ?? 0) + 1);
  }

  return [
    JSON.stringify([...m].map(([k, n]) => `${k}:${n}`).toSorted()),
    JSON.stringify(
      query(g, `${head} RETURN ${key} AS k, count(*) AS c`)
        .map((r) => `${JSON.stringify(r.k)}:${String(r.c)}`)
        .toSorted(),
    ),
  ];
};

describe('a correlated subquery is not a constant (item 3296)', () => {
  test('the reproduction: EXISTS anchored on the far end of a hop', () => {
    const g = new Graph();

    for (let i = 0; i < 24; i += 1) {
      g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
    }

    let e = 0;
    const edge = (from: number, to: number, label: string): void => {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${from}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [label],
        properties: {},
      });
    };

    for (let i = 0; i < 24; i += 1) {
      edge(i, (i * 7 + 3) % 24, 'E');

      if (i % 4 === 1) {
        edge(i, (i * 5 + 2) % 24, 'F');
      }
    }

    const head = 'MATCH (a:P)-[:E]->(x) WHERE EXISTS { MATCH (x)-[:F]->() }';
    const notHead = 'MATCH (a:P)-[:E]->(x) WHERE NOT EXISTS { MATCH (x)-[:F]->() }';

    expect(query(g, `${head} RETURN count(*) AS c`)[0].c).toBe(query(g, `${head} RETURN x`).length);
    expect(query(g, `${notHead} RETURN count(*) AS c`)[0].c).toBe(
      query(g, `${notHead} RETURN x`).length,
    );
    expect(query(g, `${head} RETURN x`).length).toBe(6);
  });

  for (const [head, vars, key] of CASES) {
    test(`40 random graphs: ${head}${key === null ? '' : ` grouped by ${key}`}`, () => {
      for (let seed = 1; seed <= 40; seed += 1) {
        const [want, got] = answers(randomGraph(seed), head, vars, key);

        expect(got, `seed ${seed}`).toBe(want);
      }
    });
  }

  test('an unrecorded subquery (built by a pass) reports its pattern variables as possibly free', () => {
    const parsed = parse('MATCH (a) WHERE EXISTS { MATCH (x)-[:F]->(y) } RETURN a') as {
      parts: readonly { clauses: readonly { where?: Parameters<typeof freePredicateVars>[0] }[] }[];
    };
    const where = parsed.parts[0].clauses[0].where!;

    expect([...freePredicateVars(where)].toSorted()).toEqual(['x', 'y']);
  });
});
