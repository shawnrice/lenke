// Item 3234 census (rows replaced; fixture and harness are 3144's): GQL twins of the Gremlin spelling gaps closed at items
// 3214-3233 (sorts before aggregates, DISTINCT counts, collect/size, UNWIND, OPTIONAL counts, CASE/coalesce sums, paths). // Item 3206 census (rows replaced; fixture and harness are 3144's): WITH pipelines, expressions over aggregates, CASE /
// coalesce keys, string functions, IN lists, paging, two-hop cycles, quantified paths. Item 3190 census (rows replaced; fixture and harness are 3144's): edge-property filters, cross-variable WHERE, NOT label, IS NULL, CASE sums, DISTINCT projections, ORDER BY an aggregate, string min/max, stddev, var-length {2,3}. Item 3179 census (rows replaced; fixture and harness are 3144's). Item 3156 census (rows replaced; fixture and harness are 3144's). Item 3144 census (fixture = 3124's plus a string property `s`; rows: families 3089 / 3124 / 3136 did not cover). Item 3124 census (TS GQL, 200,000 nodes / fanout 8, MIXED: `P` is NOT vacuous): a fresh round of shapes the 3089
// census never covered: var-length paths, EXISTS / COUNT subqueries, OPTIONAL aggregates, UNWIND, collect, CASE keys,
// multi-type hops, ORDER BY on an aggregate, WITH chains. One warm-up and the median of 3 timed runs per row;
// ONLY=<substring> selects rows.
import { heapStats } from 'bun:jsc';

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
  // Item 3472: census batch X (OPTIONAL aggregates, ORDER BY / LIMIT pages, functions in keys and aggregates, joined MATCHes, WITH pipelines).
  // Item 3610: census batch cF (labelled-middle paths, OPTIONAL two hops, count(DISTINCT prop), grouped WITH ... WHERE,
  // string functions, CASE aggregates, two-key groups, IS NOT NULL hops, hop min/max, SKIP pages, UNION ALL, edge
  // property filters, two-hop EXISTS). Aliases never shadow a pattern variable (census cE4's mistake).
  ['cF1 labelled middle count', 'MATCH (a:Q)-[:E]->(m:Q)-[:E]->(c) RETURN count(*) AS c2'],
  [
    'cF2 OPTIONAL two hops count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->()-[:E]->(c:Q) RETURN count(c) AS c2',
  ],
  ['cF3 count DISTINCT prop', 'MATCH (n:P) RETURN count(DISTINCT n.k) AS c'],
  [
    'cF4 grouped WITH WHERE count',
    'MATCH (n:P) WITH n.k AS g, count(*) AS c WHERE c > 1500 RETURN count(*) AS c2',
  ],
  ['cF5 upper prefix count', "MATCH (n:P) WHERE upper(n.s) STARTS WITH 'S1' RETURN count(*) AS c"],
  ['cF6 CASE sum', 'MATCH (n:P) RETURN sum(CASE WHEN n.k > 50 THEN 1 ELSE 0 END) AS c'],
  ['cF7 two-key groups', 'MATCH (n:P) RETURN n.k % 3 AS a, n.n % 2 AS b, count(*) AS c'],
  ['cF8 IS NOT NULL hop count', 'MATCH (a:Q)-[:E]->(b) WHERE b.k IS NOT NULL RETURN count(*) AS c'],
  ['cF9 hop min max', 'MATCH (a:Q)-[:E]->(b) RETURN min(b.n) AS lo, max(b.n) AS hi'],
  ['cF10 SKIP page rows', 'MATCH (n:Q) RETURN n.n AS x ORDER BY x SKIP 1000 LIMIT 10'],
  [
    'cF11 UNION ALL count rows',
    'MATCH (n:Q) WHERE n.k = 1 RETURN n.n AS x UNION ALL MATCH (n:Q) WHERE n.k = 2 RETURN n.n AS x',
  ],
  ['cFu1 one branch rows', 'MATCH (n:Q) WHERE n.k = 1 RETURN n.n AS x'],
  [
    'cFu2 UNION (distinct) rows',
    'MATCH (n:Q) WHERE n.k = 1 RETURN n.n AS x UNION MATCH (n:Q) WHERE n.k = 2 RETURN n.n AS x',
  ],
  ['cFu3 IN-list rows (one query)', 'MATCH (n:Q) WHERE n.k IN [1, 2] RETURN n.n AS x'],
  ['cF12 edge prop count', 'MATCH (a:Q)-[e:E]->(b) WHERE e.w = 2 RETURN count(*) AS c'],
  ['cFx1 edge prop inline count', 'MATCH (a:Q)-[e:E {w: 2}]->(b) RETURN count(*) AS c'],
  ['cFx2 edge prop unlabelled count', 'MATCH ()-[e:E]->() WHERE e.w = 2 RETURN count(*) AS c'],
  ['cFx3 labelled hop count (no prop)', 'MATCH (a:Q)-[e:E]->(b) RETURN count(*) AS c'],
  [
    'cF13 two-hop EXISTS count',
    'MATCH (a:Q) WHERE EXISTS { (a)-[:E]->()-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  ['cF14 edge prop grouped', 'MATCH (a:Q)-[e:E]->(b) RETURN e.w AS w, count(*) AS c'],
  ['cF15 hop avg filtered', 'MATCH (a:Q)-[:E]->(b) WHERE b.k < 10 RETURN avg(b.n) AS m'],
  ['cF16 node DISTINCT two cols', 'MATCH (n:Q) RETURN DISTINCT n.k AS k, n.k % 2 AS p'],
  ['cFd1 node DISTINCT one col', 'MATCH (n:Q) RETURN DISTINCT n.k AS k'],
  ['cFd2 node DISTINCT two props', 'MATCH (n:Q) RETURN DISTINCT n.k AS k, n.s AS s'],
  ['cF17 hop collect size', 'MATCH (a:Q)-[:E]->(b:Q) RETURN size(collect(DISTINCT b.k)) AS c'],
  ['cF18 coalesce grouped count', 'MATCH (n:P) RETURN coalesce(n.k, -1) AS k, count(*) AS c'],
  // Item 3604: census batch cE (WITH-piped aggregates, computed ORDER BY, CASE / string projections, NOT IN, IS NULL
  // counts, two-hop grouping, OPTIONAL + coalesce, DISTINCT rows, hop pages, numeric functions).
  ['cE1 IS NULL count', 'MATCH (n:P) WHERE n.k IS NULL RETURN count(*) AS c'],
  ['cE2 NOT IN count', 'MATCH (n:P) WHERE NOT n.k IN [1, 2, 3] RETURN count(*) AS c'],
  [
    'cE3 WITH count then filter',
    'MATCH (a:Q)-[:E]->(b) WITH a, count(b) AS d WHERE d > 7 RETURN count(*) AS c',
  ],
  [
    'cE4 computed ORDER BY page',
    'MATCH (n:P) RETURN n.n AS x ORDER BY n.n % 1000 DESC, n.n LIMIT 5',
  ],
  [
    'cEy1 computed key DESC, alias x',
    'MATCH (n:P) RETURN n.n AS x ORDER BY n.n % 1000 DESC LIMIT 5',
  ],
  ['cEy2 two prop keys, alias x', 'MATCH (n:P) RETURN n.n AS x ORDER BY n.k DESC, n.n LIMIT 5'],
  [
    'cEy3 computed then prop, alias x',
    'MATCH (n:P) RETURN n.n AS x ORDER BY n.n % 1000 DESC, n.n LIMIT 5',
  ],
  [
    'cE5 CASE projection grouped',
    'MATCH (n:P) RETURN CASE WHEN n.k > 50 THEN 1 ELSE 0 END AS b, count(*) AS c',
  ],
  ['cE6 string prefix count', "MATCH (n:P) WHERE n.s STARTS WITH 'a' RETURN count(*) AS c"],
  ['cE7 two-hop grouped count', 'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN c.k AS k, count(*) AS c'],
  [
    'cE8 OPTIONAL coalesce sum',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b:Q) RETURN sum(coalesce(b.n, 0)) AS s',
  ],
  ['cE9 DISTINCT rows count', 'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.k AS k'],
  ['cE10 hop LIMIT rows', 'MATCH (a:Q)-[:E]->(b) RETURN b.n AS n LIMIT 10'],
  ['cE11 abs sum', 'MATCH (n:P) RETURN sum(abs(n.n - 100000)) AS s'],
  ['cE12 grouped max', 'MATCH (n:P) RETURN n.k AS k, max(n.n) AS m'],
  ['cEz1 label avg', 'MATCH (n:P) RETURN avg(n.n) AS m'],
  ['cEz2 label sum', 'MATCH (n:P) RETURN sum(n.n) AS m'],
  [
    'cEz3 WITH sum then compare',
    'MATCH (n:P) WITH sum(n.n) AS m MATCH (x:Q) WHERE x.n * 100000 > m RETURN count(*) AS c',
  ],
  [
    'cEz4 WITH count then compare',
    'MATCH (n:P) WITH count(*) AS m MATCH (x:Q) WHERE x.n > m RETURN count(*) AS c',
  ],
  ['cEg1 general grouped sum', 'MATCH (n:P) WITH n, abs(1) AS one RETURN n.k AS k, sum(n.n) AS s'],
  [
    'cEg2 general grouped 3 aggs',
    'MATCH (n:P) WITH n, abs(1) AS one RETURN n.k AS k, sum(n.n) AS s, min(n.n) AS lo, max(n.n) AS hi',
  ],
  ['cEg3 general global avg', 'MATCH (n:P) WITH n, abs(1) AS one RETURN avg(n.n) AS m'],
  ['cEg4 clause ORDER BY two keys', 'MATCH (n:P) ORDER BY n.k, n.n RETURN n.n AS x'],
  [
    'cE13 WITH avg then compare',
    'MATCH (n:P) WITH avg(n.n) AS m MATCH (x:Q) WHERE x.n > m RETURN count(*) AS c',
  ],
  [
    'cE14 hop sum by start',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, sum(b.n) AS s ORDER BY s DESC LIMIT 3',
  ],
  [
    'cE15 in-degree top',
    'MATCH (a)-[:E]->(b:Q) RETURN b.n AS n, count(a) AS d ORDER BY d DESC, n LIMIT 3',
  ],
  ['cE16 range filter count', 'MATCH (n:P) WHERE n.n >= 1000 AND n.n < 2000 RETURN count(*) AS c'],
  [
    'cE17 hop exists count',
    'MATCH (a:Q) WHERE EXISTS { (a)-[:E]->(b) WHERE b.k = 3 } RETURN count(*) AS c',
  ],
  ['cE18 size of collect', 'MATCH (a:Q)-[:E]->(b) RETURN size(collect(b.n)) AS c'],
  // Item 3592: census batch cD (OPTIONAL / EXISTS / NOT EXISTS, joined MATCHes, labelled var-length, CASE in WHERE,
  // IN lists, UNION, two-hop count(DISTINCT), collect(DISTINCT), label grouping, WITH pipelines).
  ['cD1 OPTIONAL far count', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b:Q) RETURN count(b) AS c'],
  ['cD2 EXISTS filter count', 'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(:Q) } RETURN count(*) AS c'],
  [
    'cD3 NOT EXISTS filter count',
    'MATCH (a:P) WHERE NOT EXISTS { (a)-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  ['cD4 joined MATCH count', 'MATCH (a:Q)-[:E]->(b) MATCH (b)-[:E]->(c:Q) RETURN count(*) AS c'],
  ['cD5 var-length labelled far count', 'MATCH (a:Q)-[:E]->{1,2}(b:Q) RETURN count(*) AS c'],
  [
    'cD6 CASE in WHERE count',
    'MATCH (n:P) WHERE CASE WHEN n.k > 50 THEN true ELSE false END RETURN count(*) AS c',
  ],
  ['cD7 IN list hop count', 'MATCH (a:Q)-[:E]->(b) WHERE b.k IN [1, 2, 3] RETURN count(*) AS c'],
  [
    'cD8 UNION count',
    'MATCH (n:Q) RETURN n.k AS k UNION MATCH (n:P) WHERE n.k < 5 RETURN n.k AS k',
  ],
  [
    'cD9 two-hop count DISTINCT far',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN count(DISTINCT c) AS c',
  ],
  ['cD10 collect DISTINCT size', 'MATCH (n:Q) RETURN size(collect(DISTINCT n.k)) AS c'],
  ['cD11 label group count', 'MATCH (n) RETURN labels(n) AS l, count(*) AS c'],
  ['cD12 WITH filter on prop then count', 'MATCH (n:P) WITH n WHERE n.k = 3 RETURN count(*) AS c'],
  ['cD13 hop min string', 'MATCH (a:Q)-[:E]->(b) RETURN min(b.s) AS m'],
  [
    'cD14 hop page two keys',
    'MATCH (a:Q)-[:E]->(b) RETURN b.k AS k, b.n AS n ORDER BY k DESC, n LIMIT 5',
  ],
  ['cD15 node page SKIP', 'MATCH (n:P) RETURN n.n AS n ORDER BY n DESC SKIP 100 LIMIT 5'],
  ['cD16 hop grouped avg', 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, avg(b.n) AS m'],
  [
    'cD17 OPTIONAL grouped count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b:Q) RETURN a.k AS k, count(b) AS c',
  ],
  [
    'cDx1 FOR inline-prop count',
    'FOR i IN [1, 2, 3, 4, 5] MATCH (n:Q {k: i}) RETURN count(*) AS c',
  ],
  ['cDx2 IN-list count (no FOR)', 'MATCH (n:Q) WHERE n.k IN [1, 2, 3, 4, 5] RETURN count(*) AS c'],
  [
    'cD18 FOR range count',
    'FOR i IN [1, 2, 3, 4, 5] MATCH (n:Q) WHERE n.k = i RETURN count(*) AS c',
  ],
  // Item 3574: census batch cC (GQL twins of the Gremlin edge items 3564-3573: start-filtered edge reads, edge
  // DISTINCT / grouping / pages, CASE-branched hop counts, filtered chains).
  ['cC1 start-label edge sum', 'MATCH (a:Q)-[e:E]->() RETURN sum(e.w) AS s'],
  ['cC2 start-label edge filter count', 'MATCH (a:Q)-[e:E]->() WHERE e.w = 3 RETURN count(*) AS c'],
  ['cC3 start-label edge group', 'MATCH (a:Q)-[e:E]->() RETURN e.w AS w, count(*) AS c'],
  ['cC4 edge DISTINCT', 'MATCH ()-[e:E]->() RETURN DISTINCT e.w AS w'],
  ['cC5 edge avg', 'MATCH ()-[e:E]->() RETURN avg(e.w) AS a'],
  ['cC6 start-label edge far max', 'MATCH (a:Q)-[e:E]->(b) RETURN max(b.n) AS m'],
  ['cC7 in-edge page', 'MATCH ()<-[e:E]-() RETURN e.w AS w ORDER BY w LIMIT 5'],
  [
    'cC8 edge page returns element id',
    'MATCH ()-[e:E]->() RETURN element_id(e) AS i ORDER BY e.w DESC LIMIT 5',
  ],
  ['cC9 undirected edge sum', 'MATCH ()-[e:E]-() RETURN sum(e.w) AS s'],
  [
    'cC10 filtered far DISTINCT count',
    'MATCH ()-[e:E]->(b) WHERE e.w = 4 RETURN count(DISTINCT b) AS c',
  ],
  ['cC11 start-label edge collect size', 'MATCH (a:Q)-[e:E]->() RETURN size(collect(e.w)) AS c'],
  ['cC12 edge group by w', 'MATCH ()-[e:E]->() RETURN e.w AS w, count(*) AS c'],
  [
    'cC13 CASE-branched hop count',
    'MATCH (a)-[:E]->(b) RETURN sum(CASE WHEN a.k = 1 THEN 1 ELSE 0 END) AS c',
  ],
  [
    'cC14 hop then filtered edge count',
    'MATCH ()-[:E]->(b)-[e:E]->(c) WHERE e.w = 3 RETURN count(*) AS c',
  ],
  ['cC15 edge min', 'MATCH ()-[e:E]->() RETURN min(e.w) AS m'],
  [
    'cC16 start-label edge page tail',
    'MATCH (a:Q)-[e:E]->() RETURN e.w AS w ORDER BY w DESC LIMIT 3',
  ],
  [
    'cC17 edge filter gt count start-label',
    'MATCH (a:Q)-[e:E]->() WHERE e.w > 2 RETURN count(*) AS c',
  ],
  ['cCx1 node DISTINCT', 'MATCH (n:P) RETURN DISTINCT n.k AS k'],
  ['cCx2 hop far DISTINCT', 'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.k AS k'],
  ['cCx3 start-label edge DISTINCT', 'MATCH (a:Q)-[e:E]->() RETURN DISTINCT e.w AS w'],
  ['cCx4 edge DISTINCT two keys', 'MATCH ()-[e:E]->() RETURN DISTINCT e.w AS w, e.w % 2 AS p'],
  ['cCy1 directed edge sum', 'MATCH ()-[e:E]->() RETURN sum(e.w) AS s'],
  ['cCy2 undirected edge count', 'MATCH ()-[e:E]-() RETURN count(*) AS c'],
  ['cCy3 undirected edge avg', 'MATCH ()-[e:E]-() RETURN avg(e.w) AS a'],
  ['cCy4 undirected edge group', 'MATCH ()-[e:E]-() RETURN e.w AS w, count(*) AS c'],
  [
    'cCz1 edge page id + w column',
    'MATCH ()-[e:E]->() RETURN element_id(e) AS i, e.w AS w ORDER BY w DESC LIMIT 5',
  ],
  ['cCz2 edge page w by x', 'MATCH ()-[e:E]->() RETURN e.w AS w ORDER BY e.x DESC LIMIT 5'],
  [
    'cCw1 WITH far sum then count',
    'MATCH (a)-[:E]->(b) WITH b, sum(a.n) AS s WHERE s > 100000 RETURN count(*) AS c',
  ],
  ['cCw2 WITH start sum then max', 'MATCH (a)-[:E]->(b) WITH a, sum(b.n) AS s RETURN max(s) AS m'],
  [
    'cCw3 WITH far count then count (no sum)',
    'MATCH (a)-[:E]->(b) WITH b, count(*) AS c WHERE c > 8 RETURN count(*) AS n',
  ],
  ['cC18 start-label out-degree', 'MATCH (a:Q)-[e:E]->() RETURN count(e) AS c'],
  // Item 3548: census batch cB (string functions, keys(), list comprehension / reduce, percentiles, DISTINCT nodes, UNWIND, CASE / two-key groups).
  ['cB1 lower in WHERE count', "MATCH (n:P) WHERE lower(n.s) STARTS WITH 'a' RETURN count(*) AS c"],
  ['cB2 lower group key', 'MATCH (n:P) RETURN lower(n.s) AS s, count(*) AS c'],
  ['cB3 keys size', 'MATCH (n:P) RETURN size(keys(n)) AS w, count(*) AS c'],
  ['cB4 FOR over a list literal', 'MATCH (n:Q) FOR x IN [n.n, n.k] RETURN count(x) AS c'],
  ['cB5 size of a list literal', 'MATCH (n:Q) RETURN size([n.n, n.k]) AS c, count(*) AS t'],
  ['cB6 coalesce sum', 'MATCH (n:Q) RETURN sum(coalesce(n.k, 0) + n.n) AS r'],
  ['cB7 round avg grouped', 'MATCH (n:P) RETURN n.k AS k, round(avg(n.n)) AS a'],
  [
    'cB8 percentile grouped hop',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, percentile_cont(b.n, 0.5) AS p',
  ],
  ['cB9 percentile scan', 'MATCH (n:P) RETURN percentile_disc(n.n, 0.9) AS p'],
  ['cB10 DISTINCT node far', 'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT b) AS c'],
  [
    'cB11 DISTINCT node page',
    'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.n AS n ORDER BY n DESC LIMIT 5',
  ],
  ['cB12 edge prop avg by type label', 'MATCH ()-[e]->() RETURN labels(e)[0] AS t, avg(e.w) AS a'],
  [
    'cB13 hop with string far filter',
    "MATCH (a:Q)-[:E]->(b) WHERE b.s ENDS WITH '3' RETURN count(*) AS c",
  ],
  ['cB14 hop lower far group', 'MATCH (a:Q)-[:E]->(b) RETURN lower(b.s) AS s, count(*) AS c'],
  [
    'cB15 FOR list join',
    'FOR i IN [3, 6, 9, 12, 15, 300, 3000] MATCH (n:Q {n: i}) RETURN count(*) AS c',
  ],
  [
    'cB16 FOR over collect',
    'MATCH (n:Q) WITH collect(n.k) AS ks FOR k IN ks RETURN k, count(*) AS c',
  ],
  [
    'cB17 WITH filter on agg',
    'MATCH (a:Q)-[:E]->(b) WITH a, count(b) AS d WHERE d > 3 RETURN count(*) AS c',
  ],
  [
    'cB18 CASE key on hop',
    'MATCH (a:Q)-[e:E]->(b) RETURN CASE WHEN e.w > 2 THEN 1 ELSE 0 END AS h, count(*) AS c',
  ],
  [
    'cB19 coalesce key two-key group',
    'MATCH (n:P) RETURN coalesce(n.k, -1) % 3 AS a, n.n % 2 AS b, count(*) AS c',
  ],
  [
    'cB20 two-key page DESC',
    'MATCH (n:P) RETURN n.k AS k, n.n AS x ORDER BY k DESC, x DESC LIMIT 7',
  ],
  // Item 3537: census batch cA (pages in BOTH directions, item 3534's lesson; DESC grouped / hop / var-length pages).
  ['cA1 hop page DESC', 'MATCH (a:Q)-[:E]->(b) RETURN b.n AS x ORDER BY x DESC LIMIT 5'],
  ['cA2 hop page ASC', 'MATCH (a:Q)-[:E]->(b) RETURN b.n AS x ORDER BY x LIMIT 5'],
  ['cA3 2-hop page DESC', 'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN c.n AS x ORDER BY x DESC LIMIT 5'],
  ['cA4 edge page DESC', 'MATCH ()-[e:E]->() RETURN e.w AS w ORDER BY w DESC LIMIT 5'],
  [
    'cA5 grouped count page DESC',
    'MATCH (a)-[:E]->(b) RETURN b.k AS k, count(*) AS c ORDER BY c DESC LIMIT 5',
  ],
  [
    'cA6 grouped sum page DESC',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, sum(b.n) AS s ORDER BY s DESC LIMIT 5',
  ],
  [
    'cA7 node page two keys DESC',
    'MATCH (n:P) RETURN n.n AS x, n.k AS k ORDER BY k DESC, x DESC LIMIT 10',
  ],
  ['cA8 node page SKIP DESC', 'MATCH (n:P) RETURN n.n AS x ORDER BY x DESC SKIP 100 LIMIT 10'],
  [
    'cA9 DISTINCT page DESC',
    'MATCH (a)-[:E]->(b) RETURN DISTINCT b.k AS k ORDER BY k DESC LIMIT 5',
  ],
  [
    'cA10 max far DESC page by start',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS n, max(b.n) AS m ORDER BY m DESC LIMIT 5',
  ],
  ['cA11 node page string DESC', 'MATCH (n:P) RETURN n.s AS s ORDER BY s DESC LIMIT 5'],
  [
    'cA12 hop count by far DESC',
    'MATCH (a:Q)-[:E]->(b) RETURN b.n AS n, count(*) AS c ORDER BY c DESC, n LIMIT 5',
  ],
  [
    'cA13 var-length page DESC',
    'MATCH (a:Q)-[:E]->{1,2}(b) RETURN b.n AS x ORDER BY x DESC LIMIT 5',
  ],
  [
    'cA14 OPTIONAL page DESC',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) RETURN a.n AS n, b.n AS m ORDER BY n DESC LIMIT 5',
  ],
  [
    'cA15 edge-prop group DESC',
    'MATCH (a)-[e:E]->(b) RETURN e.w AS w, count(*) AS c ORDER BY w DESC',
  ],
  [
    'cA16 node min DESC page by key',
    'MATCH (n:P) RETURN n.k AS k, min(n.n) AS m ORDER BY m DESC LIMIT 5',
  ],
  [
    'cA17 collect page',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS n, collect(b.n)[0] AS f ORDER BY n DESC LIMIT 5',
  ],
  [
    'cA18 EXISTS page DESC',
    'MATCH (a:Q) WHERE EXISTS { (a)-[:F]->() } RETURN a.n AS n ORDER BY n DESC LIMIT 5',
  ],
  [
    'cA19 COUNT subquery sort DESC',
    'MATCH (a:Q) RETURN a.n AS n ORDER BY COUNT { (a)-[:E]->() } DESC, n LIMIT 5',
  ],
  [
    'cA20 avg grouped DESC',
    'MATCH (a)-[:E]->(b) RETURN b.k AS k, avg(b.n) AS m ORDER BY m DESC LIMIT 5',
  ],
  // Item 3527: census batch bZ (GQL: subqueries, DISTINCT, OPTIONAL, var-length, node pages and string filters).
  [
    'bZ1 two-hop far key histogram labelled',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN c.k AS k, count(*) AS c',
  ],
  ['bZ2 hop count DISTINCT far', 'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT b) AS c'],
  [
    'bZ3 two-hop DISTINCT far count',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN count(DISTINCT c) AS c',
  ],
  ['bZ4 start key with far sum', 'MATCH (a)-[:E]->(b) RETURN a.k AS k, sum(b.n) AS s'],
  ['bZ5 far avg by start label', 'MATCH (a:Q)-[:F]->(b) RETURN avg(b.n) AS m'],
  ['bZ6 edge-prop group max far', 'MATCH (a)-[e:E]->(b) RETURN e.w AS w, max(b.n) AS m'],
  ['bZ7 node page by two keys', 'MATCH (n:P) RETURN n.n AS x ORDER BY n.k DESC, x LIMIT 10'],
  ['bZ8 node count by key IN list', 'MATCH (n:P) WHERE n.k IN [1, 2, 3] RETURN count(*) AS c'],
  ['bZ9 node DISTINCT key count', 'MATCH (n:P) RETURN count(DISTINCT n.k) AS c'],
  ['bZ10 hop exists count', 'MATCH (a:Q) WHERE EXISTS { (a)-[:F]->() } RETURN count(*) AS c'],
  [
    'bZ11 hop NOT exists count',
    'MATCH (a:Q) WHERE NOT EXISTS { (a)-[:F]->() } RETURN count(*) AS c',
  ],
  ['bZ12 COUNT subquery sum', 'MATCH (a:Q) RETURN sum(COUNT { (a)-[:E]->() }) AS s'],
  ['bZ13 OPTIONAL far count', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) RETURN count(b) AS c'],
  ['bZ14 two-hop far min', 'MATCH (a)-[:E]->()-[:E]->(c) RETURN min(c.n) AS m'],
  ['bZ15 hop page far n desc', 'MATCH (a:Q)-[:E]->(b) RETURN b.n AS n ORDER BY n DESC LIMIT 5'],
  [
    'bZ16 hop collect size per start',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, size(collect(b.n)) AS c',
  ],
  ['bZ17 var-length 1..2 count', 'MATCH (a:Q)-[:E]->{1,2}(b) RETURN count(*) AS c'],
  ['bZ18 edge filter sum far typed', 'MATCH (a:Q)-[e:E]->(b) WHERE e.w >= 3 RETURN sum(b.n) AS s'],
  ['bZ19 string prefix count', "MATCH (n:P) WHERE n.s STARTS WITH 'a' RETURN count(*) AS c"],
  ['bZ20 key stddev', 'MATCH (n:P) RETURN stddev_pop(n.k) AS s'],
  // Item 3518: census batch bY (GQL twins of Gremlin batches AZ / BA: edge filters, edge histograms, two-key pages).
  ['bY1 edge-filter count', 'MATCH (a)-[e:E]->(b) WHERE e.w = 0 RETURN count(*) AS c'],
  ['bY2 edge-filter count reversed', 'MATCH (a)<-[e:E]-(b) WHERE e.w = 0 RETURN count(*) AS c'],
  ['bY3 any-type edge filter count', 'MATCH ()-[e]->() WHERE e.w > 2 RETURN count(e) AS c'],
  ['bY4 edge-value histogram', 'MATCH (a)-[e:E]->() RETURN e.w AS w, count(*) AS c'],
  ['bY5 labelled edge-value histogram', 'MATCH (a:Q)-[e:E]->() RETURN e.w AS w, count(*) AS c'],
  ['bY6 edge value sum', 'MATCH ()-[e:E]->() RETURN sum(e.w) AS s'],
  ['bY7 edge-filtered far sum', 'MATCH (a)-[e:E]->(b) WHERE e.w > 2 RETURN sum(b.n) AS s'],
  ['bY8 far key count DISTINCT far', 'MATCH (a)-[:E]->(b) RETURN b.k AS k, count(DISTINCT b) AS c'],
  ['bY9 labelled 2-hop far sum', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(c.n) AS s'],
  ['bY10 WITH expression sum', 'MATCH (a)-[:E]->(b) WITH b.n * 2 AS x RETURN sum(x) AS s'],
  ['bY11 IS NOT NULL min', 'MATCH (a)-[:E]->(b) WHERE b.k IS NOT NULL RETURN min(b.k) AS m'],
  ['bY12 undirected DISTINCT count', 'MATCH (a:Q)-[:E]-(b) RETURN count(DISTINCT b) AS c'],
  [
    'bY13 two-key page 1 hop',
    'MATCH (a)-[:E]->(b) RETURN b.n AS n ORDER BY b.k DESC, b.n DESC LIMIT 10',
  ],
  [
    'bY14 two-key page 2 hops',
    'MATCH (a)-[:E]->(b)-[:E]->(c) RETURN c.n AS n ORDER BY c.k, c.n LIMIT 10',
  ],
  ['bY15 count DISTINCT far value', 'MATCH (a)-[:E]->(b) RETURN count(DISTINCT b.k) AS c'],
  ['bY16 labelled reverse avg', 'MATCH (a:Q)<-[:E]-(b) RETURN avg(b.k) AS m'],
  [
    'bY17 filter then reverse hop count',
    'MATCH (a)-[:E]->(b) WHERE b.k > 90 MATCH (b)<-[:E]-(c) RETURN count(*) AS c',
  ],
  ['bY18 far range sum', 'MATCH (a)-[:E]->(b) WHERE b.n < 1000 RETURN sum(b.n) AS s'],
  [
    'bY19 NOT EXISTS in-edge count',
    'MATCH (a) WHERE NOT EXISTS { MATCH (a)<-[:E]-() } RETURN count(*) AS c',
  ],
  ['bY20 collect size', 'MATCH (a:Q)-[:E]->(b) WITH collect(b) AS bs RETURN size(bs) AS c'],
  [
    'bX1 OPTIONAL hop count by start',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) RETURN a.k AS k, count(b) AS c',
  ],
  [
    'bX2 top-10 far by count 2-hop',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN c.k AS k, count(*) AS c ORDER BY c DESC LIMIT 10',
  ],
  ['bX3 upper() key grouped', 'MATCH (a:Q)-[:E]->(b) RETURN upper(b.s) AS k, count(*) AS c'],
  [
    'bX4 CASE inside sum',
    'MATCH (a:Q)-[:E]->(b) RETURN sum(CASE WHEN b.k > 50 THEN 1 ELSE 0 END) AS c',
  ],
  ['bX5 two MATCH joined count', 'MATCH (a:Q)-[:E]->(b) MATCH (b)-[:F]->(c) RETURN count(*) AS c'],
  [
    'bX6 WITH filter then count',
    'MATCH (a:Q)-[:E]->(b) WITH b WHERE b.k < 10 RETURN count(*) AS c',
  ],
  ['bX7 RETURN DISTINCT far key 2-hop', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN DISTINCT c.k AS k'],
  [
    'bX8 far IN list count',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k IN [1, 2, 3, 5, 8] RETURN count(*) AS c',
  ],
  ['bX9 edge prop sum by start', 'MATCH (a:Q)-[r:E]->(b) RETURN a.k AS k, sum(r.w) AS s'],
  [
    'bX10 size(collect) per start',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs RETURN sum(size(bs)) AS s',
  ],
  [
    'bX11 starts-with filter count',
    "MATCH (a:Q)-[:E]->(b) WHERE b.s STARTS WITH 'a' RETURN count(*) AS c",
  ],
  ['bX12 coalesce sum', 'MATCH (a:Q)-[:E]->(b) RETURN sum(coalesce(b.k, 0)) AS s'],
  [
    'bX13 count DISTINCT pair 2-hop',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(DISTINCT [a, c]) AS d',
  ],
  [
    'bX14 min/max by middle',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN b.k AS k, min(c.n) AS lo, max(c.n) AS hi',
  ],
  [
    'bX15 OPTIONAL 2-hop sum by start',
    'MATCH (a:Q WHERE a.k < 20) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, sum(c.n) AS s',
  ],
  ['bX16 WITH count then avg', 'MATCH (a:Q)-[:E]->(b) WITH a, count(*) AS d RETURN avg(d) AS m'],
  [
    'bX17 top-5 start by sum',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS n, sum(b.n) AS s ORDER BY s DESC LIMIT 5',
  ],
  [
    'bX18 NOT EXISTS 2-hop count',
    'MATCH (a:Q)-[:E]->(b) WHERE NOT EXISTS { (b)-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  ['bX19 abs diff filter', 'MATCH (a:Q)-[:E]->(b) WHERE abs(a.k - b.k) < 5 RETURN count(*) AS c'],
  ['bX20 labels() grouped', 'MATCH (a:Q)-[:E]->(b) RETURN size(labels(b)) AS k, count(*) AS c'],
  // Item 3460: census batch W (reversed writing, comma joins, inline far props, NOT labels, IN / OR starts, WALK ranges).
  ['bW1 reversed hop far sum', 'MATCH (b)<-[:E]-(a:Q) RETURN sum(b.n) AS s'],
  ['bW2 reversed 2-hop DISTINCT', 'MATCH (c)<-[:E]-(b)<-[:E]-(a:Q) RETURN count(DISTINCT c) AS c'],
  [
    'bW3 comma 2-hop gated count',
    'MATCH (a:Q)-[:E]->(b), (b)-[:E]->(c) WHERE a.k = 1 RETURN count(*) AS c',
  ],
  [
    'bW4 inline far prop 2-hop start sum',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c {k: 3}) RETURN sum(a.n) AS s',
  ],
  ['bW5 NOT label far count', 'MATCH (a:Q)-[:E]->(b) WHERE NOT b:Q RETURN count(*) AS c'],
  [
    'bW6 IS NOT NULL far grouped',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k IS NOT NULL RETURN b.k AS k, count(*) AS c',
  ],
  [
    'bW7 start IN list 2-hop',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.k IN [1, 2, 3] RETURN count(*) AS c',
  ],
  ['bW8 start OR far sum', 'MATCH (a:Q)-[:E]->(b) WHERE a.k = 1 OR a.k = 2 RETURN sum(b.n) AS s'],
  ['bW9 WALK {1,2} count', 'MATCH WALK (a:Q)-[:E]->{1,2}(b) RETURN count(*) AS c'],
  [
    'bW10 WALK {1,3} gated far sum',
    'MATCH WALK (a:Q WHERE a.k < 5)-[:E]->{1,3}(b) RETURN sum(b.n) AS s',
  ],
  [
    'bW11 union types 2-hop DISTINCT',
    'MATCH (a:Q)-[:E|F]->(b)-[:E|F]->(c) RETURN count(DISTINCT c) AS c',
  ],
  [
    'bW12 undirected gated grouped',
    'MATCH (a:Q WHERE a.k < 10)-[:E]-(b) RETURN b.k AS k, count(*) AS c',
  ],
  [
    'bW13 middle label 3-hop count',
    'MATCH (a:Q)-[:E]->(b:Q)-[:E]->(c)-[:E]->(d) RETURN count(*) AS c',
  ],
  ['bW14 avg far by middle key', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN b.k AS k, avg(c.n) AS m'],
  [
    'bW15 WALK {1,3} path_length sum',
    'MATCH p = WALK (a:Q WHERE a.k = 1)-[:E]->{1,3}(b) RETURN sum(path_length(p)) AS s',
  ],
  [
    'bW16 EXISTS far grouped by start',
    'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { (b)-[:F]->() } RETURN a.k AS k, count(*) AS c',
  ],
  [
    'bW17 DISTINCT start 2-hop far label',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c:Q) RETURN count(DISTINCT a) AS c',
  ],
  [
    'bW18 OPTIONAL 2-hop count',
    'MATCH (a:Q WHERE a.k < 5) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(c) RETURN count(c) AS c',
  ],
  ['bW19 undirected 2-hop min far', 'MATCH (a:Q)-[:F]-(b)-[:F]-(c) RETURN min(c.n) AS m'],
  [
    'bW20 cross-edge compare 2-hop',
    'MATCH (a:Q)-[r:E]->(b)-[s:E]->(c) WHERE r.w < s.w RETURN count(*) AS c',
  ],
  // Item 3456: census batch V (quantifier ranges, ANY SHORTEST, gated OPTIONAL, UNWIND starts, aggregate expressions, cycles).
  ['bV1 trail range DISTINCT far', 'MATCH (a:Q)-[:E]->{1,2}(b) RETURN count(DISTINCT b) AS c'],
  [
    'bV2 ANY SHORTEST gated',
    'MATCH ANY SHORTEST (a:Q WHERE a.k = 1)-[:E]->{1,4}(b) RETURN count(*) AS c',
  ],
  [
    'bV3 gated OPTIONAL count',
    'MATCH (a:Q) WHERE a.k IN [1, 2] OPTIONAL MATCH (a)-[:E]->(b) RETURN count(b) AS c',
  ],
  ['bV4 FOR start keys', 'FOR x IN [1, 2, 3] MATCH (a:Q {k: x})-[:E]->(b) RETURN count(*) AS c'],
  [
    'bV5 CASE key one hop',
    'MATCH (a:Q)-[:E]->(b) RETURN CASE WHEN b.k > 50 THEN 1 ELSE 0 END AS g, count(*) AS c',
  ],
  [
    'bV6 double-bounded far range',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k > 10 AND b.k < 20 RETURN count(*) AS c',
  ],
  ['bV7 DISTINCT far string', 'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT b.s) AS c'],
  [
    'bV8 middle filter a <> c',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a <> c AND b.k = 3 RETURN count(*) AS c',
  ],
  [
    'bV9 edge key ordered group',
    'MATCH (a:Q)-[e:E]->(b) RETURN e.w AS w, count(*) AS c ORDER BY w',
  ],
  [
    'bV10 avg size collect',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b.n) AS ns RETURN avg(size(ns)) AS m',
  ],
  [
    'bV11 expression of aggregates',
    'MATCH (a:Q)-[:E]->(b) RETURN avg(b.n) AS m, max(b.n) - min(b.n) AS r',
  ],
  [
    'bV12 three-label 2-hop group',
    'MATCH (a:Q)-[:E]->(b:Q)-[:E]->(c:Q) RETURN c.k AS k, count(*) AS c',
  ],
  ['bV13 undirected 2-hop DISTINCT', 'MATCH (a:Q)-[:F]-(b)-[:F]-(c) RETURN count(DISTINCT c) AS c'],
  [
    'bV14 NOT EXISTS labelled far',
    'MATCH (a:Q) WHERE NOT EXISTS { (a)-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  [
    'bV15 top-3 avg by far key',
    'MATCH (a:Q)-[:E]->(b) RETURN b.k AS k, avg(b.n) AS m ORDER BY m DESC LIMIT 3',
  ],
  [
    'bV16 max of WITH counts',
    'MATCH (a:Q)-[:E]->(b) WITH b.k AS k, count(*) AS c RETURN max(c) AS m',
  ],
  ['bV17 WALK range DISTINCT', 'MATCH WALK (a:Q)-[:E]->{1,3}(b) RETURN count(DISTINCT b) AS c'],
  [
    'bV18 STARTS WITH and start gate',
    "MATCH (a:Q)-[:E]->(b) WHERE b.s STARTS WITH 'a' AND a.k < 30 RETURN count(*) AS c",
  ],
  ['bV19 two-hop cycle', 'MATCH (a:Q)-[:E]->(b)-[:E]->(a) RETURN count(*) AS c'],
  [
    'bV20 top-5 DISTINCT far key by start',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, count(DISTINCT b.k) AS d ORDER BY d DESC, k LIMIT 5',
  ],
  // Item 3448: census batch U (cross-end compares, co-occurrence, WITH top-k, stddev, CONTAINS, computed keys, {2}).
  ['bU1 cross-end compare', 'MATCH (a:Q)-[:E]->(b) WHERE b.k > a.k RETURN count(*) AS c'],
  ['bU2 co-occurrence a <> c', 'MATCH (a:Q)-[:E]->(b)<-[:E]-(c) WHERE a <> c RETURN count(*) AS c'],
  [
    'bU3 top-10 by WITH count',
    'MATCH (a:Q)-[:E]->(b) WITH b, count(*) AS d ORDER BY d DESC, b.n LIMIT 10 RETURN b.n AS n, d',
  ],
  ['bU4 avg and stddev', 'MATCH (a:Q)-[:E]->(b) RETURN avg(b.n) AS m, stddev_samp(b.n) AS s'],
  ['bU5 CONTAINS far', "MATCH (a:Q)-[:E]->(b) WHERE b.s CONTAINS 'b' RETURN count(*) AS c"],
  [
    'bU6 middle DISTINCT two types',
    'MATCH (a:Q)-[:E]->(b)-[:F]->(c) RETURN count(DISTINCT b) AS c',
  ],
  ['bU7 far IS NULL', 'MATCH (a:Q)-[:E]->(b) WHERE b.k IS NULL RETURN count(*) AS c'],
  ['bU8 computed far key', 'MATCH (a:Q)-[:E]->(b) RETURN b.k % 10 AS g, count(*) AS c'],
  [
    'bU9 WITH key count filter',
    'MATCH (a:Q)-[:E]->(b) WITH b.k AS k, count(*) AS c WHERE c > 100 RETURN count(*) AS n',
  ],
  ['bU10 {2} DISTINCT far', 'MATCH (a:Q)-[:E]->{2}(b) RETURN count(DISTINCT b) AS c'],
  [
    'bU11 count star plus aggs',
    'MATCH (a:Q)-[:E]->(b) RETURN count(*) AS c, sum(b.n) AS s, avg(b.k) AS m',
  ],
  ['bU12 edge IN list', 'MATCH (a:Q)-[r:E]->(b) WHERE r.w IN [1, 3] RETURN count(*) AS c'],
  [
    'bU13 DISTINCT far key page',
    'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.k AS k ORDER BY k LIMIT 5',
  ],
  [
    'bU14 middle-far key equal',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE b.k = c.k RETURN count(*) AS c',
  ],
  [
    'bU15 COUNT subquery top-5',
    'MATCH (a:Q) RETURN a.n AS n, COUNT { (a)-[:E]->() } AS d ORDER BY d DESC, n LIMIT 5',
  ],
  [
    'bU16 gated hop page',
    'MATCH (a:Q)-[:E]->(b) WHERE a.k = 1 RETURN b.n AS n ORDER BY n LIMIT 10',
  ],
  ['bU17 three-label chain', 'MATCH (a:Q)-[:E]->(b:Q)-[:E]->(c:Q) RETURN count(*) AS c'],
  [
    'bU18 collect per start count',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs RETURN count(*) AS c',
  ],
  ['bU19 max minus min', 'MATCH (a:Q)-[:E]->(b) RETURN max(b.n) - min(b.n) AS r'],
  [
    'bU20 two-hop gated far key group',
    'MATCH (a:Q WHERE a.k < 10)-[:E]->(b)-[:E]->(c) RETURN c.k AS k, count(*) AS n',
  ],
  // Item 3441: census batch T (top-k groups, OPTIONAL groups, CASE keys, IN lists, quantified edge WHERE, subqueries, OR).
  [
    'bT1 top-5 groups by count',
    'MATCH (a:Q)-[:E]->(b) RETURN b.k AS k, count(*) AS c ORDER BY c DESC, k LIMIT 5',
  ],
  [
    'bT2 OPTIONAL count grouped',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) RETURN a.k AS k, count(b) AS c',
  ],
  [
    'bT3 CASE key 2-hop',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN CASE WHEN c.k < 50 THEN 1 ELSE 2 END AS g, count(*) AS n',
  ],
  [
    'bT4 IN lists both ends',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k IN [1, 2, 3] AND a.k IN [4, 5] RETURN count(*) AS c',
  ],
  ['bT5 multi-label far', 'MATCH (a:Q)-[:E]->(b:P&Q) RETURN count(*) AS c'],
  [
    'bT6 edge WHERE in quantifier',
    'MATCH (a:Q WHERE a.k = 1)-[r:E WHERE r.w > 2]->{1,2}(b) RETURN count(*) AS c',
  ],
  [
    'bT7 3-hop far gate',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c)-[:E]->(d) WHERE d.k = 5 RETURN count(*) AS c',
  ],
  ['bT8 avg edge prop 2nd hop', 'MATCH (a:Q)-[:E]->(b)-[r:E]->(c) RETURN avg(r.w) AS m'],
  [
    'bT9 count DISTINCT far by start key',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, count(DISTINCT c) AS n',
  ],
  [
    'bT10 EXISTS with far prop',
    'MATCH (a:Q) WHERE EXISTS { (a)-[:E]->(b) WHERE b.k = 3 } RETURN count(*) AS c',
  ],
  [
    'bT11 COUNT subquery filter',
    'MATCH (a:Q) WHERE COUNT { (a)-[:E]->() } > 6 RETURN count(*) AS c',
  ],
  [
    'bT12 middle filter far sum',
    'MATCH (a:Q)-[:E]->(b WHERE b.k < 10)-[:E]->(c) RETURN sum(c.n) AS s',
  ],
  ['bT13 undirected grouped count', 'MATCH (a:Q)-[:E]-(b) RETURN b.k AS k, count(*) AS c'],
  ['bT14 inbound 2-hop DISTINCT', 'MATCH (a:Q)<-[:E]-(b)<-[:E]-(c) RETURN count(DISTINCT c) AS c'],
  ['bT15 STARTS WITH far', "MATCH (a:Q)-[:E]->(b) WHERE b.s STARTS WITH 'ab' RETURN count(*) AS c"],
  [
    'bT16 min max grouped by start',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, min(b.n) AS lo, max(b.n) AS hi',
  ],
  [
    'bT17 WITH DISTINCT then MATCH',
    'MATCH (a:Q)-[:E]->(b) WITH DISTINCT b MATCH (b)-[:F]->(c) RETURN count(*) AS c',
  ],
  ['bT18 size collect grouped', 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, size(collect(b)) AS n'],
  [
    'bT19 gated 2-hop top-10',
    'MATCH (a:Q WHERE a.k = 2)-[:E]->(b)-[:E]->(c) RETURN c.n AS n ORDER BY n DESC LIMIT 10',
  ],
  ['bT20 OR across ends', 'MATCH (a:Q)-[:E]->(b) WHERE a.k = 1 OR b.k = 1 RETURN count(*) AS c'],
  // Item 3431: census batch S (undirected / inbound aggregates, type(r), top-k WITH, collect-FOR, quantified filters, path_length, DISTINCT pairs).
  ['S1 undirected hop sum far', 'MATCH (a:Q)-[:E]-(b) RETURN sum(b.n) AS s'],
  ['S2 group by type(r)', 'MATCH (a:Q)-[r]->(b) RETURN type(r) AS t, count(*) AS c'],
  [
    'S3 top-k WITH then hop count',
    'MATCH (a:Q) WITH a ORDER BY a.n DESC LIMIT 100 MATCH (a)-[:E]->(b) RETURN count(*) AS c',
  ],
  [
    'S4 collect then FOR count',
    'MATCH (a:Q WHERE a.k < 5)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
  ],
  [
    'S5 quantified {1,2} far filter count',
    'MATCH (a:Q WHERE a.k < 20)-[:E]->{1,2}(b) WHERE b.k = 3 RETURN count(*) AS c',
  ],
  ['S6 coalesce key grouped', 'MATCH (a:Q)-[:E]->(b) RETURN coalesce(b.k, -1) AS k, count(*) AS c'],
  [
    'S7 2-hop avg grouped by start',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, avg(c.n) AS m',
  ],
  [
    'S8 path_length sum var-length',
    'MATCH p = (a:Q WHERE a.k < 10)-[:E]->{1,3}(b) RETURN sum(path_length(p)) AS s',
  ],
  [
    'S9 DISTINCT start far pairs count',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(DISTINCT [a, c]) AS c',
  ],
  ['S10 inbound hop max start', 'MATCH (a:Q)<-[:E]-(b) RETURN max(b.n) AS m'],
  [
    'S11 string concat key grouped',
    "MATCH (a:Q)-[:E]->(b) WHERE a.k < 20 RETURN b.s || '-' AS k, count(*) AS c",
  ],
  [
    'S12 two patterns shared far',
    'MATCH (a:Q)-[:E]->(c), (b:Q)-[:F]->(c) WHERE a.k = 1 RETURN count(*) AS c',
  ],
  [
    'S13 hop count where start in list',
    'MATCH (a:Q)-[:E]->(b) WHERE a.k IN [1, 2, 3, 4, 5] RETURN count(*) AS c',
  ],
  [
    'S14 WITH count filter then sum',
    'MATCH (a:Q)-[:E]->(b) WITH b, count(*) AS d WHERE d > 2 RETURN sum(b.n) AS s',
  ],
  [
    'S15 undirected 2-hop count',
    'MATCH (a:Q WHERE a.k < 10)-[:E]-(b)-[:E]-(c) RETURN count(*) AS c',
  ],
  ['S16 min edge prop grouped by far', 'MATCH (a:Q)-[e:E]->(b) RETURN b.k AS k, min(e.w) AS m'],
  // Item 3422: census batch R (comma joins, string predicates, COUNT subqueries, WITH-after-aggregate, labels(), FOR, OPTIONAL pages).
  ['R1 comma join on shared node', 'MATCH (a:Q)-[:E]->(b), (b)-[:F]->(c) RETURN count(*) AS c'],
  [
    'R2 hop STARTS WITH far',
    "MATCH (a:Q)-[:E]->(b) WHERE b.s STARTS WITH 'ax' RETURN count(*) AS c",
  ],
  [
    'R3 hop CONTAINS far grouped',
    "MATCH (a:Q)-[:E]->(b) WHERE b.s CONTAINS 'z1' RETURN a.k AS k, count(*) AS c",
  ],
  [
    'R4 COUNT subquery per start',
    'MATCH (a:Q) RETURN sum(COUNT { (a)-[:E]->(b) WHERE b.k > 50 }) AS s',
  ],
  [
    'R5 WITH agg then filter',
    'MATCH (a:Q)-[:E]->(b) WITH a, count(b) AS d WHERE d > 5 RETURN count(*) AS c',
  ],
  ['R6 group by labels(b)', 'MATCH (a:Q)-[:E]->(b) RETURN labels(b) AS l, count(*) AS c'],
  [
    'R7 FOR list then hop',
    'FOR x IN [1, 2, 3, 4, 5] MATCH (a:Q {k: x})-[:E]->(b) RETURN count(*) AS c',
  ],
  [
    'R8 ORDER BY count DESC LIMIT far',
    'MATCH (a:Q)-[:E]->(b) RETURN b.k AS k, count(*) AS c ORDER BY c DESC LIMIT 5',
  ],
  [
    'R9 OPTIONAL 2-hop page',
    'MATCH (a:Q WHERE a.k < 10) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(c) RETURN a.n AS x, c.n AS y ORDER BY y DESC LIMIT 5',
  ],
  ['R10 avg degree via WITH', 'MATCH (a:Q)-[:E]->(b) WITH a, count(*) AS d RETURN avg(d) AS m'],
  ['R11 two-hop sum of edge props', 'MATCH (a:Q)-[r:E]->(b)-[s:E]->(c) RETURN sum(r.w + s.w) AS t'],
  [
    'R12 hop far IS NOT NULL count',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k IS NOT NULL RETURN count(*) AS c',
  ],
  [
    'R13 COUNT DISTINCT far key gated',
    'MATCH (a:Q WHERE a.k < 30)-[:E]->(b) RETURN count(DISTINCT b.k) AS c',
  ],
  [
    'R14 max start key over hop exists',
    'MATCH (a:Q) WHERE EXISTS { (a)-[:F]->(:Q) } RETURN max(a.n) AS m',
  ],
  [
    'R15 hop far key IN param list',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k IN [3, 7, 11, 13, 17, 19] RETURN sum(b.n) AS s',
  ],
  [
    'R16 grouped 2-key start far',
    'MATCH (a:Q)-[:E]->(b) WHERE a.k < 10 RETURN a.k AS x, b.k AS y, count(*) AS c',
  ],
  // Item 3407: census batch Q (edge filters under other aggregates and groupings, inbound / mixed chains, gated pages).
  ['Q1 edge-filtered hop min far', 'MATCH (a:Q)-[e:E]->(b) WHERE e.w = 2 RETURN min(b.n) AS m'],
  ['Q2 edge-filtered hop avg edge', 'MATCH (a:Q)-[e:E]->(b) WHERE b.k < 20 RETURN avg(e.w) AS m'],
  [
    'Q3 edge-filtered hop grouped by start',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w < 2 RETURN a.k AS k, count(*) AS c',
  ],
  [
    'Q4 edge-filtered hop grouped by far',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w < 2 RETURN b.k AS k, count(*) AS c',
  ],
  ['Q5 inbound 2-hop count', 'MATCH (a:Q)<-[:E]-(b)<-[:E]-(c) RETURN count(*) AS c'],
  ['Q6 mixed-direction 2-hop count', 'MATCH (a:Q)-[:E]->(b)<-[:F]-(c) RETURN count(*) AS c'],
  [
    'Q7 both edges filtered 2-hop count',
    'MATCH (a:Q)-[r:E]->(b)-[s:E]->(c) WHERE r.w = 1 AND s.w = 2 RETURN count(*) AS c',
  ],
  [
    'Q8 2-hop page far key, gated start',
    'MATCH (a:Q WHERE a.k < 10)-[:E]->(b)-[:E]->(c) RETURN c.n AS x ORDER BY c.k DESC LIMIT 5',
  ],
  [
    'Q9 edge-filtered hop page',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w = 4 RETURN b.n AS x ORDER BY b.n DESC LIMIT 5',
  ],
  [
    'Q10 collect size over filtered hop',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b) WITH a, collect(b.n) AS xs RETURN sum(size(xs)) AS s',
  ],
  [
    'Q11 DISTINCT far rows, gated start',
    'MATCH (a:Q WHERE a.k < 20)-[:E]->(b) RETURN DISTINCT b.k AS k',
  ],
  [
    'Q12 edge-filtered hop sum far by label',
    'MATCH (a:P)-[e:F]->(b:Q) WHERE e.w > 2 RETURN sum(b.n) AS s',
  ],
  [
    'Q13 grouped by start, max far, edge filter',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w <> 0 RETURN a.k AS k, max(b.n) AS m',
  ],
  [
    'Q14 2-hop DISTINCT middle count, gated',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b)-[:E]->(c) RETURN count(DISTINCT b) AS c',
  ],
  [
    'Q15 edge prop CASE sum',
    'MATCH (a:Q)-[e:E]->(b) RETURN sum(CASE WHEN e.w > 2 THEN b.n ELSE 0 END) AS s',
  ],
  [
    'Q16 hop count with far IN list',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k IN [1, 5, 9, 33] RETURN count(*) AS c',
  ],
  // Item 3390: census batch P (GQL twins of items 3374-3389's start-gated Gremlin shapes).
  [
    'P1 start-filtered 2-hop count',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b)-[:E]->(c) RETURN count(*) AS c',
  ],
  [
    'P2 start + mid filtered 2-hop count',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b WHERE b.k IS NOT NULL)-[:E]->(c) RETURN count(*) AS c',
  ],
  [
    'P3 start-filtered hop group count',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b) RETURN b.k AS k, count(*) AS c',
  ],
  [
    'P4 start-filtered count DISTINCT far',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b) RETURN count(DISTINCT b) AS c',
  ],
  [
    'P5 start-filtered top-5 by far key',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b) RETURN b.n AS x ORDER BY b.k LIMIT 5',
  ],
  [
    'P6 edge-filtered count DISTINCT source',
    'MATCH (a)-[e:E WHERE e.w < 2]->(b) RETURN count(DISTINCT a) AS c',
  ],
  [
    'P7 start + edge filtered count',
    'MATCH (a:Q WHERE a.k < 50)-[e:E WHERE e.w = 3]->(b) RETURN count(*) AS c',
  ],
  [
    'P8 start-filtered hop then edge filter',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b)-[e:E WHERE e.w = 3]->(c) RETURN count(*) AS c',
  ],
  [
    'P9 start-filtered hop EXISTS count',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c) WHERE c.k = 3 } RETURN count(*) AS c',
  ],
  ['P10 start-filtered hop sum', 'MATCH (a:Q WHERE a.k < 50)-[:E]->(b) RETURN sum(b.n) AS s'],
  [
    'P11 start-filtered CASE sum',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b) RETURN sum(CASE WHEN b.k IS NOT NULL THEN 1 ELSE 2 END) AS s',
  ],
  [
    'P12 start-filtered OPTIONAL filtered count',
    'MATCH (a:Q WHERE a.k < 50) OPTIONAL MATCH (a)-[:E]->(b WHERE b.k = 3) RETURN count(*) AS c',
  ],
  [
    'P13 start-filtered hop not-self count',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b) WHERE b <> a RETURN count(*) AS c',
  ],
  [
    'P14 start-filtered var-length {1,2} count',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->{1,2}(b) RETURN count(*) AS c',
  ],
  [
    'P15 start-filtered 2-hop max',
    'MATCH (a:Q WHERE a.k < 50)-[:E]->(b)-[:E]->(c) RETURN max(c.n) AS m',
  ],
  [
    'P16 negated start filter hop count',
    'MATCH (a:Q WHERE NOT a.k < 50)-[:E]->(b) RETURN count(*) AS c',
  ],
  // Item 3365: census batch N.
  [
    'N1 var-length {1,3} count DISTINCT far',
    'MATCH (a:Q WHERE a.n < 600)-[:E]->{1,3}(b) RETURN count(DISTINCT b) AS c',
  ],
  ['N2 var-length {1,2} rows', 'MATCH (a:Q WHERE a.n < 3000)-[:E]->{1,2}(b) RETURN b.n AS x'],
  [
    'N3 OPTIONAL 2-hop chain count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b)-[:F]->(c) RETURN count(c) AS c',
  ],
  [
    'N4 CALL subquery degree',
    'MATCH (a:Q) CALL { WITH a MATCH (a)-[:E]->(b) RETURN count(b) AS d } RETURN sum(d) AS s',
  ],
  [
    'N5 NOT EXISTS with filter count',
    'MATCH (a:Q) WHERE NOT EXISTS { MATCH (a)-[:E]->(b) WHERE b.n > 100000 } RETURN count(*) AS c',
  ],
  ['N6 IN list on far', 'MATCH (a:Q)-[:E]->(b) WHERE b.k IN [1, 2, 3, 5, 8] RETURN count(*) AS c'],
  [
    'N7 CASE group count',
    "MATCH (a:Q)-[:E]->(b) RETURN CASE WHEN b.n > 100000 THEN 'hi' ELSE 'lo' END AS g, count(*) AS c",
  ],
  ['N8 coalesce sum', 'MATCH (a:Q)-[:E]->(b) RETURN sum(coalesce(b.k, 0)) AS s'],
  ['N9 UNWIND list count', 'MATCH (a:Q) UNWIND [a.n, a.n + 1] AS x RETURN count(x) AS c'],
  [
    'N10 multi-key ORDER LIMIT',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, b.n AS n ORDER BY k DESC, n ASC LIMIT 20',
  ],
  ['N11 DISTINCT pair count', 'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT [a.k, b.k]) AS c'],
  [
    'N12 per-start size(collect)',
    'MATCH (a:Q)-[:E]->(b) WITH a, size(collect(b)) AS d RETURN max(d) AS m',
  ],
  ['N13 min and max pair', 'MATCH (a:Q)-[:E]->(b) RETURN min(b.n) AS lo, max(b.n) AS hi'],
  ['N14 two-hop a <> c count', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a <> c RETURN count(*) AS c'],
  [
    'N15 OPTIONAL far-filter count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b WHERE b.k = 3) RETURN count(b) AS c',
  ],
  [
    'N16 WITH filter then hop sum',
    'MATCH (a:Q) WITH a WHERE a.k < 10 MATCH (a)-[:E]->(b) RETURN sum(b.n) AS s',
  ],
  // Item 3358: census batch M.
  [
    'M1 OPTIONAL MATCH F count per Q',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) RETURN a.n AS x, count(b) AS c',
  ],
  ['M2 STARTS WITH count', "MATCH (n:Q) WHERE n.s STARTS WITH 'a' RETURN count(*) AS c"],
  ['M3 CONTAINS rows', "MATCH (n:Q) WHERE n.s CONTAINS 'b' RETURN n.n AS x"],
  [
    'M4 UNION of two shapes',
    'MATCH (a:Q) RETURN a.k AS x UNION MATCH (b:Q)-[:E]->(c) RETURN c.k AS x',
  ],
  [
    'M5 WITH count(b) AS d WHERE d > 3',
    'MATCH (a:Q)-[:E]->(b) WITH a, count(b) AS d WHERE d > 3 RETURN count(*) AS c',
  ],
  [
    'M6 avg per key ORDER BY LIMIT',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, avg(b.n) AS m ORDER BY m DESC LIMIT 5',
  ],
  [
    'M7 edge filter count DISTINCT far',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w = 3 RETURN count(DISTINCT b) AS c',
  ],
  ['M8 EXISTS F to Q', 'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:F]->(:Q) } RETURN count(*) AS c'],
  [
    'M9 co-target a <> c count',
    'MATCH (a:Q)-[:E]->(b)<-[:E]-(c) WHERE a <> c RETURN count(*) AS c',
  ],
  ['M10 collect slice per key', 'MATCH (a:Q) RETURN a.k AS k, collect(a.n)[0..3] AS c'],
  ['M11 modulo filter sum', 'MATCH (a:Q)-[:E]->(b) WHERE b.n % 2 = 0 RETURN sum(b.n) AS s'],
  [
    'M12 WITH ORDER LIMIT then hop',
    'MATCH (a:Q) WITH a ORDER BY a.n DESC LIMIT 100 MATCH (a)-[:E]->(b) RETURN count(*) AS c',
  ],
  [
    'M13 DISTINCT far key ORDER LIMIT',
    'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.k AS k ORDER BY k LIMIT 10',
  ],
  ['M14 size(collect(DISTINCT))', 'MATCH (a:Q)-[:E]->(b) RETURN size(collect(DISTINCT b.k)) AS c'],
  [
    'M15 quantified {1,2} DISTINCT count',
    'MATCH (a:Q WHERE a.n < 3000)-[:E]->{1,2}(b) RETURN count(DISTINCT b) AS c',
  ],
  ['M16 max per far label key', 'MATCH (a:Q)-[:E]->(b:Q) RETURN b.k AS k, max(a.n) AS m'],
  ['L13 grouped by the far VERTEX', 'MATCH (a:Q)-[:E]->(b) RETURN b, count(*) AS d'],
  [
    'L1 FOR over collect round trip count',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs FOR b IN bs RETURN count(*) AS c',
  ],
  [
    'L2 CASE projection grouped',
    'MATCH (a:Q)-[:E]->(b) RETURN CASE WHEN b.n > 100000 THEN 1 ELSE 0 END AS hi, count(*) AS c',
  ],
  ['L3 collect head grouped', 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, collect(b.n)[0] AS first'],
  [
    'L4 string fn WHERE count',
    "MATCH (a:Q)-[:E]->(b) WHERE b.s STARTS WITH 'a' RETURN count(*) AS c",
  ],
  ['L5 two-pattern join count', 'MATCH (a:Q)-[:E]->(b), (b)-[:F]->(c) RETURN count(*) AS c'],
  [
    'L6 EXISTS with far property count',
    'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE b.n > 190000 } RETURN count(*) AS c',
  ],
  [
    'L7 ORDER BY two aggregates page',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, count(*) AS c, max(b.n) AS m ORDER BY c DESC, m DESC LIMIT 5',
  ],
  [
    'L8 SKIP-only grouped page',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, count(*) AS c ORDER BY k SKIP 90',
  ],
  [
    'L9 OPTIONAL chain with WHERE count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) WHERE b.n > 100000 RETURN count(b) AS c',
  ],
  ['L10 coalesce sum two hops', 'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN sum(coalesce(c.k, 0)) AS s'],
  [
    'L11 WITH aggregate then filter page',
    'MATCH (a:Q)-[:E]->(b) WITH b, count(*) AS d WHERE d > 1 RETURN b.n AS n ORDER BY n DESC LIMIT 5',
  ],
  ['L12 size of pattern list count', 'MATCH (a:Q) RETURN sum(COUNT { MATCH (a)-[:E]->() }) AS s'],
  [
    'K1 grouped count DISTINCT far',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, count(DISTINCT b) AS c',
  ],
  [
    'K2 NOT EXISTS far label',
    'MATCH (a:Q) WHERE NOT EXISTS { MATCH (a)-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  [
    'K3 WITH degree filter count',
    'MATCH (a:Q)-[:E]->(b) WITH a, count(b) AS d WHERE d > 6 RETURN count(*) AS c',
  ],
  [
    'K4 grouped avg page by agg',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, avg(b.n) AS m ORDER BY m DESC LIMIT 5',
  ],
  ['K5 two-cycle count', 'MATCH (a:Q)-[:E]->(b)-[:E]->(a) RETURN count(*) AS c'],
  ['K6 far IN list count', 'MATCH (a:Q)-[:E]->(b) WHERE b.k IN [1, 2, 3] RETURN count(*) AS c'],
  [
    'K7 DISTINCT far key page',
    'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.k AS k ORDER BY k LIMIT 10',
  ],
  [
    'K8 OPTIONAL grouped count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b:Q) RETURN a.k AS k, count(b) AS c',
  ],
  ['K9 edge-property group', 'MATCH (a:Q)-[e:E]->(b) RETURN e.w AS w, count(*) AS c'],
  ['K10 min max far', 'MATCH (a:Q)-[:E]->(b) RETURN min(b.n) AS lo, max(b.n) AS hi'],
  ['K11 cross-end compare count', 'MATCH (a:Q)-[:E]->(b) WHERE a.n < b.n RETURN count(*) AS c'],
  [
    'K12 two-hop distinct end count',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN count(DISTINCT c) AS c',
  ],
  [
    'J7 grouped page start key DESC',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS x, count(*) AS c ORDER BY x DESC LIMIT 5',
  ],
  [
    'J8 grouped page start key with sum',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS x, sum(b.n) AS s ORDER BY x DESC LIMIT 5',
  ],
  [
    'J13 grouped page start key with max',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS x, max(b.n) AS s ORDER BY x DESC LIMIT 5',
  ],
  [
    'J14 grouped page start key with min and count',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS x, min(b.s) AS s, count(*) AS c ORDER BY x DESC LIMIT 5',
  ],
  [
    'J9 DISTINCT page start key',
    'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT a.n AS x ORDER BY x DESC LIMIT 5',
  ],
  [
    'J10 WITH then page',
    'MATCH (a:Q)-[:E]->(b) WITH a, b RETURN a.n AS x, b.n AS y ORDER BY x DESC, y LIMIT 5',
  ],
  [
    'J11 page start key non-key column',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS x, b.n AS y ORDER BY x DESC LIMIT 5',
  ],
  [
    'J12 page two start keys',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS x, a.n AS z, b.n AS y ORDER BY x DESC, z, y LIMIT 5',
  ],
  [
    'J1 two-hop page start key first',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN a.k AS x, c.n AS y ORDER BY x DESC, y LIMIT 5',
  ],
  [
    'J2 one-hop page start key asc far desc',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS x, b.n AS y ORDER BY x, y DESC LIMIT 5',
  ],
  [
    'J3 in-hop page start key first',
    'MATCH (a:Q)<-[:E]-(b) RETURN a.k AS x, b.k AS y ORDER BY x DESC, y LIMIT 5',
  ],
  [
    'J4 one-hop page start only column',
    'MATCH (a:Q)-[:E]->(b) RETURN a.n AS x ORDER BY x DESC LIMIT 5',
  ],
  [
    'J5 one-hop page start key, far key, SKIP',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS x, b.k AS y ORDER BY x, y SKIP 10 LIMIT 5',
  ],
  [
    'J6 one-hop page start key and far n with WHERE',
    'MATCH (a:Q)-[:E]->(b) WHERE b.n > 100 RETURN a.k AS x, b.n AS y ORDER BY x DESC, y LIMIT 5',
  ],
  ['I1 toUpper grouped count', 'MATCH (a:Q)-[:E]->(b) RETURN upper(b.s) AS u, count(*) AS c'],
  [
    'I2 substring filter count',
    "MATCH (a:Q)-[:E]->(b) WHERE substring(b.s, 0, 1) = '1' RETURN count(*) AS c",
  ],
  [
    'I3 CASE key grouped count',
    "MATCH (a:Q)-[:E]->(b) RETURN CASE WHEN b.n > 100000 THEN 'hi' ELSE 'lo' END AS t, count(*) AS c",
  ],
  ['I4 arithmetic key grouped count', 'MATCH (a:Q)-[:E]->(b) RETURN b.n % 10 AS d, count(*) AS c'],
  [
    'I6 char_length filter grouped',
    'MATCH (a:Q)-[:E]->(b) WHERE char_length(b.s) > 5 RETURN a.k AS k, count(*) AS c',
  ],
  [
    'I7 start-key arithmetic grouped sum',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k % 5 AS d, sum(b.n) AS s',
  ],
  ['I8 abs filter count', 'MATCH (a:Q)-[:E]->(b) WHERE abs(b.n - a.n) < 1000 RETURN count(*) AS c'],
  [
    'I9 coalesce filter count',
    'MATCH (a:Q)-[:E]->(b) WHERE coalesce(b.k, 0) = 3 RETURN count(*) AS c',
  ],
  [
    'I10 string concat key page',
    "MATCH (a:Q)-[:E]->(b) RETURN a.s || '-' || b.s AS p ORDER BY p LIMIT 3",
  ],
  [
    'I11 NOT IN list count',
    'MATCH (a:Q)-[:E]->(b) WHERE NOT b.k IN [1, 2, 3] RETURN count(*) AS c',
  ],
  [
    'I12 STARTS WITH far count',
    "MATCH (a:Q)-[:E]->(b) WHERE b.s STARTS WITH '19' RETURN count(*) AS c",
  ],
  ['H1 collect far n size', 'MATCH (a:Q)-[:E]->(b) RETURN size(collect(b.n)) AS s'],
  ['H2 path length count', 'MATCH p = (a:Q)-[:E]->(b) RETURN count(p) AS c'],
  ['H3 return nodes page', 'MATCH (a:Q)-[:E]->(b) RETURN b LIMIT 5'],
  [
    'H4 FOR over collect count',
    'MATCH (a:Q) WITH collect(a.n) AS xs FOR x IN xs RETURN count(*) AS c',
  ],
  [
    'H5 grouped collect size max',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b.n) AS ns RETURN max(size(ns)) AS m',
  ],
  [
    'H6 ORDER BY no LIMIT count',
    'MATCH (a:Q)-[:E]->(b) WITH b.n AS n ORDER BY n RETURN count(*) AS c',
  ],
  ['H7 DISTINCT far n count', 'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT b.n) AS c'],
  ['H8 nodes of path size', 'MATCH p = (a:Q)-[:E]->()-[:E]->(c) RETURN sum(size(nodes(p))) AS s'],
  [
    'H9 WITH DISTINCT pair count',
    'MATCH (a:Q)-[:E]->(b) WITH DISTINCT a.k AS x, b.k AS y RETURN count(*) AS c',
  ],
  ['H10 collect DISTINCT size', 'MATCH (a:Q)-[:E]->(b) RETURN size(collect(DISTINCT b.k)) AS s'],
  [
    'H11 two-hop RETURN DISTINCT c page',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN DISTINCT c.n AS n LIMIT 5',
  ],
  ['H12 grouped avg two keys', 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS x, b.k AS y, avg(b.n) AS m'],
  [
    'G1 three-hop chain far WHERE count',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c)-[:E]->(d) WHERE d.k = 3 RETURN count(*) AS c',
  ],
  [
    'G2 three-hop chain middle WHERE count',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c)-[:E]->(d) WHERE c.k = 3 RETURN count(*) AS c',
  ],
  [
    'G3 OPTIONAL chain two hops count(c)',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(c) RETURN count(c) AS c',
  ],
  ['G4 var-length sum far', 'MATCH (a:Q)-[:E]->{1,2}(b) RETURN sum(b.n) AS s'],
  ['G5 var-length grouped by start', 'MATCH (a:Q)-[:E]->{1,2}(b) RETURN a.k AS k, count(*) AS c'],
  [
    'G6 UNION ALL of two counts',
    'MATCH (a:Q)-[:E]->(b) RETURN count(*) AS c UNION ALL MATCH (a:Q)-[:F]->(b) RETURN count(*) AS c',
  ],
  [
    'G7 two-hop WHERE middle and far',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE b.k = 1 AND c.k = 2 RETURN count(*) AS c',
  ],
  [
    'G8 two-hop start-keyed sum far',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN a.k AS k, sum(c.n) AS s',
  ],
  [
    'G9 two-hop edge WHERE count',
    'MATCH (a:Q)-[r:E]->(b)-[s:E]->(c) WHERE r.w > 2 AND s.w > 2 RETURN count(*) AS c',
  ],
  ['G10 star two arms count', 'MATCH (b)<-[:E]-(a:Q)-[:E]->(c) RETURN count(*) AS c'],
  [
    'G11 two-hop DISTINCT far grouped',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN a.k AS k, count(DISTINCT c) AS d',
  ],
  ['G12 three-hop count', 'MATCH (a:Q)-[:E]->()-[:E]->()-[:E]->(d) RETURN count(*) AS c'],
  [
    'G13 OPTIONAL hop then WHERE count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) WITH a, b WHERE b IS NULL RETURN count(*) AS c',
  ],
  [
    'G14 two-hop max far ORDER BY page',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN a.k AS k, max(c.n) AS m ORDER BY m DESC LIMIT 3',
  ],
  [
    'F1 CASE in WHERE count',
    'MATCH (a:Q)-[:E]->(b) WHERE CASE WHEN b.n > 100000 THEN true ELSE false END RETURN count(*) AS c',
  ],
  [
    'F2 nested EXISTS count',
    'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c:Q) } } RETURN count(*) AS c',
  ],
  [
    'F3 two-key ORDER BY page after hop',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS x, b.n AS y ORDER BY x DESC, y LIMIT 5',
  ],
  ['F4 var-length count 1..2', 'MATCH (a:Q)-[:E]->{1,2}(b) RETURN count(*) AS c'],
  ['F5 var-length DISTINCT endpoints', 'MATCH (a:Q)-[:E]->{1,2}(b) RETURN count(DISTINCT b) AS c'],
  [
    'F6 coalesce in RETURN grouped',
    'MATCH (a:Q)-[:E]->(b) RETURN coalesce(b.k, -1) AS k, count(*) AS c',
  ],
  [
    'F7 OR across ends count',
    'MATCH (a:Q)-[:E]->(b) WHERE a.k = 3 OR b.k = 3 RETURN count(*) AS c',
  ],
  [
    'F8 NOT EXISTS hop grouped',
    'MATCH (a:Q) WHERE NOT EXISTS { MATCH (a)-[:F]->() } RETURN a.k AS k, count(*) AS c',
  ],
  [
    'F9 IN list on far grouped',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k IN [1, 2, 3] RETURN a.k AS k, count(*) AS c',
  ],
  [
    'F10 two-hop ORDER BY far DESC LIMIT',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN c.n AS n ORDER BY n DESC LIMIT 3',
  ],
  ['F11 sum of a product', 'MATCH (a:Q)-[:E]->(b) RETURN sum(a.n * b.n) AS s'],
  ['F12 count DISTINCT pair', 'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT [a.k, b.k]) AS c'],
  [
    'F13 avg grouped by far key two hops',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN c.k AS k, avg(a.n) AS m',
  ],
  [
    'F14 min max together grouped',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, min(b.n) AS lo, max(b.n) AS hi',
  ],
  [
    'E17 WHERE on edge prop grouped count',
    'MATCH (a:Q)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k, count(*) AS c',
  ],
  [
    'E1 MATCH MATCH with WHERE on the second',
    'MATCH (a:Q)-[:E]->(b) MATCH (b)-[:E]->(c) WHERE c.k = 3 RETURN count(*) AS c',
  ],
  [
    'E2 MATCH WHERE then MATCH',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k = 3 MATCH (b)-[:E]->(c) RETURN count(*) AS c',
  ],
  [
    'E3 WITH grouped then filter count',
    'MATCH (a:Q)-[:E]->(b) WITH b, count(*) AS d WHERE d > 2 RETURN count(*) AS c',
  ],
  [
    'E4 two aggregates grouped',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, count(*) AS c, sum(b.n) AS s',
  ],
  [
    'E5 grouped avg ORDER BY LIMIT',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, avg(b.n) AS m ORDER BY m DESC LIMIT 3',
  ],
  [
    'E6 collect then UNWIND count',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
  ],
  [
    'E7 CASE sum grouped',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, sum(CASE WHEN b.n > 100000 THEN 1 ELSE 0 END) AS s',
  ],
  [
    'E8 string ENDS WITH grouped count',
    "MATCH (a:Q)-[:E]->(b) WHERE b.s ENDS WITH '1' RETURN a.k AS k, count(*) AS c",
  ],
  [
    'E9 two-hop grouped count DISTINCT',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN a.k AS k, count(DISTINCT c) AS c',
  ],
  ['E10 EXISTS as a comma join', 'MATCH (a:Q), (a)-[:F]->() RETURN count(DISTINCT a) AS c'],
  [
    'E11 ORDER BY count DESC LIMIT two keys',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS x, b.k AS y, count(*) AS c ORDER BY c DESC LIMIT 5',
  ],
  [
    'E12 OPTIONAL hop grouped min',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, min(b.n) AS m',
  ],
  [
    'E13 WHERE on edge prop grouped sum',
    'MATCH (a:Q)-[r:E]->(b) WHERE r.w > 2 RETURN a.k AS k, sum(b.n) AS s',
  ],
  [
    'E14 count of a far property IS NOT NULL',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k IS NOT NULL RETURN count(*) AS c',
  ],
  [
    'E15 grouped by two hops far key',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN c.k AS k, count(*) AS n',
  ],
  [
    'E16 max of size of collect',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b.n) AS xs RETURN max(size(xs)) AS m',
  ],
  [
    'D13 middle close one pattern',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(b) RETURN count(*) AS c',
  ],
  [
    'D14 fork of three as chain+fork',
    'MATCH (b)<-[:E]-(a:Q)-[:F]->(c), (a)-[:E]->(d) RETURN count(*) AS c',
  ],
  ['D15 fork of two comma', 'MATCH (a:Q)-[:E]->(b), (a)-[:F]->(c) RETURN count(*) AS c'],
  [
    'D1 closing MATCH MATCH form',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) MATCH (a)-[:F]->(c) RETURN count(*) AS c',
  ],
  [
    'D2 closing reversed comma',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (c)<-[:F]-(a) RETURN count(*) AS c',
  ],
  [
    'D3 fork of three comma',
    'MATCH (a:Q)-[:E]->(b), (a)-[:F]->(c), (a)-[:E]->(d) RETURN count(*) AS c',
  ],
  ['D4 WHERE-joined pair', 'MATCH (a:Q)-[:E]->(b), (c)-[:E]->(d) WHERE b = c RETURN count(*) AS c'],
  ['D5 chain as MATCH MATCH', 'MATCH (a:Q)-[:E]->(b) MATCH (b)-[:E]->(c) RETURN count(*) AS c'],
  ['D6 chain comma reversed second', 'MATCH (a:Q)-[:E]->(b), (c)<-[:E]-(b) RETURN count(*) AS c'],
  [
    'D7 closing comma grouped',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c) RETURN a.k AS k, count(*) AS c',
  ],
  [
    'D8 closing one-pattern grouped (ctl)',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN a.k AS k, count(*) AS c',
  ],
  ['D9 closing comma sum', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c) RETURN sum(b.n) AS s'],
  [
    'D10 square comma',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c)-[:E]->(d), (a)-[:F]->(d) RETURN count(*) AS c',
  ],
  [
    'D11 closing hop on a middle node',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (b)-[:F]->(c) RETURN count(*) AS c',
  ],
  [
    'D12 two closing hops',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c), (a)-[:F]->(b) RETURN count(*) AS c',
  ],
  [
    'C17 triangle one pattern closed',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN count(*) AS c',
  ],
  ['C1 node property sum', 'MATCH (a:Q) RETURN sum(a.n) AS s'],
  ['C2 grouped node avg', 'MATCH (a:P) RETURN a.k AS k, avg(a.n) AS m'],
  [
    'C3 node count WHERE string CONTAINS',
    "MATCH (a:P) WHERE a.s CONTAINS 'b' RETURN count(*) AS c",
  ],
  [
    'C4 node ORDER BY two keys LIMIT',
    'MATCH (a:Q) RETURN a.k AS k, a.n AS n ORDER BY k, n DESC LIMIT 10',
  ],
  [
    'C5 hop count WHERE far IN list',
    'MATCH (a:Q)-[:E]->(b) WHERE b.k IN [1, 2, 3] RETURN count(*) AS c',
  ],
  ['C6 hop DISTINCT far count', 'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT b) AS c'],
  [
    'C7 two hops DISTINCT far count',
    'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN count(DISTINCT c) AS c',
  ],
  ['C8 hop far property DISTINCT values', 'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.k AS k'],
  [
    'C9 hop WHERE NOT edge exists',
    'MATCH (a:Q)-[:E]->(b) WHERE NOT EXISTS { (b)-[:F]->() } RETURN count(*) AS c',
  ],
  [
    'C10 hop grouped count ORDER BY count DESC LIMIT',
    'MATCH (a:Q)-[:E]->(b) RETURN b.k AS k, count(*) AS c ORDER BY c DESC LIMIT 5',
  ],
  ['C11 undirected hop count', 'MATCH (a:Q)-[:E]-(b) RETURN count(*) AS c'],
  ['C12 undirected hop grouped sum', 'MATCH (a:Q)-[:E]-(b) RETURN a.k AS k, sum(b.n) AS s'],
  ['C13 hop edge-prop grouped max', 'MATCH (a:Q)-[r:E]->(b) RETURN a.k AS k, max(r.w) AS m'],
  [
    'C14 three-pattern triangle-ish count',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c) RETURN count(*) AS c',
  ],
  [
    'C15 CASE inside sum after hop',
    'MATCH (a:Q)-[:E]->(b) RETURN sum(CASE WHEN b.n > 100000 THEN 1 ELSE 0 END) AS s',
  ],
  [
    'C16 hop collect DISTINCT size',
    'MATCH (a:Q)-[:E]->(b) RETURN size(collect(DISTINCT b.k)) AS c',
  ],
  [
    'B17 OPTIONAL two hops grouped count (2979 ctl)',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->()-[:E]->(c) RETURN a.k AS k, count(c) AS m',
  ],
  [
    'B1 OPTIONAL two hops grouped max',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->()-[:E]->(c) RETURN a.k AS k, max(c.n) AS m',
  ],
  [
    'B2 OPTIONAL far-keyed sum',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, sum(a.n) AS s',
  ],
  ['B3 grouped size(collect)', 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, size(collect(b.n)) AS c'],
  ['B4 reduce over collect', 'MATCH (a:Q)-[:E]->(b) WITH collect(b.n) AS xs RETURN size(xs) AS c'],
  [
    'B5 path length sum var-length',
    'MATCH p = (a:Q)-[:E]->{1,2}(b) RETURN sum(path_length(p)) AS s',
  ],
  [
    'B6 nested WITH grouped then avg',
    'MATCH (a:Q)-[:E]->(b) WITH a.k AS k, count(*) AS c RETURN avg(c) AS a',
  ],
  ['B7 FOR then aggregate', 'MATCH (a:Q) FOR x IN [1, 2] RETURN sum(x * a.n) AS s'],
  [
    'B8 EXISTS with property grouped',
    'MATCH (a:Q) WHERE EXISTS { (a)-[:E]->(b) WHERE b.n > 100000 } RETURN a.k AS k, count(*) AS c',
  ],
  [
    'B9 grouped count DISTINCT far key',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, count(DISTINCT b.k) AS c',
  ],
  [
    'B10 two keys grouped count',
    'MATCH (a:Q)-[:E]->(b) RETURN a.k AS ak, b.k AS bk, count(*) AS c',
  ],
  ['B11 grouped min string', 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, min(b.s) AS m'],
  [
    'B12 WHERE on both ends grouped sum',
    'MATCH (a:Q)-[:E]->(b) WHERE a.n < b.n RETURN a.k AS k, sum(b.n) AS s',
  ],
  [
    'B13 OPTIONAL grouped avg',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, avg(b.n) AS m',
  ],
  [
    'B14 OPTIONAL with far label grouped max',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b:Q) RETURN a.k AS k, max(b.n) AS m',
  ],
  [
    'B15 grouped collect then size outside',
    'MATCH (a:Q)-[:E]->(b) WITH a.k AS k, collect(b.n) AS xs RETURN k, size(xs) AS c',
  ],
  ['B16 coalesce sum grouped', 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, sum(coalesce(b.k, 0)) AS s'],
  ['A19 hop grouped max (no OPTIONAL)', 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, max(b.n) AS m'],
  [
    'A20 OPTIONAL hop grouped sum',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, sum(b.n) AS s',
  ],
  [
    'A21 OPTIONAL hop grouped count(b.n)',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, count(b.n) AS c',
  ],
  ['A1 OPTIONAL hop property sum', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN sum(b.n) AS s'],
  [
    'A2 OPTIONAL hop grouped max',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, max(b.n) AS m',
  ],
  ['A3 var-length 1..2 count', 'MATCH (a:Q)-[:E]->{1,2}(b) RETURN count(*) AS c'],
  [
    'A4 CASE group key count',
    "MATCH (a)-[:E]->(b) RETURN CASE WHEN b.n > 100000 THEN 'hi' ELSE 'lo' END AS g, count(*) AS c",
  ],
  ['A5 size of collect', 'MATCH (a:Q)-[:E]->(b) RETURN size(collect(b.n)) AS c'],
  [
    'A6 string STARTS WITH after hop',
    "MATCH (a:Q)-[:E]->(b) WHERE b.s STARTS WITH 'ab' RETURN count(*) AS c",
  ],
  [
    'A7 WITH grouped then max of counts',
    'MATCH (a)-[:E]->(b) WITH b.k AS k, count(*) AS c RETURN max(c) AS m',
  ],
  [
    'A8 DISTINCT two columns count',
    'MATCH (a:Q)-[:E]->(b) WITH DISTINCT a.k AS x, b.k AS y RETURN count(*) AS c',
  ],
  ['A9 count DISTINCT after hop', 'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT b.k) AS c'],
  ['A10 avg of property two hops', 'MATCH (a:Q)-[:E]->()-[:E]->(c) RETURN avg(c.n) AS a'],
  ['A11 edge property sum', 'MATCH (a:Q)-[r:E]->(b) RETURN sum(r.w) AS s'],
  ['A12 edge property filter count', 'MATCH (a:Q)-[r:E]->(b) WHERE r.w > 2 RETURN count(*) AS c'],
  ['A13 min of string', 'MATCH (a:Q)-[:E]->(b) RETURN min(b.s) AS m'],
  ['A14 grouped by label count', 'MATCH (a:Q)-[:E|F]->(b) RETURN count(*) AS c'],
  ['A15 IS NULL count after hop', 'MATCH (a:Q)-[:E]->(b) WHERE b.k IS NULL RETURN count(*) AS c'],
  ['A16 ORDER BY property LIMIT', 'MATCH (a:Q)-[:E]->(b) RETURN b.n AS n ORDER BY n DESC LIMIT 5'],
  [
    'A17 grouped sum ORDER BY LIMIT',
    'MATCH (a:Q)-[:E]->(b) RETURN b.k AS k, sum(b.n) AS s ORDER BY s DESC LIMIT 3',
  ],
  ['A18 two-pattern join count', 'MATCH (a:Q)-[:E]->(b), (b)-[:F]->(c) RETURN count(*) AS c'],
  ['Z1 OPTIONAL hop count(b)', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN count(b) AS c'],
  [
    'Z2 OPTIONAL hop grouped count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, count(b) AS c',
  ],
  [
    'Z3 OPTIONAL two hops count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(c) RETURN count(c) AS c',
  ],
  ['Z4 COUNT subquery sum', 'MATCH (a:Q) RETURN sum(COUNT { (a)-[:E]->(b) }) AS s'],
  ['Z5 COUNT subquery grouped', 'MATCH (a:Q) RETURN a.k AS k, sum(COUNT { (a)-[:E]->() }) AS s'],
  [
    'Z6 EXISTS two hop count',
    'MATCH (a:Q) WHERE EXISTS { (a)-[:E]->()-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  [
    'Z7 VALUE subquery max',
    'MATCH (a:Q) RETURN max(VALUE { MATCH (a)-[:E]->(b) RETURN count(*) }) AS m',
  ],
  ['Z8 LET then count', 'MATCH (a:Q)-[:E]->(b) LET x = b.n * 2 RETURN sum(x) AS s'],
  ['Z9 FOR over collect', 'MATCH (a:Q) FOR x IN [1, 2, 3] RETURN count(*) AS c'],
  [
    'Z10 UNION ALL counts',
    'MATCH (a:Q) RETURN count(*) AS c UNION ALL MATCH (a:P) RETURN count(*) AS c',
  ],
  [
    'Z11 OPTIONAL with WHERE count',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) WHERE b.k > 1 RETURN count(b) AS c',
  ],
  [
    'Z12 NOT EXISTS hop with label',
    'MATCH (a:Q) WHERE NOT EXISTS { (a)-[:E]->(:Q) } RETURN count(*) AS c',
  ],
  [
    'Y1 grouped wrapped ORDER BY LIMIT',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, 2 * count(*) AS s ORDER BY s DESC LIMIT 5',
  ],
  [
    'Y2 grouped bare ORDER BY LIMIT',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, count(*) AS s ORDER BY s DESC LIMIT 5',
  ],
  [
    'Y3 WITH grouped then filter count',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) WITH a.k AS k, count(*) AS c WHERE c > 100 RETURN count(*) AS n',
  ],
  [
    'Y4 WITH grouped then sum',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) WITH a.k AS k, count(*) AS c RETURN sum(c) AS n',
  ],
  [
    'Y5 WITH grouped wrapped then max',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) WITH a.k AS k, avg(c.n) * 2 AS m RETURN max(m) AS n',
  ],
  [
    'Y6 GROUP BY wrapped',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, sum(c.n) * 2 AS s GROUP BY k',
  ],
  [
    'Y7 grouped count DISTINCT',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, count(DISTINCT c) AS s',
  ],
  [
    'Y8 grouped count DISTINCT + 1',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, count(DISTINCT c) + 1 AS s',
  ],
  [
    'Y9 grouped two aggs ratio',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, sum(c.n) / count(*) AS s',
  ],
  [
    'Y10 grouped collect size',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, size(collect(c.n)) AS s',
  ],
  ['X1 grouped sum(2)', 'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, sum(2) AS s'],
  ['X2 grouped 2*count(*)', 'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, 2 * count(*) AS s'],
  ['X3 grouped count(*) bare', 'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, count(*) AS s'],
  ['X4 grouped count(r)', 'MATCH (a:P)-[r:E]->(b)-[:E]->(c) RETURN a.k AS k, count(r) AS s'],
  ['X5 grouped avg(c.n) + 1', 'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, avg(c.n) + 1 AS s'],
  ['X6 grouped avg(c.n) bare', 'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, avg(c.n) AS s'],
  [
    'X7 grouped CASE count',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, CASE WHEN count(*) > 5 THEN 1 ELSE 0 END AS s',
  ],
  ['X8 grouped sum(c.n) * 2 one hop', 'MATCH (a:P)-[:E]->(b) RETURN a.k AS k, sum(b.n) * 2 AS s'],
  ['X9 grouped count + 1 one hop', 'MATCH (a:P)-[:E]->(b) RETURN a.k AS k, count(*) + 1 AS s'],
  ['X10 grouped max(2) two hops', 'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, max(2) AS s'],
  [
    'X11 grouped by c.k sum * 2',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN c.k AS k, sum(c.n) * 2 AS s',
  ],
  [
    'X12 grouped by b.k count / 2',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN b.k AS k, count(*) / 2 AS s',
  ],
  ['W19 count(*) named r', 'MATCH (a:Q)-[r:E]->(b)-[:E]->(c) RETURN count(*) AS x'],
  ['W0 avg(c.n) bare two hops', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN avg(c.n) AS x'],
  ['W1 avg(1) over hop', 'MATCH (a:Q)-[:E]->(b) RETURN avg(1) AS x'],
  ['W2 max(2) over hop', 'MATCH (a:Q)-[:E]->(b) RETURN max(2) AS x'],
  ['W3 count(1) over two hops', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(1) AS x'],
  ['W4 count(b) over two hops', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(b) AS x'],
  ['W5 count(a) over hop', 'MATCH (a:Q)-[:E]->(b) RETURN count(a) AS x'],
  ['W6 sum(b.n) * 2 over hop', 'MATCH (a:Q)-[:E]->(b) RETURN sum(b.n) * 2 AS x'],
  ['W7 avg(c.n) + 1 over two hops', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN avg(c.n) + 1 AS x'],
  [
    'W8 count(DISTINCT c) + 1 two hops',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(DISTINCT c) + 1 AS x',
  ],
  ['W9 count ORDER BY one row', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(*) AS c ORDER BY c'],
  ['W10 count LIMIT 1', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(*) AS c LIMIT 1'],
  [
    'W11 WITH count then *2',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WITH count(*) AS c RETURN c * 2 AS x',
  ],
  [
    'W12 CASE over count',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN CASE WHEN count(*) > 0 THEN 1 ELSE 0 END AS x',
  ],
  ['W13 count = 0', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(*) = 0 AS x'],
  [
    'W14 max - min over two hops',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN max(c.n) - min(c.n) AS x',
  ],
  ['W15 sum(c.n) * 2 two hops', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(c.n) * 2 AS x'],
  ['W16 count(r) two hops', 'MATCH (a:Q)-[r:E]->(b)-[:E]->(c) RETURN count(r) AS x'],
  [
    'W17 coalesce(count(*), 0)',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN coalesce(count(*), 0) AS x',
  ],
  ['W18 min(2) two hops', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN min(2) AS x'],
  ['B2 grouped chain count', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN c.k AS k, count(*) AS c'],
  ['K1 2 * count(*) over the hop', 'MATCH (a:Q)-[:E]->(b) RETURN 2 * count(*) AS s'],
  ['K2 sum(2) over two hops', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(2) AS s'],
  ['K3 count(*) over two hops', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(*) AS s'],
  ['K4 2 * count(*) over two hops', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN 2 * count(*) AS s'],
  ['L1 sum(1) over the hop', 'MATCH (a:Q)-[:E]->(b) RETURN sum(1) AS s'],
  ['L2 count(*) over the hop', 'MATCH (a:Q)-[:E]->(b) RETURN count(*) AS s'],
  [
    'L3 sum(path_length(p)) two hops',
    'MATCH p = (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(path_length(p)) AS s',
  ],
  ['L4 max(path_length(p))', 'MATCH p = (a:Q)-[:E]->(b) RETURN max(path_length(p)) AS s'],
  ['D1 count(DISTINCT b) twin', 'MATCH (a:P)-[:E]->(b) RETURN count(DISTINCT b) AS c'],
  [
    'D2 WITH DISTINCT b.k count',
    'MATCH (a:P)-[:E]->(b) WITH DISTINCT b.k AS k RETURN count(*) AS c',
  ],
  ['D3 count(DISTINCT b.k) twin', 'MATCH (a:P)-[:E]->(b) RETURN count(DISTINCT b.k) AS c'],
  ['G1 WITH ORDER BY then count', 'MATCH (a:P)-[:E]->(b) WITH b ORDER BY b.n RETURN count(*) AS c'],
  [
    'G2 WITH ORDER BY then max',
    'MATCH (a:P)-[:E]->(b) WITH b.n AS n ORDER BY n RETURN max(n) AS m',
  ],
  ['G3 WITH DISTINCT b count', 'MATCH (a:P)-[:E]->(b) WITH DISTINCT b RETURN count(*) AS c'],
  ['G4 count DISTINCT labels', 'MATCH (a:P)-[:E]->(b) RETURN count(DISTINCT labels(b)) AS c'],
  ['G5 size of collect', 'MATCH (a:P)-[:E]->(b) RETURN size(collect(b.n)) AS c'],
  [
    'G6 UNWIND collect count',
    'MATCH (a:P)-[:E]->(b) WITH collect(b.n) AS l UNWIND l AS x RETURN count(*) AS c',
  ],
  ['G7 OPTIONAL MATCH count', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) RETURN count(b) AS c'],
  [
    'G8 sum CASE after hop',
    'MATCH (a:P)-[:E]->(b) RETURN sum(CASE WHEN b.k IS NOT NULL THEN b.n ELSE 0 END) AS s',
  ],
  ['G9 sum coalesce after hop', 'MATCH (a:P)-[:E]->(b) RETURN sum(coalesce(b.k, 0)) AS s'],
  ['G10 count over labels(b) group', 'MATCH (a:P)-[:E]->(b) RETURN labels(b) AS l, count(*) AS c'],
  ['G11 count b.k IS NOT NULL', 'MATCH (a:P)-[:E]->(b) WHERE b.k IS NOT NULL RETURN count(*) AS c'],
  ['G12 count(b.k)', 'MATCH (a:P)-[:E]->(b) RETURN count(b.k) AS c'],
  ['G13 WITH count then filter', 'MATCH (a:P)-[:E]->(b) WITH count(*) AS c WHERE c > 0 RETURN c'],
  ['G14 avg after WITH rename', 'MATCH (a:P)-[:E]->(b) WITH b.n AS n RETURN avg(n) AS m'],
  ['G15 count(*) of path', 'MATCH p = (a:Q)-[:E]->(b) RETURN count(p) AS c'],
  ['G16 path length sum', 'MATCH p = (a:Q)-[:E]->(b) RETURN sum(path_length(p)) AS s'],
  ['G17 min string after hop', 'MATCH (a:Q)-[:E]->(b) RETURN min(b.s) AS m'],
  [
    'G18 count NOT EXISTS hop',
    'MATCH (a:Q) WHERE NOT EXISTS { (a)-[:F]->(:Q) } RETURN count(*) AS c',
  ],
  ['G19 count DISTINCT b.k after hop', 'MATCH (a:P)-[:E]->(b) RETURN count(DISTINCT b.k) AS c'],
  ['G20 WITH a, b LIMIT count', 'MATCH (a:Q)-[:E]->(b) WITH a, b LIMIT 1000 RETURN count(*) AS c'],
  ['ctl hop count', 'MATCH (a:P)-[:E]->(b) RETURN count(*) AS c'],
  ['ctl hop sum', 'MATCH (a:P)-[:E]->(b) RETURN sum(b.n) AS s'],
];
const only = process.env.ONLY;
// Item 3494: OBJS=1 adds the objects one WARM run creates (a forced GC before, none after; item 3040's method, item 3489's
// census) and the largest object type. A heap-SIZE delta reads 0: a minor GC runs inside the query.
const objectsOf = (f: () => void): string => {
  Bun.gc(true);
  const before = heapStats().objectTypeCounts;

  f();

  const after = heapStats().objectTypeCounts;
  let total = 0;
  let top = '';
  let topN = 0;

  for (const [k, v] of Object.entries(after)) {
    const d = v - (before[k] ?? 0);

    if (d > 0) {
      total += d;
    }

    if (d > topN) {
      topN = d;
      top = k;
    }
  }

  return `${String(total).padStart(9)} ${`${top}:${topN}`.padEnd(32)}`;
};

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
      process.env.OBJS === '1'
        ? objectsOf(() => {
            void [...query(g, text)];
          })
        : '',
      name,
    );
  } catch (error) {
    console.log('    ERROR', String(error).slice(0, 80).padStart(7), name);
  }
}
