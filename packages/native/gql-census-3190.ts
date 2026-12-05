// Item 3190 census (rows replaced; fixture and harness are 3144's): edge-property filters, cross-variable WHERE, NOT label, IS NULL, CASE sums, DISTINCT projections, ORDER BY an aggregate, string min/max, stddev, var-length {2,3}. Item 3179 census (rows replaced; fixture and harness are 3144's). Item 3156 census (rows replaced; fixture and harness are 3144's). Item 3144 census (fixture = 3124's plus a string property `s`; rows: families 3089 / 3124 / 3136 did not cover). Item 3124 census (TS GQL, 200,000 nodes / fanout 8, MIXED: `P` is NOT vacuous): a fresh round of shapes the 3089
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
    'NE1 NOT EXISTS edge filter count',
    'MATCH (a:P) WHERE NOT EXISTS { (a)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
  ],
  [
    'NE2 EXISTS edge filter count (3193)',
    'MATCH (a:P) WHERE EXISTS { (a)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
  ],
  [
    'NE3 NOT EXISTS plain hop count',
    'MATCH (a:P) WHERE NOT EXISTS { (a)-[:E]->() } RETURN count(*) AS c',
  ],
  ['K1 clause WHERE r.w = 2 count', 'MATCH (a:P)-[r:F]->(z) WHERE r.w = 2 RETURN count(*) AS c'],
  ['K2 unlabelled start r.w = 2', 'MATCH (a)-[r:F WHERE r.w = 2]->(z) RETURN count(*) AS c'],
  ['K3 hop count no filter', 'MATCH (a:P)-[r:F]->(z) RETURN count(*) AS c'],
  ['C1 count(z.n) by a.k (G2 twin)', 'MATCH (a:Q)-[:F]->(z) RETURN a.k AS k, count(z.n) AS c'],
  ['M1 z.k min(r.w) (E3 twin)', 'MATCH (a:Q)-[r:F]->(z) RETURN z.k AS k, min(r.w) AS m'],
  ['M2 a.k min(r.w)', 'MATCH (a:Q)-[r:F]->(z) RETURN a.k AS k, min(r.w) AS m'],
  ['M3 z.k sum(r.w)', 'MATCH (a:Q)-[r:F]->(z) RETURN z.k AS k, sum(r.w) AS m'],
  ['M4 z.k count(*)', 'MATCH (a:Q)-[r:F]->(z) RETURN z.k AS k, count(*) AS m'],
  ['M5 min(r.w) ungrouped', 'MATCH (a:Q)-[r:F]->(z) RETURN min(r.w) AS m'],
  ['L1 label expr P&!Q count', 'MATCH (a:P&!Q) RETURN count(*) AS c'],
  ['L2 label P&Q count', 'MATCH (a:P&Q) RETURN count(*) AS c'],
  ['L3 WHERE a:Q count', 'MATCH (a:P) WHERE a:Q RETURN count(*) AS c'],
  [
    'Z1 group z.n count(*) ORDER LIMIT',
    'MATCH (a:P)-[:F]->(z) RETURN z.n AS n, count(*) AS c ORDER BY c DESC, n LIMIT 3',
  ],
  ['Z2 group z.n count(a) no order', 'MATCH (a:P)-[:F]->(z) RETURN z.n AS n, count(a) AS c'],
  [
    'Z3 group z.k count(a) ORDER LIMIT',
    'MATCH (a:P)-[:F]->(z) RETURN z.k AS k, count(a) AS c ORDER BY c DESC, k LIMIT 3',
  ],
  [
    'Y1 EXISTS edge filter',
    'MATCH (a:P) WHERE EXISTS { MATCH (a)-[r:E]->() WHERE r.w > 2 } RETURN count(*) AS c',
  ],
  [
    'Y2 inline edge WHERE DISTINCT a',
    'MATCH (a:P)-[r:E WHERE r.w > 2]->(z) RETURN count(DISTINCT a) AS c',
  ],
  ['Y3 edge filter count(*)', 'MATCH (a:P)-[r:E]->(z) WHERE r.w > 2 RETURN count(*) AS c'],
  ['E1 edge prop filter count', 'MATCH (a:P)-[r:F WHERE r.w = 2]->(z) RETURN count(*) AS c'],
  [
    'E2 edge prop range count DISTINCT a',
    'MATCH (a:P)-[r:E]->(z) WHERE r.w > 2 RETURN count(DISTINCT a) AS c',
  ],
  ['E3 min(r.w) by z.k', 'MATCH (a:Q)-[r:F]->(z) RETURN z.k AS k, min(r.w) AS m'],
  [
    'E4 2h edge props equal',
    'MATCH (a:Q)-[r:F]->(b)-[s:F]->(c) WHERE r.w = s.w RETURN count(*) AS c',
  ],
  ['X1 cross-var n compare', 'MATCH (a:P)-[:F]->(z) WHERE z.n > a.n RETURN count(*) AS c'],
  ['X2 cross-var k equal', 'MATCH (a:P)-[:F]->(z) WHERE a.k = z.k RETURN count(*) AS c'],
  ['N1 NOT label count', 'MATCH (a:P) WHERE NOT a:Q RETURN count(*) AS c'],
  ['N2 IS NULL count', 'MATCH (a:P) WHERE a.k IS NULL RETURN count(*) AS c'],
  ['N3 hop IS NOT NULL count', 'MATCH (a:Q)-[:F]->(z) WHERE z.k IS NOT NULL RETURN count(*) AS c'],
  ['S1 CASE sum', 'MATCH (a:Q)-[:F]->(z) RETURN sum(CASE WHEN z.k > 50 THEN 1 ELSE 0 END) AS c'],
  ['S2 DISTINCT z.k', 'MATCH (a:Q)-[:F]->(z) RETURN DISTINCT z.k AS k'],
  [
    'S3 group ORDER BY count DESC LIMIT',
    'MATCH (a:P) RETURN a.s AS s, count(*) AS c ORDER BY c DESC LIMIT 5',
  ],
  ['S4 string min max', 'MATCH (a:P) RETURN min(a.s) AS lo, max(a.s) AS hi'],
  ['S5 stddev_pop', 'MATCH (a:P) RETURN stddev_pop(a.n) AS sd'],
  ['S6 avg node', 'MATCH (a:Q) RETURN avg(a.n) AS m'],
  ['V1 vl {2,3} count', 'MATCH (a:Q)-[:F]->{2,3}(z) RETURN count(*) AS c'],
  ['V2 vl {1,2} sum z.n', 'MATCH (a:Q)-[:F]->{1,2}(z) RETURN sum(z.n) AS s'],
  [
    'O1 OPTIONAL WHERE count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(z) WHERE z.k = 1 RETURN count(z) AS c',
  ],
  ['T1 triangle Q', 'MATCH (a:Q)-[:F]->(b)-[:F]->(c)-[:F]->(a) RETURN count(*) AS c'],
  [
    'G1 group by z, count a, ORDER BY LIMIT',
    'MATCH (a:P)-[:F]->(z) RETURN z.n AS n, count(a) AS c ORDER BY c DESC, n LIMIT 3',
  ],
  ['G2 collect size by a.k', 'MATCH (a:Q)-[:F]->(z) RETURN a.k AS k, size(collect(z.n)) AS c'],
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
