// Item 3157 probe: where does item 3105's one-hop level PAGE beat the narrow-label bucket route, by START-label
// coverage? The fixture is the 3124 census graph plus labels L0 (empty), L001 (0.1%), L01 (1%), L05 (5%), L10 (10%),
// L33 (a third) and L50 (half). Each query runs alone (ONLY=<label>); one warm-up, median of 5 timed runs.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

const N = 200000;
const g = new Graph();
const FRACTIONS: [string, number][] = [
  ['L0', 0],
  ['L001', 0.001],
  ['L01', 0.01],
  ['L05', 0.05],
  ['L10', 0.1],
  ['L33', 1 / 3],
  ['L50', 0.5],
];

for (let i = 0; i < N; i++) {
  const labels = ['P'];

  for (const [name, f] of FRACTIONS) {
    // Deterministic spread: vertex i carries Lx when its hashed position falls under the fraction.
    if (((i * 2654435761) % 1000003) / 1000003 < f) {
      labels.push(name);
    }
  }

  g.addVertex({ id: `v${i}`, labels, properties: { n: (i * 7919) % 1000003, k: i % 97 } });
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

const only = process.env.ONLY;

for (const [name] of FRACTIONS) {
  if (only !== undefined && name !== only) {
    continue;
  }

  const text = `MATCH (a:${name})-[:E]->(z) RETURN z ORDER BY z.n LIMIT 5`;
  const first = query(g, text);
  const ts: number[] = [];

  for (let r = 0; r < 5; r++) {
    const s = performance.now();

    void query(g, text);
    ts.push(performance.now() - s);
  }

  ts.sort((x, y) => x - y);
  console.log(
    name.padEnd(5),
    String(g.verticesByLabel.get(name)?.size ?? 0).padStart(7),
    ts[2].toFixed(1).padStart(8),
    String(first.length).padStart(3),
  );
}
