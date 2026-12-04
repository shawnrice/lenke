// Item 3156 census (rows replaced; fixture and harness are 3144's). Item 3144 census (fixture = 3124's plus a string property `s`; rows: families 3089 / 3124 / 3136 did not cover). Item 3124 census (TS GQL, 200,000 nodes / fanout 8, MIXED: `P` is NOT vacuous): a fresh round of shapes the 3089
// census never covered: var-length paths, EXISTS / COUNT subqueries, OPTIONAL aggregates, UNWIND, collect, CASE keys,
// multi-type hops, ORDER BY on an aggregate, WITH chains. One warm-up and the median of 3 timed runs per row;
// ONLY=<substring> selects rows.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

const g = new Graph();
const N = Number(process.env.N ?? 200000);

for (let i = 0; i < N; i++) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties:
      i % 7 === 0
        ? { n: i, s: `x${i % 13}` }
        : { k: i % 97, n: i, s: `${'abc'[i % 3]}${'xbz'[(i % 5) % 3]}${i % 11}` },
  });
}

for (let e = 0; e < N * 8; e++) {
  const i = e % N;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 3 + Math.floor(e / N) * 2654435761) % N}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: { w: e % 5 },
  });
}

// MIXED: one isolated vertex without `P` (no answer moves).
g.addVertex({ id: 'off-label', labels: ['X'], properties: {} });

