// Item 3136 census (rows replaced; fixture and harness are 3124's). Item 3124 census (TS GQL, 200,000 nodes / fanout 8, MIXED: `P` is NOT vacuous): a fresh round of shapes the 3089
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
    properties: i % 7 === 0 ? { n: i } : { k: i % 97, n: i },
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
  ['2h count b (ctl)', 'MATCH (a:Q)-[:E]->(b)-[:E]->(z:Q) RETURN count(b) AS c'],
  [
    'WITH count(*) then filter (ctl)',
    'MATCH (a:P)-[:E]->(z) WITH a, count(*) AS d WHERE d > 9 RETURN count(*) AS c',
  ],
  [
    '2h size(collect(DISTINCT)) by a.k',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(z) RETURN a.k AS k, size(collect(DISTINCT z.k)) AS s',
  ],
  [
    '2h count(DISTINCT) by a.k',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(z) RETURN a.k AS k, count(DISTINCT z.k) AS s',
  ],
  [
    '1h size(collect(z.n)) by a.k',
    'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, size(collect(z.n)) AS s',
  ],
  ['1h count(z.n) by a.k', 'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, count(z.n) AS s'],
  ['1h r inline {w: 3} count', 'MATCH (a:P)-[r:E {w: 3}]->(z) RETURN count(*) AS c'],
  ['1h WHERE r.w = 3 count', 'MATCH (a:P)-[r:E]->(z) WHERE r.w = 3 RETURN count(*) AS c'],
  ['1h a.n >= z.n (Q,in) count', 'MATCH (a:Q)<-[:E]-(z) WHERE z.n >= a.n RETURN count(*) AS c'],
  [
    '3-cycle as WHERE a = z',
    'MATCH (a:Q)-[:F]->(b)-[:F]->(c)-[:F]->(z) WHERE a = z RETURN count(*) AS c',
  ],
  ['1h count by r.w (2992)', 'MATCH (a:P)-[r:E]->(z) RETURN r.w AS w, count(*) AS c'],
  ['1h avg(z.n) by a.k', 'MATCH (a:P)-[:E]->(z:P) RETURN a.k AS k, avg(z.n) AS m'],
  ['count DISTINCT a.k', 'MATCH (a:P) RETURN count(DISTINCT a.k) AS c'],
  ['node k IN list count', 'MATCH (a:P) WHERE a.k IN [1, 2, 3] RETURN count(*) AS c'],
  ['1h a.n < z.n count', 'MATCH (a:P)-[:E]->(z:P) WHERE a.n < z.n RETURN count(*) AS c'],
  ['1h r.w > 2 count', 'MATCH (a:P)-[r:E]->(z) WHERE r.w > 2 RETURN count(*) AS c'],
  ['2h a <> z count', 'MATCH (a:P)-[:E]->(b)-[:E]->(z) WHERE a <> z RETURN count(*) AS c'],
  ['2h max(z.n) by a.k', 'MATCH (a:P)-[:E]->(b)-[:E]->(z) RETURN a.k AS k, max(z.n) AS m'],
  ['1h z.n ORDER DESC LIMIT', 'MATCH (a:P)-[:E]->(z) RETURN z.n AS n ORDER BY n DESC LIMIT 10'],
  [
    'OPTIONAL 2h count(z)',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(z) RETURN count(z) AS c',
  ],
  ['NOT EXISTS hop count', 'MATCH (a:P) WHERE NOT EXISTS { (a)-[:F]->() } RETURN count(*) AS c'],
  [
    'collect DISTINCT size grouped',
    'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, size(collect(DISTINCT z.k)) AS s',
  ],
  [
    'UNION ALL counts',
    'MATCH (a:Q) RETURN count(*) AS c UNION ALL MATCH (a:P) RETURN count(*) AS c',
  ],
  [
    'WITH count then filter',
    'MATCH (a:P)-[:E]->(z) WITH a, count(z) AS d WHERE d > 9 RETURN count(a) AS c',
  ],
  ['1h sum(z.n) by r.w', 'MATCH (a:P)-[r:E]->(z) RETURN r.w AS w, sum(z.n) AS s'],
  ['2h count DISTINCT b', 'MATCH (a:Q)-[:E]->(b)-[:E]->(z:Q) RETURN count(DISTINCT b) AS c'],
  ['3-cycle count', 'MATCH (a:Q)-[:F]->(b)-[:F]->(c)-[:F]->(a) RETURN count(*) AS c'],
  [
    'node range ORDER LIMIT',
    'MATCH (a:P) WHERE a.n > 1000 AND a.n < 50000 RETURN a.n AS n ORDER BY n DESC LIMIT 5',
  ],
  [
    '1h z.k grouped HAVING-ish',
    'MATCH (a:P)-[:E]->(z) WITH z.k AS k, count(*) AS c WHERE c > 16000 RETURN k, c',
  ],
  [
    '1h count(DISTINCT z.k) by a.k',
    'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, count(DISTINCT z.k) AS c',
  ],
  ['2h a.k = z.k count', 'MATCH (a:P)-[:E]->(b)-[:E]->(z) WHERE a.k = z.k RETURN count(*) AS c'],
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
