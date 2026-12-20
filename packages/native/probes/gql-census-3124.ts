// Item 3124 census (TS GQL, 200,000 nodes / fanout 8, MIXED: `P` is NOT vacuous): a fresh round of shapes the 3089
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
  ['vl 1..2 count', 'MATCH (a:P)-[:E]->{1,2}(z:P) RETURN count(*) AS c'],
  ['vl 1..3 DISTINCT z count', 'MATCH (a:P {k: 1})-[:E]->{1,3}(z) RETURN count(DISTINCT z) AS c'],
  ['EXISTS hop count', 'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(:Q) } RETURN count(*) AS c'],
  ['COUNT subquery > 2', 'MATCH (a:P) WHERE COUNT { (a)-[:E]->() } > 2 RETURN count(*) AS c'],
  ['COUNT subquery grouped', 'MATCH (a:P) RETURN COUNT { (a)-[:E]->() } AS d, count(*) AS c'],
  ['OPTIONAL count(z)', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(z:Q) RETURN count(z) AS c'],
  ['OPTIONAL grouped', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(z) RETURN a.k AS k, count(z) AS c'],
  ['multi-type 1h count', 'MATCH (a:P)-[:E|F]->(z:Q) RETURN count(*) AS c'],
  [
    'multi-type 2h z.k grouped',
    'MATCH (a:P)-[:E|F]->(b)-[:E|F]->(z:Q) RETURN z.k AS k, count(*) AS c',
  ],
  [
    '3h count DISTINCT z',
    'MATCH (a:Q)-[:F]->(b)-[:F]->(c)-[:F]->(z) RETURN count(DISTINCT z) AS c',
  ],
  ['undirected 2h count', 'MATCH (a:Q)-[:F]-(b)-[:F]-(z:Q) RETURN count(*) AS c'],
  [
    'ORDER BY count DESC LIMIT',
    'MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k, count(*) AS c ORDER BY c DESC LIMIT 5',
  ],
  [
    'CASE key grouped',
    'MATCH (a:P)-[:E]->(z:P) RETURN CASE WHEN z.n % 2 = 0 THEN 0 ELSE 1 END AS par, count(*) AS c',
  ],
  ['collect size', 'MATCH (a:Q)-[:F]->(z) WITH a, collect(z.n) AS l RETURN avg(size(l)) AS m'],
  ['UNWIND sum', 'UNWIND range(1, 200000) AS x RETURN sum(x) AS s'],
  [
    'WITH filter then hop',
    'MATCH (a:P) WHERE a.k = 3 WITH a MATCH (a)-[:E]->(z) RETURN count(z) AS c',
  ],
  ['2h sum(r.w) edge prop', 'MATCH (a:Q)-[r:F]->(b)-[s:F]->(z) RETURN sum(r.w + s.w) AS t'],
  ['1h min(a.n) by z.k', 'MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k, min(a.n) AS m'],
  ['1h DISTINCT a.k, z.k', 'MATCH (a:P)-[:E]->(z:P) RETURN DISTINCT a.k AS j, z.k AS k'],
  ['node scan ORDER LIMIT', 'MATCH (a:P) RETURN a.n AS n ORDER BY a.k, n DESC LIMIT 10'],
];
const only = process.env.ONLY;

for (const [name, text] of rows) {
  if (only !== undefined && !name.includes(only)) {
    continue;
  }

  try {
    const out = [...query(g, text)];
    const ts: number[] = [];

    for (let r = 0; r < 3; r++) {
      const t0 = performance.now();

      void [...query(g, text)];
      ts.push(performance.now() - t0);
    }

    ts.sort((x, y) => x - y);
    console.log(ts[1].toFixed(1).padStart(9), String(out.length).padStart(7), name);
  } catch (error) {
    console.log('    ERROR', String(error).slice(0, 80).padStart(7), name);
  }
}
