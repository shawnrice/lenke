// Item 2972 census: the TS GQL engine, first round since items 2918-2938. Same 50,000-node, fanout-4 fixture as the
// Gremlin censuses (2944-2967). ONLY=<substring> runs the matching rows alone, each in its own process.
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
const H3 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ';
const shapes: [string, string][] = [
  ['3h count(*)', `${H3}RETURN count(*) AS c`],
  ['3h count(DISTINCT z)', `${H3}RETURN count(DISTINCT z) AS c`],
  ['3h sum(z.n)', `${H3}RETURN sum(z.n) AS s`],
  ['3h WHERE a <> z count', `${H3}WHERE a <> z RETURN count(*) AS c`],
  ['2h WHERE a <> z sum(z.n)', `${H2}WHERE a <> z RETURN sum(z.n) AS s`],
  [
    '2h z.k, count(*) ORDER BY 2 DESC LIMIT 5',
    `${H2}RETURN z.k AS k, count(*) AS c ORDER BY c DESC, k LIMIT 5`,
  ],
  ['2h a.k, count(DISTINCT z)', `${H2}RETURN a.k AS k, count(DISTINCT z) AS c`],
  ['2h edge sum(r.w)', 'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) RETURN sum(r.w) AS s'],
  [
    '2h edge filter count',
    'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P) WHERE r1.w > 2 AND r2.w > 2 RETURN count(*) AS c',
  ],
  [
    '2h z.n ORDER BY DESC SKIP 10 LIMIT 10',
    `${H2}RETURN z.n AS n ORDER BY n DESC SKIP 10 LIMIT 10`,
  ],
  ['2h DISTINCT z.k', `${H2}RETURN DISTINCT z.k AS k`],
  ['2h collect(z.n) size', `${H2}RETURN size(collect(z.n)) AS c`],
  ['var-length ->{1,3} count', 'MATCH (a:P)-[:E]->{1,3}(z:P) RETURN count(*) AS c'],
  ['2h coalesce(z.k,-1) sum', `${H2}RETURN sum(coalesce(z.k, -1)) AS s`],
  [
    'OPTIONAL MATCH count',
    'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:P)-[:E]->(z:P) RETURN count(z) AS c',
  ],
  ['3h z.n max (ctl)', `${H3}RETURN max(z.n) AS m`],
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
