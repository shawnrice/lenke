// Item 3089 census (TS GQL, 200,000 nodes / fanout 8): a fresh round of shapes beside the fast rungs (middle filters,
// three hops, two-key groups, undirected and var-length patterns, WITH pipelines, element pages, edge keys). One warm-up and one timed run per row; ONLY=<substring> selects rows.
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

// MIXED=1 (item 3101): one ISOLATED vertex without `P` (no edges, so no answer moves) makes `P` non-vacuous: the arm a
// real schema takes. Without it every label here is vacuous (see `label-vacuity-gates-fast-paths`).
if (process.env.MIXED === '1') {
  g.addVertex({ id: 'off-label', labels: ['X'], properties: {} });
}

const H1 = 'MATCH (a:P)-[:E]->(z:P) ';
const H2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
const H3 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ';
const rows: [string, string][] = [
  ['2h middle WHERE b.k = 1 count', `${H2}WHERE b.k = 1 RETURN count(*) AS c`],
  ['2h middle WHERE b.k = 1 count(z)', `${H2}WHERE b.k = 1 RETURN count(z) AS c`],
  ['2h far WHERE z.k = 1 count', `${H2}WHERE z.k = 1 RETURN count(*) AS c`],
  ['3h count(*)', `${H3}RETURN count(*) AS c`],
  ['3h z.k, count(*)', `${H3}RETURN z.k AS k, count(*) AS c`],
  ['1h a.k, z.k, count(*)', `${H1}RETURN a.k AS j, z.k AS k, count(*) AS c`],
  ['1h RETURN z ORDER BY z.n LIMIT 10', `${H1}RETURN z ORDER BY z.n LIMIT 10`],
  ['2h a.k, sum(z.n) WHERE z.k = 1', `${H2}WHERE z.k = 1 RETURN a.k AS k, sum(z.n) AS s`],
  [
    'OPTIONAL a.k, count(z) far WHERE',
    'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P) WHERE z.n > 100000 RETURN a.k AS k, count(z) AS c',
  ],
  ['2h avg(z.n) WHERE a.k <> z.k', `${H2}WHERE a.k <> z.k RETURN avg(z.n) AS m`],
  ['1h WHERE a.n > z.n a.k count', `${H1}WHERE a.n > z.n RETURN a.k AS k, count(*) AS c`],
  ['1h WHERE a.k = z.k z.k count', `${H1}WHERE a.k = z.k RETURN z.k AS k, count(*) AS c`],
  ['1h a.k count (ctl)', `${H1}RETURN a.k AS k, count(*) AS c`],
  ['mx 1h a.k count far unlabelled', 'MATCH (a:P)-[:E]->(z) RETURN a.k AS k, count(*) AS c'],
  ['mx 1h a.k count start unlabelled', 'MATCH (a)-[:E]->(z:P) RETURN a.k AS k, count(*) AS c'],
  ['mx 1h a.k count none', 'MATCH (a)-[:E]->(z) RETURN a.k AS k, count(*) AS c'],
  ['mx 1h z.k count both', 'MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k, count(*) AS c'],
  ['1h per-edge Q z.k count (ctl)', 'MATCH (a:P)-[:E]->(z:Q) RETURN z.k AS k, count(*) AS c'],
  ['1h r.w, count(*)', 'MATCH (a:P)-[r:E]->(z:P) RETURN r.w AS w, count(*) AS c'],
  ['1h r.w unlabelled', 'MATCH (a)-[r:E]->(z) RETURN r.w AS w, count(*) AS c'],
  ['1h r.w start label only', 'MATCH (a:P)-[r:E]->(z) RETURN r.w AS w, count(*) AS c'],
  ['1h r.w far label only', 'MATCH (a)-[r:E]->(z:P) RETURN r.w AS w, count(*) AS c'],
  ['2h WITH z, count HAVING count', `${H2}WITH z, count(*) AS c WHERE c > 50 RETURN count(*) AS n`],
  ['1h WITH a, count AS d avg(d)', `${H1}WITH a, count(*) AS d RETURN avg(d) AS m`],
  ['undirected 1h z.k, count(*)', 'MATCH (a:P)-[:E]-(z:P) RETURN z.k AS k, count(*) AS c'],
  [
    'undirected 1h a.k, count(*) far unlabelled',
    'MATCH (a:P)-[:E]-(z) RETURN a.k AS k, count(*) AS c',
  ],
  ['directed 1h z.k, count(*) (ctl)', 'MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k, count(*) AS c'],
  [
    'undirected 2h count(DISTINCT z)',
    'MATCH (a:P)-[:E]-(b:P)-[:E]-(z:P) RETURN count(DISTINCT z) AS c',
  ],
  ['varlen 1..2 z.k, count(*)', 'MATCH (a:P)-[:E]->{1,2}(z:P) RETURN z.k AS k, count(*) AS c'],
  ['2h a.k IN list, min(z.n)', `${H2}WHERE a.k IN [1, 2, 3] RETURN a.k AS k, min(z.n) AS m`],
  ['Q start 2h count(*)', 'MATCH (a:Q)-[:E]->(b:P)-[:E]->(z:P) RETURN count(*) AS c'],
  [
    '2h z.k, count ORDER BY c DESC LIMIT 3',
    `${H2}RETURN z.k AS k, count(*) AS c ORDER BY c DESC LIMIT 3`,
  ],
  ['2h sum(a.n + z.n)', `${H2}RETURN sum(a.n + z.n) AS s`],
  ['1h count(DISTINCT a.k + z.k)', `${H1}RETURN count(DISTINCT a.k + z.k) AS c`],
  ['2h sum(z.n - a.k)', `${H2}RETURN sum(z.n - a.k) AS s`],
  ['2h sum(z.n) WHERE a.k = z.k', `${H2}WHERE a.k = z.k RETURN sum(z.n) AS s`],
  ['1h RETURN z.n ORDER BY z.n LIMIT 10', `${H1}RETURN z.n AS y ORDER BY y LIMIT 10`],
  ['1h RETURN z, z.n ORDER BY z.n LIMIT 10', `${H1}RETURN z, z.n AS y ORDER BY y LIMIT 10`],
  ['2h RETURN z ORDER BY z.n LIMIT 10', `${H2}RETURN z ORDER BY z.n LIMIT 10`],
  ['3h RETURN z ORDER BY z.n DESC LIMIT 10', `${H3}RETURN z ORDER BY z.n DESC LIMIT 10`],
  ['2h RETURN z.n ORDER BY y LIMIT 10', `${H2}RETURN z.n AS y ORDER BY y LIMIT 10`],
  ['2h RETURN z, z.n ORDER BY y LIMIT 10', `${H2}RETURN z, z.n AS y ORDER BY y LIMIT 10`],
  ['1h RETURN z.k ORDER BY z.n LIMIT 10', `${H1}RETURN z.k AS k ORDER BY z.n LIMIT 10`],
  ['2h count(z.n) WHERE a.k <> z.k', `${H2}WHERE a.k <> z.k RETURN count(z.n) AS s`],
  ['3h sum(a.n + z.n)', `${H3}RETURN sum(a.n + z.n) AS s`],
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
