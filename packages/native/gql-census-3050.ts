// Item 3050 census (TS GQL, 200,000 nodes / fanout 8): the neighbours of shapes that have fast rungs, in other spellings
// and projections. One warm-up and one timed run per row; ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

const g = new Graph();
const N = Number(process.env.N ?? 200000);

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

const H1 = 'MATCH (a:P)-[:E]->(z:P) ';
const H2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
const rows: [string, string][] = [
  ['1h DISTINCT a.k, z.k', `${H1}RETURN DISTINCT a.k AS j, z.k AS k`],
  ['1h z.k, count(DISTINCT a.k)', `${H1}RETURN z.k AS k, count(DISTINCT a.k) AS d`],
  ['2h z.k, count(DISTINCT a.k)', `${H2}RETURN z.k AS k, count(DISTINCT a.k) AS d`],
  ['2h z.k, collect(DISTINCT a.k)', `${H2}RETURN z.k AS k, size(collect(DISTINCT a.k)) AS d`],
  ['2h count(DISTINCT z)', `${H2}RETURN count(DISTINCT z) AS c`],
  ['2h count(DISTINCT z.k)', `${H2}RETURN count(DISTINCT z.k) AS c`],
  ['2h WITH a, count(*) RETURN max', `${H2}WITH a, count(*) AS c RETURN max(c) AS m`],
  ['1h ORDER BY z.n LIMIT 10', `${H1}RETURN a.n AS x, z.n AS y ORDER BY y DESC LIMIT 10`],
  ['2h z.k, min(a.n)', `${H2}RETURN z.k AS k, min(a.n) AS m`],
  ['2h a.k, max(z.n)', `${H2}RETURN a.k AS k, max(z.n) AS m`],
  ['2h z.k, avg(b.n)', `${H2}RETURN z.k AS k, avg(b.n) AS m`],
  ['1h WHERE a.k = z.k count', `${H1}WHERE a.k = z.k RETURN count(*) AS c`],
  ['1h WHERE a.n < z.n count', `${H1}WHERE a.n < z.n RETURN count(*) AS c`],
  ['2h WHERE a.k <> z.k count', `${H2}WHERE a.k <> z.k RETURN count(*) AS c`],
  ['EXISTS count', 'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(:Q) } RETURN count(*) AS c'],
  [
    'NOT EXISTS grouped',
    'MATCH (a:P) WHERE NOT EXISTS { (a)-[:E]->(:Q) } RETURN a.k AS k, count(*) AS c',
  ],
  [
    'OPTIONAL a.k, count(z)',
    'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:Q) RETURN a.k AS k, count(z) AS c',
  ],
  ['COUNT{} sum', 'MATCH (a:P) RETURN a.k AS k, sum(COUNT { (a)-[:E]->(:Q) }) AS s'],
  ['2h DISTINCT b.k', `${H2}RETURN DISTINCT b.k AS k`],
  ['2h b.k, count(*)', `${H2}RETURN b.k AS k, count(*) AS c`],
  ['2h b.k, sum(z.n)', `${H2}RETURN b.k AS k, sum(z.n) AS s`],
  ['1h a.k, count(DISTINCT z)', `${H1}RETURN a.k AS k, count(DISTINCT z) AS d`],
  ['1h top a by degree', `${H1}RETURN a.n AS n, count(*) AS c ORDER BY c DESC LIMIT 5`],
  ['2h top z by walks', `${H2}RETURN z.n AS n, count(*) AS c ORDER BY c DESC LIMIT 5`],
  [
    '1h a, collect(z.n) size',
    `${H1}RETURN a.n AS n, size(collect(z.n)) AS c ORDER BY c DESC LIMIT 5`,
  ],
  ['2h WITH DISTINCT a, z count', `${H2}WITH DISTINCT a, z RETURN count(*) AS c`],
  ['2h DISTINCT a, z rows', `${H2}RETURN DISTINCT a.n AS x, z.n AS y`],
  ['1h z.k, stddev(a.n)', `${H1}RETURN z.k AS k, stddev_pop(a.n) AS s`],
  ['1h UNION', `${H1}RETURN z.k AS k UNION MATCH (a:Q)-[:E]->(z) RETURN z.k AS k`],
  ['1h z.k in list count', `${H1}WHERE z.k IN [1, 2, 3, 50] RETURN count(*) AS c`],
];
const only = process.env.ONLY;

for (const [name, text] of rows) {
  if (only !== undefined && !name.includes(only)) {
    continue;
  }

  let out: unknown;
  let ms = Number.NaN;

  try {
    void [...query(g, text)];
    const t0 = performance.now();

    out = [...query(g, text)].length;
    ms = performance.now() - t0;
  } catch (error) {
    out = `RAISE ${String(error).slice(0, 50)}`;
  }

  console.log(ms.toFixed(1).padStart(9), String(out).padStart(8), name);
}
