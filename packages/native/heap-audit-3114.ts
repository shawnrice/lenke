// Item 3114 heap audit: ONE query / traversal / algorithm per process (Q=<row name>), the heap it RETAINS after one run,
// post-GC, on the census-3089 MIXED fixture (200,000 nodes / 1.6M edges). A per-element materialization (item 3112's
// label Sets) shows as tens to hundreds of MB; ordinary result and cache retention as a few.
import { Graph, connectedComponents, degree, labelPropagation, pagerank } from '@lenke/core';
import { query } from '@lenke/gql';
import { V, E, count, hasLabel, label, out, traversal, values, valueMap } from '@lenke/gremlin';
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

const gql = (text: string) => (): unknown => [...query(g, text)].length;
const grem = (tr: unknown) => (): unknown => [...run(tr as never, g)].length;
const rows: Record<string, () => unknown> = {
  'gql labels(a) count': gql('MATCH (a) RETURN labels(a) AS l, count(*) AS c'),
  'gql a.k grouped': gql('MATCH (a:P) RETURN a.k AS k, count(*) AS c'),
  'gql r.w grouped (edge props)': gql('MATCH (a)-[r:E]->(z) RETURN r.w AS w, count(*) AS c'),
  'gql type(r) grouped': gql('MATCH (a)-[r]->(z) RETURN type(r) AS t, count(*) AS c'),
  'gql properties(a) limit': gql('MATCH (a:P) RETURN properties(a) AS p LIMIT 10'),
  'gql a IS LABELED Q count': gql('MATCH (a) WHERE a IS LABELED Q RETURN count(*) AS c'),
  'gql 1h general WHERE': gql('MATCH (a:P)-[:E]->(z:P) WHERE a.n + z.n > 7 RETURN count(*) AS c'),
  'grem V.label groupCount': grem(traversal(V(), label())),
  'grem E.label': grem(traversal(E(), label())),
  'grem V.hasLabel(Q).values(k)': grem(traversal(V(), hasLabel('Q'), values('k'))),
  'grem V.valueMap limit': grem(traversal(V(), valueMap())),
  'grem V.out.count': grem(traversal(V(), out('E'), count())),
  'algo degree': () => degree({}, g),
  'algo connectedComponents': () => connectedComponents({}, g),
  'algo pagerank': () => pagerank({}, g),
  'algo labelPropagation': () => labelPropagation({}, g),
};
const name = process.env.Q ?? 'gql labels(a) count';
const heap = (): number => {
  Bun.gc(true);

  return process.memoryUsage().heapUsed / 1048576;
};
// The build leaves ~37 MB of transient state that the FIRST query releases (measured: every row read about -37 MB
// without this). A trivial query of each language first, so the baseline is the settled graph.
void [...query(g, 'RETURN 1 AS x')];
void [...run(traversal(V(), count()), g)];

// ... and the build's transient state is released only after a MICROTASK / event-loop turn (memory note
// `graph-pinned-until-microtask-drain`), so yield before the baseline.
await new Promise((resolve) => setTimeout(resolve, 0));
heap();

const before = heap();
const result = await rows[name]();
await new Promise((resolve) => setTimeout(resolve, 0));

const retained = heap() - before;

console.log(retained.toFixed(1).padStart(8), String(typeof result).padStart(7), name);
