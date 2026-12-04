// Item 3113 probe (core algorithms, the census-3089 fixture): heap RETAINED after one algorithm run with an
// `edgeLabel` filter, post-GC, and the run's time. `Edge.labels` materializes a mutable Set per single-label edge it
// reads; `labelSet` does not. A=<connectedComponents | pagerank>.
import { Graph, connectedComponents, pagerank } from '@lenke/core';

const g = new Graph();
const N = Number(process.env.N ?? 200000);

for (let i = 0; i < N; i++) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i } });
}

for (let e = 0; e < N * 8; e++) {
  const i = e % N;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / N) * 2654435761) % N}`)!,
    labels: ['E'],
    properties: {},
  });
}

const which = process.env.A ?? 'connectedComponents';
const heap = (): number => {
  Bun.gc(true);

  return process.memoryUsage().heapUsed / 1048576;
};
const before = heap();
const t0 = performance.now();

if (which === 'pagerank') {
  await pagerank({ edgeLabel: 'E' }, g);
} else {
  await connectedComponents({ edgeLabel: 'E' }, g);
}

const ms = performance.now() - t0;
const retained = heap() - before;

console.log(retained.toFixed(1).padStart(8), ms.toFixed(1).padStart(9), which);
