// Item 2982 census: a third TS GQL round, after items 2975-2981. ONLY=<substring> runs the matching rows alone.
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
    'UNION ALL grouped',
    `${H2}RETURN z.k AS k, count(*) AS c UNION ALL MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k, count(*) AS c`,
  ],
  ['EXISTS 1-hop filter count', 'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(:Q) } RETURN count(*) AS c'],
  [
    'EXISTS 2-hop filter count',
    'MATCH (a:P) WHERE EXISTS { (a)-[:E]->()-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  [
    'NOT EXISTS 1-hop grouped',
    'MATCH (a:P) WHERE NOT EXISTS { (a)-[:E]->(:Q) } RETURN a.k AS k, count(*) AS c',
  ],
  ['var-length 1..2 grouped', 'MATCH (a:Q)-[:E]->{1,2}(z:P) RETURN z.k AS k, count(*) AS c'],
  ['var-length 1..3 count', 'MATCH (a:Q)-[:E]->{1,3}(z:P) RETURN count(*) AS c'],
  ['collect per start (2h)', `${H2}RETURN a.n AS n, size(collect(z.n)) AS s ORDER BY n LIMIT 3`],
  ['two-pattern join count', 'MATCH (a:Q)-[:E]->(b:P), (b)-[:E]->(z:Q) RETURN count(*) AS c'],
  [
    'CALL subquery count per a',
    'MATCH (a:Q) CALL { WITH a MATCH (a)-[:E]->(z) RETURN count(z) AS d } RETURN sum(d) AS s',
  ],
  ['2h count(DISTINCT a) grouped z.k', `${H2}RETURN z.k AS k, count(DISTINCT a) AS c`],
  ['2h DISTINCT pairs count', `${H2}WITH DISTINCT a, z RETURN count(*) AS c`],
  ['2h min(a.n) grouped by z.k', `${H2}RETURN z.k AS k, min(a.n) AS m`],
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
