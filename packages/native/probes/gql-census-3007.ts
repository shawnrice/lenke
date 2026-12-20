// Item 3007 census: a sixth TS GQL round, after items 2997-3006. ONLY=<substring> runs the matching rows alone.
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
    '1h two keys a.k, b.k count',
    'MATCH (a:P)-[:E]->(b:P) RETURN a.k AS x, b.k AS y, count(*) AS c',
  ],
  ['2h two keys a.k, z.k count', `${H2}RETURN a.k AS x, z.k AS y, count(*) AS c`],
  [
    '2h z.k count HAVING c > 7000',
    `${H2}RETURN z.k AS k, count(*) AS c GROUP BY k HAVING c > 7000`,
  ],
  ['2h RETURN DISTINCT z.k', `${H2}RETURN DISTINCT z.k AS k`],
  ['2h a.k, count(DISTINCT z.k)', `${H2}RETURN a.k AS k, count(DISTINCT z.k) AS d`],
  ['2h z.k, collect(a.n) size', `${H2}RETURN z.k AS k, size(collect(a.n)) AS s`],
  ['var-length 1..3 grouped z.k', 'MATCH (a:Q)-[:E]->{1,3}(z:P) RETURN z.k AS k, count(*) AS c'],
  ['ANY SHORTEST count from Q', 'MATCH ANY SHORTEST (a:Q)-[:E]->{1,3}(z:P) RETURN count(*) AS c'],
  [
    'OPTIONAL 2h count(*) far filter',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(z) WHERE z.n > 25000 RETURN a.k AS k, count(z) AS c',
  ],
  ['2h ORDER BY sum desc limit', `${H2}RETURN z.k AS k, sum(a.n) AS s ORDER BY s DESC LIMIT 3`],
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
