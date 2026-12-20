// Item 3113 probe (TS Gremlin, the census-3089 fixture in MIXED mode): one labelled traversal per process, its warm
// time (median of 5) and the heap it RETAINS after one run, post-GC. `labels` materializes a mutable Set per
// single-label vertex it reads; `labelSet` does not. T=<row name>.
import { Graph } from '@lenke/core';
import { E, V, both, count, hasLabel, out, traversal, values } from '@lenke/gremlin';
import { run } from '@lenke/gremlin';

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

const rows: Record<string, () => unknown> = {
  'V.hasLabel(P).out.hasLabel(P).count': () =>
    traversal(V(), hasLabel('P'), out('E'), hasLabel('P'), count()),
  'V.hasLabel(P).values(k)': () => traversal(V(), hasLabel('P'), values('k')),
  'V.out.hasLabel(P).values(n)': () => traversal(V(), out('E'), hasLabel('P'), values('n')),
  'V.both.hasLabel(P).count': () => traversal(V(), both('E'), hasLabel('P'), count()),
  'V.hasLabel(P,Q).values(k)': () => traversal(V(), hasLabel('P', 'Q'), values('k')),
  'V.out.hasLabel(P,Q).count': () => traversal(V(), out('E'), hasLabel('P', 'Q'), count()),
  'E.hasLabel(E).values(w)': () => traversal(E(), hasLabel('E'), values('w')),
};
const name = process.env.T ?? 'V.hasLabel(P).out.hasLabel(P).count';
const tr = rows[name]();
const heap = (): number => {
  Bun.gc(true);

  return process.memoryUsage().heapUsed / 1048576;
};
const before = heap();

void [...run(tr as never, g)];

const retained = heap() - before;
const ts: number[] = [];

for (let r = 0; r < 5; r++) {
  const s = performance.now();

  void [...run(tr as never, g)];
  ts.push(performance.now() - s);
}

ts.sort((x, y) => x - y);
console.log(retained.toFixed(1).padStart(8), ts[2].toFixed(1).padStart(9), name);
