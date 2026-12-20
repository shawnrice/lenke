// Item 3179 census (rows replaced; fixture and harness are 3144's). Item 3156 census (rows replaced; fixture and harness are 3144's). Item 3144 census (fixture = 3124's plus a string property `s`; rows: families 3089 / 3124 / 3136 did not cover). Item 3124 census (TS GQL, 200,000 nodes / fanout 8, MIXED: `P` is NOT vacuous): a fresh round of shapes the 3089
// census never covered: var-length paths, EXISTS / COUNT subqueries, OPTIONAL aggregates, UNWIND, collect, CASE keys,
// multi-type hops, ORDER BY on an aggregate, WITH chains. One warm-up and the median of 3 timed runs per row;
// ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

const g = new Graph();
const N = Number(process.env.N ?? 200000);

for (let i = 0; i < N; i++) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties:
      i % 7 === 0
        ? { n: i, s: `x${i % 13}` }
        : { k: i % 97, n: i, s: `${'abc'[i % 3]}${'xbz'[(i % 5) % 3]}${i % 11}` },
  });
}

for (let e = 0; e < N * 8; e++) {
  const i = e % N;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / N) * 2654435761) % N}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: { w: e % 5 },
  });
}

// MIXED: one isolated vertex without `P` (no answer moves).
g.addVertex({ id: 'off-label', labels: ['X'], properties: {} });

const rows: [string, string][] = [
  ['W1 degree histogram', 'MATCH (a:P)-[:F]->(z) WITH a, count(z) AS d RETURN d, count(a) AS c'],
  ['W2 max degree', 'MATCH (a:P)-[:F]->(z) WITH a, count(z) AS d RETURN max(d) AS m'],
  [
    'W3 chain with count(*)',
    'MATCH (a:P)-[:F]->(z) WITH a, count(*) AS d WITH d, count(*) AS c RETURN max(c) AS m',
  ],
  ['D1 directed out count', 'MATCH (a:Q)-[:F]->(z) RETURN count(*) AS c'],
  ['D2 directed in count', 'MATCH (a:Q)<-[:F]-(z) RETURN count(*) AS c'],
  ['D3 undirected unlabelled start', 'MATCH (a)-[:F]-(z) RETURN count(*) AS c'],
  ['C1 hop count(z)', 'MATCH (a:Q)-[:F]->(z) RETURN count(z) AS s'],
  [
    'C2 CALL sum of sum',
    'MATCH (a:Q) CALL (a) { MATCH (a)-[:F]->(z) RETURN sum(z.n) AS d } RETURN sum(d) AS s',
  ],
  [
    'C3 CALL count(*)',
    'MATCH (a:Q) CALL (a) { MATCH (a)-[:F]->(z) RETURN count(*) AS d } RETURN sum(d) AS s',
  ],
  [
    'C4 CALL count max',
    'MATCH (a:Q) CALL (a) { MATCH (a)-[:F]->(z) RETURN count(z) AS d } RETURN max(d) AS s',
  ],
  ['R1 vl count(DISTINCT z) (ctl)', 'MATCH (a:Q)-[:F]->{1,2}(z) RETURN count(DISTINCT z) AS c'],
  ['STARTS WITH count', "MATCH (a:P) WHERE a.s STARTS WITH 'a' RETURN count(*) AS c"],
  ['CONTAINS hop count', "MATCH (a:Q)-[:E]->(z) WHERE z.s CONTAINS 'x' RETURN count(*) AS c"],
  ['label disjunction count', 'MATCH (a:Q|X)-[:E]->(z) RETURN count(*) AS c'],
  [
    'OPTIONAL 2h count(z)',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->()-[:F]->(z) RETURN count(z) AS c',
  ],
  ['two-pattern join count', 'MATCH (a:Q)-[:F]->(b), (b)-[:F]->(c:Q) RETURN count(*) AS c'],
  ['2h count(DISTINCT z)', 'MATCH (a:Q)-[:F]->()-[:F]->(z) RETURN count(DISTINCT z) AS c'],
  ['vl min(z.n)', 'MATCH (a:Q)-[:F]->{1,2}(z) RETURN min(z.n) AS m'],
  [
    'ORDER BY aggregate LIMIT',
    'MATCH (a:P)-[:F]->(z) RETURN a.k AS k, count(*) AS c ORDER BY c DESC LIMIT 5',
  ],
  ['size(collect) grouped', 'MATCH (a:Q)-[:F]->(z) RETURN a.k AS k, size(collect(z.n)) AS c'],
  [
    'EXISTS in RETURN sum',
    'MATCH (a:Q) RETURN sum(CASE WHEN EXISTS { (a)-[:F]->(:Q) } THEN 1 ELSE 0 END) AS c',
  ],
  [
    'CASE inside sum hop',
    'MATCH (a:Q)-[:F]->(z) RETURN sum(CASE WHEN z.n > 100000 THEN 1 ELSE 0 END) AS c',
  ],
  [
    'WITH agg chain',
    'MATCH (a:P)-[:F]->(z) WITH a, count(z) AS d WITH d, count(a) AS c RETURN max(c) AS m',
  ],
  [
    'CALL correlated count',
    'MATCH (a:Q) CALL (a) { MATCH (a)-[:F]->(z) RETURN count(z) AS d } RETURN sum(d) AS s',
  ],
  ['FOR list sum', 'FOR x IN [1, 2, 3, 4, 5] RETURN sum(x) AS s'],
  ['2h sum(z.n) where a.k', 'MATCH (a:P)-[:F]->()-[:F]->(z) WHERE a.k = 5 RETURN sum(z.n) AS s'],
  ['hop avg by a.s', 'MATCH (a:Q)-[:F]->(z) RETURN a.s AS s, avg(z.n) AS m'],
  [
    'node DISTINCT a.k, a.s count',
    'MATCH (a:P) WITH DISTINCT a.k AS k, a.s AS s RETURN count(*) AS c',
  ],
  ['reverse hop count by z.k', 'MATCH (a:Q)<-[:F]-(z) RETURN z.k AS k, count(*) AS c'],
  ['undirected count', 'MATCH (a:Q)-[:F]-(z) RETURN count(*) AS c'],
  ['hop z.n IN list count', 'MATCH (a:Q)-[:F]->(z) WHERE z.k IN [1, 2, 3] RETURN count(*) AS c'],
];
const only = process.env.ONLY;

for (const [name, text] of rows) {
  if (only !== undefined && !name.includes(only)) {
    continue;
  }

  try {
    const c0 = performance.now();
    const out = [...query(g, text)];
    const cold = performance.now() - c0;
    const ts: number[] = [];

    for (let r = 0; r < 3; r++) {
      const t0 = performance.now();

      void [...query(g, text)];
      ts.push(performance.now() - t0);
    }

    ts.sort((x, y) => x - y);
    console.log(
      ts[1].toFixed(1).padStart(9),
      process.env.COLD === '1' ? `cold ${cold.toFixed(1).padStart(7)}` : '',
      String(out.length).padStart(7),
      name,
    );
  } catch (error) {
    console.log('    ERROR', String(error).slice(0, 80).padStart(7), name);
  }
}
