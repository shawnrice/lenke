// Item 3022 census: a SCALE round — 200,000 nodes at fanout 8 (1.6M edges), the shapes items 3007-3020 took. ONLY=<substring> runs the matching rows alone.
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

const H2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
const shapes: [string, string][] = [
  ['2h two keys a.k, z.k count', `${H2}RETURN a.k AS x, z.k AS y, count(*) AS c`],
  ['var-length 1..3 grouped z.k', 'MATCH (a:Q)-[:E]->{1,3}(z:P) RETURN z.k AS k, count(*) AS c'],
  ['2h min, max, avg of z.n', `${H2}RETURN min(z.n) AS lo, max(z.n) AS hi, avg(z.n) AS m`],
  ['2h count(*) a.k = z.k', `${H2}WHERE a.k = z.k RETURN count(*) AS c`],
  ['1h sum(r.w) grouped by a.k', 'MATCH (a:P)-[r:E]->(b:P) RETURN a.k AS k, sum(r.w) AS s'],
  ['2h z.k, count(DISTINCT b)', `${H2}RETURN z.k AS k, count(DISTINCT b) AS d`],
  ['2h count(*) WHERE b.k <> z.k', `${H2}WHERE b.k <> z.k RETURN count(*) AS c`],
  ['1h a.k, max(b.n)', 'MATCH (a:P)-[:E]->(b:P) RETURN a.k AS k, max(b.n) AS m'],
  ['2h count(*) WHERE z.n > a.n (pair)', `${H2}WHERE z.n > a.n RETURN count(*) AS c`],
  ['2h DISTINCT key pairs', `${H2}RETURN count(DISTINCT [a.k, z.k]) AS c`],
  ['2h WITH DISTINCT key pairs', `${H2}WITH DISTINCT a.k AS x, z.k AS y RETURN count(*) AS c`],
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
