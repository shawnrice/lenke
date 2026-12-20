// Item 3017 census: an eighth TS GQL round, after items 3012-3016. ONLY=<substring> runs the matching rows alone.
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
  ['1h count + sum(b.n)', 'MATCH (a:P)-[:E]->(b:P) RETURN count(*) AS c, sum(b.n) AS s'],
  ['1h count WHERE b.n > a.n', 'MATCH (a:P)-[:E]->(b:P) WHERE b.n > a.n RETURN count(*) AS c'],
  ['2h a.k, count(DISTINCT z)', `${H2}RETURN a.k AS k, count(DISTINCT z) AS d`],
  ['2h z.k, count(DISTINCT b)', `${H2}RETURN z.k AS k, count(DISTINCT b) AS d`],
  ['2h WITH z, count WHERE c > 20', `${H2}WITH z, count(*) AS c WHERE c > 20 RETURN count(*) AS n`],
  [
    '1h WITH a, collect(b.n) size sum',
    'MATCH (a:P)-[:E]->(b:P) WITH a, collect(b.n) AS xs RETURN sum(size(xs)) AS s',
  ],
  [
    'two MATCH start IN filter count',
    'MATCH (a:P) WHERE a.k IN [1, 2, 3] MATCH (a)-[:E]->(b)-[:E]->(z) RETURN count(*) AS c',
  ],
  [
    '1h a.k, max(b.n) ORDER BY k',
    'MATCH (a:P)-[:E]->(b:P) RETURN a.k AS k, max(b.n) AS m ORDER BY k',
  ],
  ['2h b.k, count(*) (middle key)', `${H2}RETURN b.k AS k, count(*) AS c`],
  ['2h count(*) WHERE b.k <> z.k', `${H2}WHERE b.k <> z.k RETURN count(*) AS c`],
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
