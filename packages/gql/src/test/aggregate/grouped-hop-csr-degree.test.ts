import { describe, expect, test } from 'bun:test';

/**
 * Item 3328: the REQUIRED start-keyed grouped hop count (`detectGroupedHopCount`) reads each start's degree from the
 * warm CSR — plain, or through item 3327's far-label mask. The CSR is built on the SECOND ask, so each query runs THREE
 * times (cold walk, warm CSR, warm again), every run compared as a multiset against the same query through
 * `WITH a, b, abs(1) AS one` (the rung declines three clauses). 30 random graphs with self-loops, parallel edges, starts
 * with no edge, a second label, and (in the second pass) edges carrying two types.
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

    g.addVertex({ id: `v${i}`, labels, properties: rnd(5) === 0 ? { n: i } : { k: rnd(6), n: i } });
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

const SHAPES: [string, string, string][] = [
  ['MATCH (a:P)-[:E]->(b:Q)', '', 'a.k AS k, count(b) AS c'],
  ['MATCH (a:Q)-[:E]->(b)', '', 'a.k AS k, count(*) AS c'],
  ['MATCH (a:P)<-[:E]-(b:R)', '', 'count(b) AS c, a.k AS k'],
  ['MATCH (a:P)-[:F]->(b:Q|R)', '', 'a.k AS k, count(b) AS c'],
  // A gate on the START (inline props, then a start-only WHERE): `addCounted` applies it after the degree.
  ['MATCH (a:P {k: 2})-[:E]->(b:Q)', '', 'a.k AS k, count(b) AS c'],
  ['MATCH (a:P)-[:E]->(b)', 'WHERE a.n > 15', 'a.k AS k, count(b) AS c'],
  // UNTYPED and TWO-TYPE hops: a two-type edge counts once (`csrDegree`'s multi-type decline).
  ['MATCH (a:P)-[]->(b:Q)', '', 'a.k AS k, count(b) AS c'],
  ['MATCH (a:P)-[:E|F]->(b)', '', 'a.k AS k, count(b) AS c'],
];

describe('the required start-keyed grouped hop count reads the CSR degree (item 3328)', () => {
  for (const multiType of [false, true]) {
    for (const [head, where, ret] of SHAPES) {
      test(`${multiType ? 'multi-type edges: ' : ''}${head} ${where} RETURN ${ret}`, () => {
        for (let seed = 1; seed <= 30; seed += 1) {
          const g = randomGraph(seed, multiType);
          const want = canon(query(g, `${head} ${where} WITH a, b, abs(1) AS one RETURN ${ret}`));
          const text = `${head} ${where} RETURN ${ret}`;

          expect(canon(query(g, text)), `seed ${seed} first`).toEqual(want);
          expect(canon(query(g, text)), `seed ${seed} warm`).toEqual(want);
          expect(canon(query(g, text)), `seed ${seed} warm again`).toEqual(want);
        }
      });
    }
  }
});
