// Item 2975 census: a second TS GQL round, after items 2972-2974. ONLY=<substring> runs the matching rows alone.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

const g = new Graph();
const N = 50000;

for (let i = 0; i < N; i++) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 7 === 0 ? { n: i } : { k: i % 97, n: i },
  });
}

for (let e = 0; e < N * 4; e++) {
  const i = e % N;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / N) * 2654435761) % N}`)!,
    labels: ['E'],
    properties: { w: e % 5 },
  });
}

const H2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
const shapes: [string, string][] = [
  [
    'grouped edge z.k, sum(r.w)',
    'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) RETURN z.k AS k, sum(r.w) AS s',
  ],
  [
    'grouped edge a.k, count(*) filtered',
    'MATCH (a:P)-[r1:E]->(b:P)-[:E]->(z:P) WHERE r1.w > 2 RETURN a.k AS k, count(*) AS c',
  ],
  [
    'WITH z, count(*) WHERE c > 3 count',
    `${H2}WITH z, count(*) AS c WHERE c > 3 RETURN count(*) AS n`,
  ],
  [
    'WITH a, count(z) ORDER BY LIMIT',
    `${H2}WITH a, count(z) AS c RETURN a.n AS n, c ORDER BY c DESC, n LIMIT 5`,
  ],
  [
    'OPTIONAL MATCH z.k grouped',
    `MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:P)-[:E]->(z:P) RETURN a.k AS k, count(z) AS c`,
  ],
  [
    'UNION ALL two counts',
    `${H2}RETURN count(*) AS c UNION ALL MATCH (a:P)-[:E]->(z:P) RETURN count(*) AS c`,
  ],
  [
    'degree top-k',
    'MATCH (a:P)-[:E]->(z:P) RETURN a.n AS n, count(*) AS d ORDER BY d DESC, n LIMIT 10',
  ],
  ['2h a.k, count(*) WHERE a <> z', `${H2}WHERE a <> z RETURN a.k AS k, count(*) AS c`],
  ['2h z.k, count(*) WHERE a <> z', `${H2}WHERE a <> z RETURN z.k AS k, count(*) AS c`],
  ['2h DISTINCT z WHERE a <> z count', `${H2}WHERE a <> z RETURN count(DISTINCT z) AS c`],
  ['in-degree histogram', 'MATCH (a:P)<-[:E]-(z:P) WITH a, count(z) AS d RETURN d, count(*) AS c'],
  ['2h avg(z.n) grouped by b.k', `${H2}RETURN b.k AS k, avg(z.n) AS m`],
  ['3h z.n max (ctl)', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) RETURN max(z.n) AS m'],
];

for (const [name, text] of shapes.filter(([n]) => n.includes(process.env.ONLY ?? ''))) {
  const f = () => [...query(g, text)];
  const ts: number[] = [];

  try {
    f();
  } catch (error) {
    console.log(name.padEnd(42), 'RAISES', String(error).slice(0, 70));
    continue;
  }

  for (let r = 0; r < 3; r++) {
    const s = performance.now();

    f();
    ts.push(performance.now() - s);
  }

  ts.sort((x, y) => x - y);
  console.log(
    name.padEnd(42),
    ts[1].toFixed(1).padStart(9),
    'ms',
    JSON.stringify(f()).slice(0, 40),
  );
}
