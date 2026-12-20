// Item 3206 census (rows replaced; fixture and harness are 3144's): WITH pipelines, expressions over aggregates, CASE /
// coalesce keys, string functions, IN lists, paging, two-hop cycles, quantified paths. Item 3190 census (rows replaced; fixture and harness are 3144's): edge-property filters, cross-variable WHERE, NOT label, IS NULL, CASE sums, DISTINCT projections, ORDER BY an aggregate, string min/max, stddev, var-length {2,3}. Item 3179 census (rows replaced; fixture and harness are 3144's). Item 3156 census (rows replaced; fixture and harness are 3144's). Item 3144 census (fixture = 3124's plus a string property `s`; rows: families 3089 / 3124 / 3136 did not cover). Item 3124 census (TS GQL, 200,000 nodes / fanout 8, MIXED: `P` is NOT vacuous): a fresh round of shapes the 3089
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
  ['Q1 avg(b.n) over the A2 hop', 'MATCH (a:Q)-[:F]->(b:P) RETURN avg(b.n) AS d'],
  ['Q2 count(*) over the A2 hop', 'MATCH (a:Q)-[:F]->(b:P) RETURN count(*) AS d'],
  ['Q3 E1 count(*) ungrouped', 'MATCH (a:Q)-[e:E]->(b) RETURN count(*) AS c'],
  ['Q4 E1 grouped by a.k', 'MATCH (a:Q)-[e:E]->(b) RETURN a.k AS k, count(*) AS c'],
  ['FOR2 IN-list twin of FOR1', 'MATCH (a:P) WHERE a.k IN [1, 2, 3] RETURN count(*) AS c'],
  ['W1 WITH filter then count', 'MATCH (a:P) WITH a.k AS k WHERE k > 50 RETURN count(*) AS c'],
  [
    'W2 WITH grouped HAVING-like',
    'MATCH (a:P)-[:E]->(b) WITH b, count(*) AS c WHERE c > 8 RETURN count(*) AS n',
  ],
  ['A1 ratio of aggregates', 'MATCH (a:P) RETURN sum(a.n) / count(*) AS m'],
  ['A2 avg of a difference over a hop', 'MATCH (a:Q)-[:F]->(b:P) RETURN avg(b.n - a.n) AS d'],
  ['K1 DISTINCT a.k % 10', 'MATCH (a:P) RETURN DISTINCT a.k % 10 AS m'],
  [
    'K2 CASE key grouped count',
    'MATCH (a:P) RETURN CASE WHEN a.k > 50 THEN 1 ELSE 0 END AS b, count(*) AS c',
  ],
  [
    'K3 coalesce key grouped count',
    'MATCH (a:P)-[:F]->(b) RETURN coalesce(b.k, -1) AS k, count(*) AS c',
  ],
  [
    'S1 upper STARTS WITH count',
    "MATCH (a:P) WHERE upper(a.s) STARTS WITH 'A' RETURN count(*) AS c",
  ],
  ['S2 char_length grouped', 'MATCH (a:P) RETURN char_length(a.s) AS l, count(*) AS c'],
  [
    'I1 IN list AND range count',
    'MATCH (a:P) WHERE a.k IN [1, 2, 3] AND a.n > 1000 RETURN count(*) AS c',
  ],
  ['P1 ORDER BY DESC SKIP LIMIT', 'MATCH (a:P) RETURN a.n AS n ORDER BY n DESC SKIP 10 LIMIT 10'],
  ['P2 hop ORDER BY far LIMIT', 'MATCH (a:Q)-[:F]->(b) RETURN b.n AS n ORDER BY n LIMIT 5'],
  ['C1 two-hop cycle count', 'MATCH (a:Q)-[:E]->(b)-[:E]->(a) RETURN count(*) AS c'],
  [
    'C2 hop with cross compare and far key',
    'MATCH (a:P)-[:E]->(b) WHERE a.n < b.n AND b.k = 1 RETURN count(*) AS c',
  ],
  ['V1 vl {1,3} count DISTINCT b', 'MATCH (a:Q)-[:F]->{1,3}(b) RETURN count(DISTINCT b) AS c'],
  ['V2 vl {2,2} sum', 'MATCH (a:Q)-[:F]->{2,2}(b) RETURN sum(b.n) AS s'],
  [
    'O1 OPTIONAL grouped count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) RETURN a.k AS k, count(b) AS c',
  ],
  ['E1 edge key grouped count', 'MATCH (a:Q)-[e:E]->(b) RETURN e.w AS w, count(*) AS c'],
  ['E2 two-hop edge sum', 'MATCH (a:Q)-[r:F]->(b)-[s:F]->(c) RETURN sum(r.w + s.w) AS s'],
  [
    'M1 min max over two hops',
    'MATCH (a:Q)-[:F]->(b)-[:F]->(c) RETURN min(c.n) AS lo, max(c.n) AS hi',
  ],
  ['N1 node count by label disjunction key', 'MATCH (a:P|Q) RETURN a.k AS k, count(*) AS c'],
  ['FOR1 FOR over a list with match', 'FOR x IN [1, 2, 3] MATCH (a:P {k: x}) RETURN count(*) AS c'],
  ['ctl node avg', 'MATCH (a:Q) RETURN avg(a.n) AS m'],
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
