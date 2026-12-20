// Item 3112 probe (TS GQL, the census-3089 fixture in MIXED mode): heap retained after ONE labelled query, measured
// after a forced GC on both sides. `labels` materializes a mutable Set per single-label vertex it reads; `labelSet`
// does not. Q=<query text>.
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

const text = process.env.Q ?? 'MATCH (a:P)-[r:E]->(z:P) RETURN r.w AS w, count(*) AS c';
const heap = (): number => {
  Bun.gc(true);

  return process.memoryUsage().heapUsed / 1048576;
};
const before = heap();

void [...query(g, text)];

const after = heap();

console.log(
  before.toFixed(1).padStart(9),
  after.toFixed(1).padStart(9),
  (after - before).toFixed(1).padStart(8),
  text,
);