const rows: [string, string][] = [
  ['R1 vl 1..2 count(z) (ctl)', 'MATCH (a:Q)-[:F]->{1,2}(z) RETURN count(z) AS c'],
  ['X1 1h max(z.n) by a.k', 'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, max(z.n) AS hi'],
  ['X2 1h sum(z.n) by a.k', 'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, sum(z.n) AS s'],
  ['X3 1h sum+count by a.k', 'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, sum(z.n) AS s, count(*) AS c'],
  [
    'P1 distinct pair count 2h',
    'MATCH (a:Q)-[:E]->()-[:E]->(z) WITH DISTINCT a.k AS x, z.k AS y RETURN count(*) AS c',
  ],
  [
    'P2 distinct pair count 3h',
    'MATCH (a:Q)-[:F]->()-[:F]->()-[:F]->(z) WITH DISTINCT a.k AS x, z.k AS y RETURN count(*) AS c',
  ],
  [
    'P3 two-key count 2h',
    'MATCH (a:Q)-[:E]->()-[:E]->(z) RETURN a.k AS x, z.k AS y, count(*) AS c',
  ],
  ['K1 two-key group count', 'MATCH (a:Q)-[:E]->(z) RETURN a.k AS x, z.k AS y, count(*) AS c'],
  [
    'K2 two-key WITH no filter',
    'MATCH (a:Q)-[:E]->(z) WITH a.k AS x, z.k AS y, count(*) AS c RETURN count(*) AS g',
  ],
  [
    'K3 two-key WITH filter sum',
    'MATCH (a:Q)-[:E]->(z) WITH a.k AS x, z.k AS y, count(*) AS c WHERE c > 5 RETURN sum(c) AS s',
  ],
  ['C1 EXISTS filter', 'MATCH (a:P) WHERE EXISTS { (a)-[:F]->(:Q) } RETURN count(*) AS c'],
  ['C2 COUNT >= 1 filter', 'MATCH (a:P) WHERE COUNT { (a)-[:F]->(:Q) } >= 1 RETURN count(*) AS c'],
  ['C3 COUNT = 0 filter', 'MATCH (a:P) WHERE COUNT { (a)-[:F]->(:Q) } = 0 RETURN count(*) AS c'],
  ['C4 NOT EXISTS filter', 'MATCH (a:P) WHERE NOT EXISTS { (a)-[:F]->(:Q) } RETURN count(*) AS c'],
  ['M1 avg(r.w) by a.k Q', 'MATCH (a:Q)-[r:E]->(z) RETURN a.k AS k, avg(r.w) AS m'],
  ['M2 max(r.w) by a.k P', 'MATCH (a:P)-[r:E]->(z) RETURN a.k AS k, max(r.w) AS m'],
  ['M3 count(r.w) by a.k Q', 'MATCH (a:Q)-[r:E]->(z) RETURN a.k AS k, count(r.w) AS m'],
  ['D1 count(a) by z.k', 'MATCH (a:P)-[:E]->(z:Q) RETURN z.k AS k, count(a) AS c'],
  ['D2 count(DISTINCT a) by z', 'MATCH (a:P)-[:E]->(z:Q) RETURN z, count(DISTINCT a) AS c'],
  [
    'D3 count(DISTINCT z) by a.k',
    'MATCH (a:Q)-[:E]->(z:P) RETURN a.k AS k, count(DISTINCT z) AS c',
  ],
  [
    'D4 count(DISTINCT a.n) by z.k',
    'MATCH (a:P)-[:E]->(z:Q) RETURN z.k AS k, count(DISTINCT a.n) AS c',
  ],
  ['G1 sum(r.w) by z.k', 'MATCH (a:P)-[r:F]->(z) RETURN z.k AS k, sum(r.w) AS m'],
  ['G2 avg(r.w) by a.k', 'MATCH (a:P)-[r:F]->(z) RETURN a.k AS k, avg(r.w) AS m'],
  ['G3 count by z.k', 'MATCH (a:P)-[r:F]->(z) RETURN z.k AS k, count(*) AS m'],
  ['G4 avg(z.n) by z.k', 'MATCH (a:P)-[r:F]->(z) RETURN z.k AS k, avg(z.n) AS m'],
  ['O1 OPTIONAL sum z.n', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(z:Q) RETURN sum(z.n) AS s'],
  ['O2 OPTIONAL count z', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(z:Q) RETURN count(z) AS c'],
  ['O3 plain hop sum coalesce', 'MATCH (a:Q)-[:F]->(z:Q) RETURN sum(coalesce(z.n, 0)) AS s'],
  ['O4 plain hop sum', 'MATCH (a:Q)-[:F]->(z:Q) RETURN sum(z.n) AS s'],
  ['H1 hop start page', 'MATCH (a:P)-[:E]->(z) RETURN a ORDER BY a.n LIMIT 100'],
  ['H2 hop start page Q', 'MATCH (a:Q)-[:E]->(z) RETURN a ORDER BY a.n LIMIT 100'],
  ['H3 hop start page + n (ctl)', 'MATCH (a:P)-[:E]->(z) RETURN a, a.n AS n ORDER BY n LIMIT 100'],
  ['W8 node page + n (ctl)', 'MATCH (a:P) RETURN a, a.n AS n ORDER BY n LIMIT 100'],
  ['W4 node page 5', 'MATCH (a:P) RETURN a ORDER BY a.n DESC LIMIT 5'],
  ['W5 node page asc', 'MATCH (a:P) RETURN a ORDER BY a.n LIMIT 100'],
  ['W6 node value page', 'MATCH (a:P) RETURN a.n AS n ORDER BY n DESC LIMIT 100'],
  ['W7 node page Q', 'MATCH (a:Q) RETURN a ORDER BY a.n DESC LIMIT 100'],
  ['W1 node page', 'MATCH (a:P) RETURN a ORDER BY a.n DESC LIMIT 100'],
  ['W2 WITH page count', 'MATCH (a:P) WITH a ORDER BY a.n DESC LIMIT 100 RETURN count(a) AS c'],
  ['W3 WITH page key', 'MATCH (a:P) WITH a.n AS n ORDER BY n DESC LIMIT 100 RETURN count(n) AS c'],
  ['V1 (a:P)->(z:P) RETURN z ORDER', 'MATCH (a:P)-[:E]->(z:P) RETURN z ORDER BY z.n LIMIT 5'],
  ['V2 (a:Q)->(z:P) RETURN z ORDER', 'MATCH (a:Q)-[:E]->(z:P) RETURN z ORDER BY z.n LIMIT 5'],
  ['V3 (a:P)->(z) RETURN z ORDER', 'MATCH (a:P)-[:E]->(z) RETURN z ORDER BY z.n LIMIT 5'],
  ['V4 (a:Q)->(z) RETURN z.n ORDER', 'MATCH (a:Q)-[:E]->(z) RETURN z.n AS n ORDER BY n LIMIT 5'],
  ['UPPER grouped count', 'MATCH (a:P) RETURN UPPER(a.s) AS u, count(*) AS c'],
  ['size(s) > 2 count', 'MATCH (a:P) WHERE size(a.s) > 2 RETURN count(*) AS c'],
  [
    '1h CASE in WHERE count',
    'MATCH (a:Q)-[:E]->(z) WHERE CASE WHEN z.k IS NULL THEN false ELSE z.k > 50 END RETURN count(*) AS c',
  ],
  [
    'two-key group WITH filter',
    'MATCH (a:Q)-[:E]->(z) WITH a.k AS x, z.k AS y, count(*) AS c WHERE c > 5 RETURN count(*) AS g',
  ],
  [
    'top-k then expand',
    'MATCH (a:P) WITH a ORDER BY a.n DESC LIMIT 100 MATCH (a)-[:E]->(z) RETURN count(z) AS c',
  ],
  ['chained MATCH shared var', 'MATCH (a:Q)-[:E]->(b) MATCH (b)-[:F]->(z) RETURN count(*) AS c'],
  [
    'OPTIONAL coalesce sum',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(z:Q) RETURN sum(coalesce(z.n, 0)) AS s',
  ],
  ['COUNT{} > 0 filter', 'MATCH (a:P) WHERE COUNT { (a)-[:F]->(:Q) } > 0 RETURN count(*) AS c'],
  ['max(r.w) by a.k', 'MATCH (a:Q)-[r:E]->(z) RETURN a.k AS k, max(r.w) AS m'],
  ['ORDER BY two keys LIMIT', 'MATCH (a:P) RETURN a.k AS k, a.n AS n ORDER BY k DESC, n LIMIT 10'],
  ['vl 1..2 DISTINCT z.k count', 'MATCH (a:Q)-[:F]->{1,2}(z) RETURN count(DISTINCT z.k) AS c'],
  ['param IN list count', 'MATCH (a:P)-[:E]->(z) WHERE z.k IN [1, 5, 9, 13] RETURN count(*) AS c'],
  ['1h avg(r.w) by z.k', 'MATCH (a:P)-[r:F]->(z) RETURN z.k AS k, avg(r.w) AS m'],
  ['2h count where b.k = 1', 'MATCH (a:Q)-[:E]->(b)-[:E]->(z) WHERE b.k = 1 RETURN count(*) AS c'],
  ['substring grouped', 'MATCH (a:P) RETURN substring(a.s, 0, 1) AS p, count(*) AS c'],
  [
    '1h min(z.n) + max(z.n) by a.k',
    'MATCH (a:Q)-[:E]->(z) RETURN a.k AS k, min(z.n) AS lo, max(z.n) AS hi',
  ],
  [
    'NOT EXISTS 2h',
    'MATCH (a:Q) WHERE NOT EXISTS { (a)-[:E]->()-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  ['1h count DISTINCT a by z.k', 'MATCH (a:P)-[:E]->(z:Q) RETURN z.k AS k, count(DISTINCT a) AS c'],
  ['node coalesce grouped', 'MATCH (a:P) RETURN coalesce(a.k, -1) AS k, count(*) AS c'],
  ['1h z ORDER BY z.n LIMIT 5 elements', 'MATCH (a:Q)-[:E]->(z) RETURN z ORDER BY z.n LIMIT 5'],
];
const only = process.env.ONLY;

for (const [name, text] of rows) {
  if (only !== undefined && !name.includes(only)) {
    continue;
  }

  try {
    const c0 = performance.now();
    const out = [...query(g, text)];
    const cold = performance.now() - c0;
    const ts: number[] = [];

    for (let r = 0; r < 3; r++) {
      const t0 = performance.now();

      void [...query(g, text)];
      ts.push(performance.now() - t0);
    }

    ts.sort((x, y) => x - y);
    console.log(
      ts[1].toFixed(1).padStart(9),
      process.env.COLD === '1' ? `cold ${cold.toFixed(1).padStart(7)}` : '',
      String(out.length).padStart(7),
      name,
    );
  } catch (error) {
    console.log('    ERROR', String(error).slice(0, 80).padStart(7), name);
  }
}
