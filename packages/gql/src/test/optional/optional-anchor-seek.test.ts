/**
 * Item 2827: the grouped OPTIONAL hop count seeks its anchor through an index instead of scanning every vertex and
 * gating each. The oracle is the SAME query on the SAME graph built without the index (nothing to seek, so the
 * rung scans as before); answers are compared as multisets. Covered: inline and clause anchor filters, a filtering
 * anchor LABEL (seeds come from the index, not the label bucket, so the label must still be checked), start- and
 * far-keyed groups, `count(*)` and `count(b)`, both directions, and unmatched anchors.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

let seed = 0x2827;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

type Spec = { labels: string[][]; ks: number[]; edges: { from: number; to: number }[] };

const build = (spec: Spec, indexed: boolean): Graph => {
  const g = new Graph();

  if (indexed) {
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['uid'] });
  }

  const vs = spec.labels.map((labels, i) =>
    g.addVertex({ id: `v${i}`, labels, properties: { uid: i % 3, k: spec.ks[i] } }),
  );

  spec.edges.forEach((e, j) => {
    g.addEdge({ id: `e${j}`, from: vs[e.from], to: vs[e.to], labels: ['T'], properties: {} });
  });

  return g;
};

const multiset = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

const SHAPES: ((anchor: string, where: string, arrow: string) => string)[] = [
  (a, w, r) => `MATCH ${a} ${w} OPTIONAL MATCH (x)${r}(b) RETURN x.k AS g, count(*) AS c`,
  (a, w, r) => `MATCH ${a} ${w} OPTIONAL MATCH (x)${r}(b) RETURN b.k AS g, count(*) AS c`,
  (a, w, r) => `MATCH ${a} ${w} OPTIONAL MATCH (x)${r}(b) RETURN x.k AS g, count(b) AS c`,
  // Item 2828: the ROW-returning twin, answered by `detectOptionalHopProjection`.
  (a, w, r) => `MATCH ${a} ${w} OPTIONAL MATCH (x)${r}(b) RETURN x.k AS a, b.k AS b`,
];

describe('the grouped OPTIONAL count seeks its anchor (item 2827)', () => {
  test('indexed against unindexed, inline and clause filters, labels, both directions', () => {
    let compared = 0;
    let nonEmpty = 0;

    for (let round = 0; round < 40; round += 1) {
      const nv = 2 + rnd(10);
      const spec: Spec = {
        labels: Array.from({ length: nv }, () => (rnd(3) === 0 ? ['P', 'S'] : ['P'])),
        ks: Array.from({ length: nv }, () => rnd(4)),
        edges: Array.from({ length: rnd(3 * nv + 1) }, () => {
          const from = rnd(nv);

          return { from, to: rnd(5) === 0 ? from : rnd(nv) };
        }),
      };
      const withIndex = build(spec, true);
      const without = build(spec, false);
      const uid = rnd(3);

      for (const [anchor, where] of [
        [`(x:P WHERE x.uid = ${uid})`, ''],
        ['(x:P)', `WHERE x.uid = ${uid}`],
        [`(x:S WHERE x.uid = ${uid})`, ''],
        ['(x:S)', `WHERE x.uid = ${uid}`],
      ]) {
        for (const arrow of ['-[:T]->', '<-[:T]-']) {
          for (const shape of SHAPES) {
            const q = shape(anchor, where, arrow);
            const want = multiset(query(without, q));

            for (let ask = 0; ask < 2; ask += 1) {
              expect(multiset(query(withIndex, q))).toStrictEqual(want);
              compared += 1;
            }

            if (want.length > 0) {
              nonEmpty += 1;
            }
          }
        }
      }
    }

    expect(compared).toBe(2560);
    expect(nonEmpty).toBeGreaterThan(400);
  });
});
