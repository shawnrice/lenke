// Item 3144 census (fixture = 3124's plus a string property `s`; rows: families 3089 / 3124 / 3136 did not cover). Item 3124 census (TS GQL, 200,000 nodes / fanout 8, MIXED: `P` is NOT vacuous): a fresh round of shapes the 3089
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
  [
    '1h DISTINCT z ORDER no LIMIT (ctl)',
    'MATCH (a:Q)-[:E]->(z) RETURN DISTINCT z.n AS n ORDER BY n',
  ],
  [
    '1h DISTINCT z ORDER DESC SKIP LIMIT',
    'MATCH (a:Q)-[:E]->(z) RETURN DISTINCT z.n AS n ORDER BY n DESC SKIP 20 LIMIT 10',
  ],
  ['1h start-only no far label (ctl)', 'MATCH (a:P)-[:E]->(z) WHERE a.k < 10 RETURN count(*) AS c'],
  ['1h start-only filter (ctl)', 'MATCH (a:P)-[:E]->(z:P) WHERE a.k < 10 RETURN count(*) AS c'],
  ['1h far-only filter (ctl)', 'MATCH (a:P)-[:E]->(z:P) WHERE z.k > 90 RETURN count(*) AS c'],
  ['WITH DISTINCT k count', 'MATCH (a:Q)-[:E]->(z) WITH DISTINCT a.k AS k RETURN count(*) AS c'],
  [
    'WITH k, count(*) count',
    'MATCH (a:Q)-[:E]->(z) WITH a.k AS k, count(*) AS n RETURN count(*) AS c',
  ],
  [
    'WITH collect DISTINCT read',
    'MATCH (a:Q)-[:E]->(z) WITH a.k AS k, collect(DISTINCT z.k) AS ks RETURN k, size(ks) AS s',
  ],
  [
    'RETURN collect DISTINCT size',
    'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, size(collect(DISTINCT z.k)) AS s',
  ],
  ['RETURN count DISTINCT twin', 'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, count(DISTINCT z.k) AS s'],
  ['EXISTS plain (ctl)', 'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(z) } RETURN count(*) AS c'],
  [
    'NOT EXISTS 2h inner WHERE',
    'MATCH (a:Q) WHERE NOT EXISTS { (a)-[:E]->(b)-[:E]->(z) WHERE z.k = 3 } RETURN count(*) AS c',
  ],
  ['node STARTS WITH count', "MATCH (a:P) WHERE a.s STARTS WITH 'ab' RETURN count(*) AS c"],
  ['1h z.s CONTAINS count', "MATCH (a:Q)-[:E]->(z) WHERE z.s CONTAINS 'b' RETURN count(*) AS c"],
  ['node toUpper grouped', 'MATCH (a:P) RETURN toUpper(a.s) AS u, count(*) AS c'],
  [
    '1h sum(CASE) by a.k',
    'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, sum(CASE WHEN z.n > 100000 THEN 1 ELSE 0 END) AS s',
  ],
  [
    '1h count FILTER-ish two keys',
    'MATCH (a:P)-[:E]->(z:P) WHERE a.k < 10 AND z.k > 90 RETURN count(*) AS c',
  ],
  [
    'two MATCH join on key',
    'MATCH (a:Q) MATCH (b:Q) WHERE a.k = b.k AND a.n < 3000 RETURN count(*) AS c',
  ],
  [
    'OPTIONAL MATCH grouped count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(z:Q) RETURN a.k AS k, count(z) AS c',
  ],
  [
    'EXISTS with inner WHERE',
    'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(z) WHERE z.n > 199000 } RETURN count(*) AS c',
  ],
  ['quantified 1..2 z.k grouped', 'MATCH (a:Q)-[:F]->{1,2}(z) RETURN z.k AS k, count(*) AS c'],
  ['UNWIND range sum', 'UNWIND range(1, 200000) AS x RETURN sum(x) AS s'],
  [
    'collect then size per a.k',
    'MATCH (a:P)-[:E]->(z) WITH a.k AS k, collect(z.n) AS ns RETURN k, size(ns) AS s',
  ],
  [
    '1h DISTINCT z ORDER LIMIT',
    'MATCH (a:Q)-[:E]->(z) RETURN DISTINCT z.n AS n ORDER BY n LIMIT 10',
  ],
  ['2h max by middle key', 'MATCH (a:Q)-[:E]->(b)-[:E]->(z) RETURN b.k AS k, max(z.n) AS m'],
  [
    'node min/max/avg one pass',
    'MATCH (a:P) RETURN min(a.n) AS lo, max(a.n) AS hi, avg(a.n) AS av',
  ],
  ['1h count by labels(z)', 'MATCH (a:Q)-[:E]->(z) RETURN labels(z) AS l, count(*) AS c'],
  [
    'node n % 2 = 0 AND k IN list',
    'MATCH (a:P) WHERE a.n % 2 = 0 AND a.k IN [1, 2, 3, 4, 5] RETURN count(*) AS c',
  ],
  ['1h edge w sum by z.k', 'MATCH (a:Q)-[r:E]->(z) RETURN z.k AS k, sum(r.w) AS s'],
  ['undirected 1h DISTINCT z count', 'MATCH (a:Q)-[:F]-(z) RETURN count(DISTINCT z) AS c'],
  [
    'WITH a.k collect DISTINCT',
    'MATCH (a:Q)-[:E]->(z) WITH a.k AS k, collect(DISTINCT z.k) AS ks RETURN count(*) AS c',
  ],
  [
    '2h path count via LIMIT 1 exists',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(z:Q) WITH a LIMIT 1 RETURN count(*) AS c',
  ],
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
