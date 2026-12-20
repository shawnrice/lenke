// Item 3102 probe (TS GQL, the census-3089 fixture in MIXED mode): one query per process, its FIRST run (cold: any
// CSR the query builds is paid here) and the median of 5 warm runs. Q=<query text>.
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
    labels: ['E'],
    properties: { w: e % 5 },
  });
}

g.addVertex({ id: 'off-label', labels: ['X'], properties: {} });

const text = process.env.Q ?? 'MATCH (a:P)-[:E]->(z:P) RETURN a.k AS k, count(*) AS c';
let t0 = performance.now();
const rows = [...query(g, text)];
const cold = performance.now() - t0;
const warm: number[] = [];

for (let r = 0; r < 5; r++) {
  t0 = performance.now();
  void [...query(g, text)];
  warm.push(performance.now() - t0);
}

warm.sort((x, y) => x - y);
console.log(
  cold.toFixed(1).padStart(9),
  warm[2].toFixed(1).padStart(9),
  String(rows.length).padStart(6),
  text,
);
