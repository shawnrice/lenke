import { describe, expect, test } from 'bun:test';

/**
 * Item 3327: the OPTIONAL grouped count with a FAR LABEL reads the CSR through a per-call far-label mask
 * (`csrLabelledDegree`). The CSR is built on the SECOND ask (`csrIfWarm`), so every query runs TWICE and both runs
 * are compared — the first answers from the edge walk, the second from the mask. ORACLE: the same query through
 * `WITH a, b, abs(1) AS one` (four clauses, so the rung declines), compared as a multiset of group rows. 30 random graphs
 * with self-loops, parallel edges, starts without a match, and a second label on some vertices.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const randomGraph = (seed: number, multiType: boolean): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 40; i += 1) {
    const labels = ['P'];

    if (rnd(3) === 0) {
      labels.push('Q');
    }

    if (rnd(4) === 0) {
      labels.push('R');
    }

    g.addVertex({ id: `v${i}`, labels, properties: rnd(5) === 0 ? {} : { k: rnd(6) } });
  }

  for (let e = 0; e < 100; e += 1) {
    const from = rnd(40);
    const kind = rnd(4);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${rnd(8) === 0 ? from : rnd(40)}`)!,
      labels: multiType && kind === 0 ? ['E', 'F'] : [kind === 1 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).toSorted();

const SHAPES: [string, string][] = [
  ['MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:Q)', 'a.k AS k, count(b) AS c'],
  ['MATCH (a:Q) OPTIONAL MATCH (a)<-[:E]-(b:R)', 'a.k AS k, count(b) AS c'],
  ['MATCH (a:P) OPTIONAL MATCH (a)-[:F]->(b:Q|R)', 'count(b) AS c, a.k AS k'],
  ['MATCH (a:R) OPTIONAL MATCH (a)-[:E]->(b:Q)', 'a.k AS k, count(*) AS c'],
  // UNTYPED and TWO-TYPE hops: an edge carrying both `E` and `F` must count ONCE (`csrDegree`'s multi-type decline).
  ['MATCH (a:P) OPTIONAL MATCH (a)-[]->(b:Q)', 'a.k AS k, count(b) AS c'],
  ['MATCH (a:P) OPTIONAL MATCH (a)-[:E|F]->(b:Q)', 'a.k AS k, count(b) AS c'],
];

describe('the OPTIONAL grouped count with a far label reads the CSR (item 3327)', () => {
  for (const multiType of [false, true]) {
    for (const [head, ret] of SHAPES) {
      test(`${multiType ? 'multi-type edges: ' : ''}${head} RETURN ${ret}`, () => {
        for (let seed = 1; seed <= 30; seed += 1) {
          const g = randomGraph(seed, multiType);
          const want = canon(query(g, `${head} WITH a, b, abs(1) AS one RETURN ${ret}`));
          const text = `${head} RETURN ${ret}`;

          expect(canon(query(g, text)), `seed ${seed} first`).toEqual(want);
          expect(canon(query(g, text)), `seed ${seed} warm`).toEqual(want);
          expect(canon(query(g, text)), `seed ${seed} warm again`).toEqual(want);
        }
      });
    }
  }
});
