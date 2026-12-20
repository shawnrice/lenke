// Item 3100 audit (TS GQL, 200,000 nodes / fanout 8, every vertex labelled P): each pair is ONE question, spelled with
// the vacuous label and without it. A ratio far from 1 is item 3099's defect (a per-element test of a vacuous label).
// PAIR=<substr> selects pairs.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

const g = new Graph();
const N = 200000;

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

const pairs: [string, string, string][] = [
  [
    '1h count',
    'MATCH (a:P)-[:E]->(z:P) RETURN count(*) AS c',
    'MATCH (a)-[:E]->(z) RETURN count(*) AS c',
  ],
  [
    '2h count',
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN count(*) AS c',
    'MATCH (a)-[:E]->(b)-[:E]->(z) RETURN count(*) AS c',
  ],
  [
    '1h z.k grouped',
    'MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k, count(*) AS c',
    'MATCH (a)-[:E]->(z) RETURN z.k AS k, count(*) AS c',
  ],
  [
    '1h a.k grouped',
    'MATCH (a:P)-[:E]->(z:P) RETURN a.k AS k, count(*) AS c',
    'MATCH (a)-[:E]->(z) RETURN a.k AS k, count(*) AS c',
  ],
  [
    '2h z.k grouped',
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN z.k AS k, count(*) AS c',
    'MATCH (a)-[:E]->(b)-[:E]->(z) RETURN z.k AS k, count(*) AS c',
  ],
  [
    '1h sum(z.n)',
    'MATCH (a:P)-[:E]->(z:P) RETURN sum(z.n) AS s',
    'MATCH (a)-[:E]->(z) RETURN sum(z.n) AS s',
  ],
  [
    '1h count DISTINCT z',
    'MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT z) AS c',
    'MATCH (a)-[:E]->(z) RETURN count(DISTINCT z) AS c',
  ],
  [
    '2h count DISTINCT z',
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN count(DISTINCT z) AS c',
    'MATCH (a)-[:E]->(b)-[:E]->(z) RETURN count(DISTINCT z) AS c',
  ],
  [
    '1h DISTINCT z.k',
    'MATCH (a:P)-[:E]->(z:P) RETURN DISTINCT z.k AS k',
    'MATCH (a)-[:E]->(z) RETURN DISTINCT z.k AS k',
  ],
  [
    '1h r.w sum',
    'MATCH (a:P)-[r:E]->(z:P) RETURN sum(r.w) AS s',
    'MATCH (a)-[r:E]->(z) RETURN sum(r.w) AS s',
  ],
  [
    '1h WHERE z.k=1 count',
    'MATCH (a:P)-[:E]->(z:P) WHERE z.k = 1 RETURN count(*) AS c',
    'MATCH (a)-[:E]->(z) WHERE z.k = 1 RETURN count(*) AS c',
  ],
  [
    'OPTIONAL count',
    'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) RETURN count(z) AS c',
    'MATCH (a) OPTIONAL MATCH (a)-[:E]->(z) RETURN count(z) AS c',
  ],
  [
    'EXISTS count',
    'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(:P) } RETURN count(*) AS c',
    'MATCH (a) WHERE EXISTS { (a)-[:E]->() } RETURN count(*) AS c',
  ],
  [
    'undirected 1h grouped',
    'MATCH (a:P)-[:E]-(z:P) RETURN z.k AS k, count(*) AS c',
    'MATCH (a)-[:E]-(z) RETURN z.k AS k, count(*) AS c',
  ],
  [
    '1h ORDER LIMIT',
    'MATCH (a:P)-[:E]->(z:P) RETURN z.n AS n ORDER BY n DESC LIMIT 10',
    'MATCH (a)-[:E]->(z) RETURN z.n AS n ORDER BY n DESC LIMIT 10',
  ],
  [
    'node count k',
    'MATCH (a:P) RETURN a.k AS k, count(*) AS c',
    'MATCH (a) RETURN a.k AS k, count(*) AS c',
  ],
];
const only = process.env.PAIR;
const time = (text: string): number => {
  void [...query(g, text)];
  const ts: number[] = [];

  for (let r = 0; r < 3; r++) {
    const t0 = performance.now();

    void [...query(g, text)];
    ts.push(performance.now() - t0);
  }

  return ts.sort((x, y) => x - y)[1];
};

for (const [name, labelled, bare] of pairs) {
  if (only !== undefined && !name.includes(only)) {
    continue;
  }

  const l = time(labelled);
  const b = time(bare);

  console.log(
    l.toFixed(1).padStart(9),
    b.toFixed(1).padStart(9),
    (l / b).toFixed(2).padStart(6),
    name,
  );
}
