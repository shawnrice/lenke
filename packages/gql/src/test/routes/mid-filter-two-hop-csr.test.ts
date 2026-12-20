/**
 * Item 2810: a two-hop count with a MIDDLE gate (`WHERE b.k > c`) reads each unlabelled directed side's degree from
 * the CSR once the ask history has warmed it (`csrDegree`). So each query is asked THREE times, against brute force
 * from the edge list: per passing middle, (edges to the start side) x (edges to the far side), a multi-typed edge
 * matching once — which is also what `csrDegree`'s multi-typed guard protects.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

let seed = 0x2810;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

type E = { readonly from: number; readonly to: number; readonly types: string[] };

describe('the middle-gated two-hop count agrees with brute force on repeated asks (item 2810)', () => {
  test('40 random multigraphs, random directions and type spellings per hop', () => {
    const rels: [string, string[]][] = [
      [':T', ['T']],
      [':T|U', ['T', 'U']],
      ['', ['T', 'U', 'W']],
    ];
    let compared = 0;
    let nonZero = 0;

    for (let round = 0; round < 40; round += 1) {
      const g = new Graph();
      const nv = 2 + rnd(10);
      const ks = Array.from({ length: nv }, () => rnd(5));
      const vs = ks.map((k, i) => g.addVertex({ id: `v${i}`, labels: ['P'], properties: { k } }));
      const edges: E[] = [];
      const ne = rnd(3 * nv + 1);

      for (let j = 0; j < ne; j += 1) {
        const from = rnd(nv);
        const to = rnd(5) === 0 ? from : rnd(nv);
        const types = rnd(5) === 0 ? ['T', 'U'] : [['T', 'T', 'U', 'W'][rnd(4)]];

        edges.push({ from, to, types });
        g.addEdge({ id: `e${j}`, from: vs[from], to: vs[to], labels: types, properties: {} });
      }

      for (let shape = 0; shape < 3; shape += 1) {
        const [r1, w1] = rels[rnd(3)];
        const [r2, w2] = rels[rnd(3)];
        // `(a)-[:r1]->(b)` when `f1`, else `(a)<-[:r1]-(b)`; likewise `(b)…(c)` for `f2`.
        const f1 = rnd(2) === 0;
        const f2 = rnd(2) === 0;
        const cut = rnd(4);
        const hop1 = f1 ? `-[${r1}]->` : `<-[${r1}]-`;
        const hop2 = f2 ? `-[${r2}]->` : `<-[${r2}]-`;
        const q = `MATCH (a:P)${hop1}(b)${hop2}(c) WHERE b.k > ${cut} RETURN count(*) AS c`;
        const deg = (v: number, wanted: string[], into: boolean): number =>
          edges.filter(
            (e) => (into ? e.to : e.from) === v && e.types.some((t) => wanted.includes(t)),
          ).length;
        let want = 0;

        for (let b = 0; b < nv; b += 1) {
          if (ks[b] > cut) {
            // b is the TARGET of the first hop when it points a -> b, and the SOURCE of the second when b -> c.
            want += deg(b, w1, f1) * deg(b, w2, !f2);
          }
        }

        for (let ask = 0; ask < 3; ask += 1) {
          expect(query(g, q)).toStrictEqual([{ c: want }]);
          compared += 1;
        }

        if (want > 0) {
          nonZero += 1;
        }
      }
    }

    expect(compared).toBe(360);
    expect(nonZero).toBeGreaterThan(40);
  });
});
