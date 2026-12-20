// Item 2997 census: a fifth TS GQL round, after items 2991-2996. ONLY=<substring> runs the matching rows alone.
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
  ['2h WHERE b.n > 25000 count', `${H2}WHERE b.n > 25000 RETURN count(*) AS c`],
  ['2h WHERE b.k = 3 grouped z.k', `${H2}WHERE b.k = 3 RETURN z.k AS k, count(*) AS c`],
  ['two MATCH join count', 'MATCH (a:Q)-[:E]->(b) MATCH (b)-[:E]->(z:Q) RETURN count(*) AS c'],
  [
    '2h RETURN DISTINCT a.k, z.k count',
    `${H2}WITH DISTINCT a.k AS x, z.k AS y RETURN count(*) AS c`,
  ],
  ['2h count(DISTINCT b)', `${H2}RETURN count(DISTINCT b) AS c`],
  [
    '1h top-5 then hop count',
    'MATCH (a:P)<-[:E]-(x) WITH a, count(x) AS d ORDER BY d DESC, a.n LIMIT 5 MATCH (a)-[:E]->(z) RETURN count(*) AS c',
  ],
  ['EXISTS as value grouped', 'MATCH (a:P) RETURN EXISTS { (a)-[:E]->(:Q) } AS e, count(*) AS c'],
  ['UNWIND range count', 'UNWIND range(1, 200000) AS i RETURN count(*) AS c'],
  ['string key grouped 1h', 'MATCH (a:P)-[:E]->(b:P) RETURN toString(b.k) AS k, count(*) AS c'],
  ['2h sum(a.n * z.n) % ', `${H2}RETURN sum(a.n % 7 + z.n % 5) AS s`],
  ['2h WHERE b.k = 3 sum(z.n)', `${H2}WHERE b.k = 3 RETURN sum(z.n) AS s`],
  [
    '3h WHERE b.n > 25000 max(z.n)',
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) WHERE b.n > 25000 RETURN max(z.n) AS m',
  ],
  ['2h WHERE b.k = 3 a.k grouped', `${H2}WHERE b.k = 3 RETURN a.k AS k, count(*) AS c`],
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
