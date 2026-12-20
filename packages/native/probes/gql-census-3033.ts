// Item 3033 census: THREE hops at scale — 200,000 nodes at fanout 8 (512 walks per start, ~102M walks). Run each row ALONE under a timeout: a general-path fallback here is minutes, not ms. ONLY=<substring> runs the matching rows alone.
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

const H3 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ';
const shapes: [string, string][] = [
  ['3h count(*)', `${H3}RETURN count(*) AS c`],
  ['3h z.k grouped count', `${H3}RETURN z.k AS k, count(*) AS c`],
  ['3h a.k grouped count', `${H3}RETURN a.k AS k, count(*) AS c`],
  ['3h count(*) WHERE a <> z', `${H3}WHERE a <> z RETURN count(*) AS c`],
  ['3h count(DISTINCT z)', `${H3}RETURN count(DISTINCT z) AS c`],
  ['3h min, max of z.n', `${H3}RETURN min(z.n) AS lo, max(z.n) AS hi`],
  ['3h sum(b.n) (middle)', `${H3}RETURN sum(b.n) AS s`],
  ['3h a.k, sum(z.n)', `${H3}RETURN a.k AS k, sum(z.n) AS s`],
  ['3h WHERE c.k = 1 count', `${H3}WHERE c.k = 1 RETURN count(*) AS c`],
  ['3h z.k, count(DISTINCT a)', `${H3}RETURN z.k AS k, count(DISTINCT a) AS c`],
  ['2h z.n max (ctl)', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN max(z.n) AS m'],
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
