// Item 3126 probe (TS GQL): item 2088's sweep re-run on today's engine. A one-hop labelled `count(*)` at FANOUT=<n>,
// MIXED (`P` and `Q` both live), 200,000 vertices, one query per process: cold first run and median-of-5 warm.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

const g = new Graph();
const N = Number(process.env.N ?? 200000);
const FANOUT = Number(process.env.FANOUT ?? 8);

for (let i = 0; i < N; i++) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
}

for (let e = 0; e < N * FANOUT; e++) {
  const i = e % N;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / N) * 2654435761) % N}`)!,
    labels: ['E'],
    properties: {},
  });
}

g.addVertex({ id: 'off-label', labels: ['X'], properties: {} });

const text = process.env.Q ?? 'MATCH (a:P)-[:E]->(z:Q) RETURN count(*) AS c';
let t0 = performance.now();
const [row] = [...query(g, text)];
const cold = performance.now() - t0;
const warm: number[] = [];

for (let r = 0; r < 5; r++) {
  t0 = performance.now();
  void [...query(g, text)];
  warm.push(performance.now() - t0);
}

warm.sort((x, y) => x - y);
console.log(
  `F=${FANOUT}`,
  cold.toFixed(1).padStart(8),
  warm[2].toFixed(1).padStart(8),
  JSON.stringify(row),
  text,
);
