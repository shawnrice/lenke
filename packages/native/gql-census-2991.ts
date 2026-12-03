// Item 2991 census: a fourth TS GQL round, after items 2982-2990. ONLY=<substring> runs the matching rows alone.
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
  ['COUNT{} out-degree per a (sum)', 'MATCH (a:P) RETURN sum(COUNT { (a)-[:E]->() }) AS s'],
  [
    'COUNT{} degree histogram',
    'MATCH (a:P) LET d = COUNT { (a)-[:E]->() } RETURN d, count(*) AS c GROUP BY d',
  ],
  [
    'COUNT{} 2-hop per a, top 5',
    'MATCH (a:Q) RETURN a.n AS n, COUNT { (a)-[:E]->()-[:E]->() } AS d ORDER BY d DESC, n LIMIT 5',
  ],
  ['WHERE COUNT{} > 3 count', 'MATCH (a:P) WHERE COUNT { (a)<-[:E]-() } > 4 RETURN count(*) AS c'],
  [
    'OPTIONAL MATCH WHERE grouped',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k, count(b) AS c',
  ],
  [
    'grouped count ORDER BY LIMIT',
    `${H2}RETURN z.k AS k, count(*) AS c ORDER BY c DESC, k LIMIT 5`,
  ],
  ['CASE inside sum, 2h', `${H2}RETURN sum(CASE WHEN z.n % 2 = 0 THEN 1 ELSE 0 END) AS s`],
  [
    'CASE key grouped, 2h',
    `${H2}RETURN CASE WHEN z.n < 25000 THEN 'lo' ELSE 'hi' END AS h, count(*) AS c`,
  ],
  ['2h count(*) WHERE z.n > a.n', `${H2}WHERE z.n > a.n RETURN count(*) AS c`],
  ['2h collect(DISTINCT z.k) size', `${H2}RETURN size(collect(DISTINCT z.k)) AS s`],
  ['1h edge w histogram', 'MATCH (a:P)-[r:E]->(b:P) RETURN r.w AS w, count(*) AS c'],
  [
    'OPTIONAL unfiltered a.k (ctl)',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, count(b) AS c',
  ],
  [
    'OPTIONAL unfiltered b.k (ctl)',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, count(*) AS c',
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
