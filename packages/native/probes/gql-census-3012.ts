// Item 3012 census: a seventh TS GQL round, after items 3007-3011. ONLY=<substring> runs the matching rows alone.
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
  ['2h min, max, avg of z.n', `${H2}RETURN min(z.n) AS lo, max(z.n) AS hi, avg(z.n) AS m`],
  [
    '1h WITH group WHERE c > 4 count',
    'MATCH (a:P)-[:E]->(b:P) WITH b, count(*) AS c WHERE c > 4 RETURN count(*) AS n',
  ],
  ['2h sum(r.w) over the last edge', 'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) RETURN sum(r.w) AS s'],
  ['1h sum(r.w) grouped by a.k', 'MATCH (a:P)-[r:E]->(b:P) RETURN a.k AS k, sum(r.w) AS s'],
  ['2h z.n IN list count', `${H2}WHERE z.k IN [1, 2, 3] RETURN count(*) AS c`],
  ['2h count(*) a.k = z.k', `${H2}WHERE a.k = z.k RETURN count(*) AS c`],
  ['undirected 1h count by a.k', 'MATCH (a:Q)-[:E]-(b) RETURN a.k AS k, count(*) AS c'],
  ['2h ORDER BY z.n LIMIT 10 rows', `${H2}RETURN z.n AS n ORDER BY n DESC LIMIT 10`],
  [
    'NOT EXISTS 2-hop count',
    'MATCH (a:P) WHERE NOT EXISTS { (a)-[:E]->(:Q)-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  [
    '2h grouped z, top 5 by count',
    `${H2}RETURN z.n AS n, count(*) AS c ORDER BY c DESC, n LIMIT 5`,
  ],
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
