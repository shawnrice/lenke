// Item 3349 census AR: GQL WRITE throughput (bulk SET / REMOVE / INSERT / DELETE statements), on item 3234's fixture.
// Each row is idempotent or self-cleaning (a pair: create then delete), so the median of 3 repeated runs measures the
// same work; the first run is reported as cold. ONLY=<substring> selects rows. Rows run IN ORDER, sharing one graph.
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
  ['AR1 SET n.z = n.n + 1 over Q', 'MATCH (n:Q) SET n.z = n.n + 1'],
  ['AR2 SET n.k = 5 over Q (overwrite)', 'MATCH (n:Q) SET n.k = 5'],
  ['AR3 SET n.z = 1 over Q WHERE n.n < 30000', 'MATCH (n:Q) WHERE n.n < 30000 SET n.z = 1'],
  ['AR4 SET r.w2 = r.w * 2 over Q-[E]->', 'MATCH (a:Q)-[r:E]->(b) SET r.w2 = r.w * 2'],
  ['AR5 SET n:R label over Q', 'MATCH (n:Q) SET n:R'],
  ['AR6 REMOVE n:R label over Q', 'MATCH (n:Q) REMOVE n:R'],
  ['AR7 REMOVE n.z over Q', 'MATCH (n:Q) REMOVE n.z'],
  ['AR8 INSERT 20k T nodes (UNWIND)', 'FOR i IN range(1, 20000) INSERT (:T {i: i})'],
  ['AR9 DETACH DELETE the T nodes', 'MATCH (t:T) DETACH DELETE t'],
  [
    'AR10 INSERT 20k edges Q -> Q (n < 60000)',
    'MATCH (a:Q) WHERE a.n < 60000 INSERT (a)-[:G {x: 1}]->(a)',
  ],
  ['AR11 DELETE the G edges', 'MATCH ()-[r:G]->() DELETE r'],
  [
    'AR12 SET n.z over a 2-hop reach',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.n < 3000 SET c.z = 2',
  ],
  ['AR13 SET with CASE over Q', 'MATCH (n:Q) SET n.z = CASE WHEN n.k IS NULL THEN 0 ELSE n.k END'],
  ['AR14 SET n += {a: 1, b: 2} over Q', 'MATCH (n:Q) SET n += {a: 1, b: 2}'],
];
const only = process.env.ONLY;

for (const [name, text] of rows) {
  if (only !== undefined && !name.includes(only)) {
    continue;
  }

  try {
    const c0 = performance.now();
    const out0 = [...query(g, text)];
    const cold = performance.now() - c0;
    const ts: number[] = [];

    for (let r = 0; r < 3; r++) {
      const s = performance.now();

      void [...query(g, text)];
      ts.push(performance.now() - s);
    }

    ts.sort((x, y) => x - y);
    console.log(
      ts[1].toFixed(1).padStart(9),
      `cold ${cold.toFixed(1).padStart(7)}`,
      String(out0.length).padStart(7),
      name,
    );
  } catch (error) {
    console.log('    ERROR', String(error).slice(0, 90), name);
  }
}
