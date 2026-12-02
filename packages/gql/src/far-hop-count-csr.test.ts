/**
 * Item 2805: the far-filtered one-hop count (`farOnlyHopCount`) reads each passing vertex's degree from the
 * cached CSR once the shape's ask history says a build amortizes. That route is taken only on a REPEATED
 * ask, so every query is asked three times, against a BRUTE-FORCE oracle counted from the edge list (item
 * 2801: an engine spelling assumed to decline can take the route under test).
 *
 * Covered: one edge type, NO type (every type — a different CSR shape), a type UNION, both directions,
 * self-loops, parallel edges, a vertex with no edges at all, and missing values.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from './index.js';

let seed = 0x2805;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

describe('the far-filtered hop count agrees with brute force on repeated asks (item 2805)', () => {
  test('50 random multigraphs, four type spellings, both directions', () => {
    let compared = 0;
    let nonZero = 0;

    for (let round = 0; round < 50; round += 1) {
      const g = new Graph();
      const nv = 2 + rnd(12);
      const ks: (number | undefined)[] = [];
      const vs = Array.from({ length: nv }, (_, i) => {
        const k = rnd(5) === 0 ? undefined : rnd(10);

        ks.push(k);

        return g.addVertex({
          id: `v${i}`,
          labels: ['P'],
          properties: k === undefined ? {} : { k },
        });
      });
      const edges: { from: number; to: number; type: string }[] = [];
      const ne = rnd(3 * nv + 1);

      for (let j = 0; j < ne; j += 1) {
        const from = rnd(nv);
        const to = rnd(5) === 0 ? from : rnd(nv);
        const type = ['T', 'T', 'U', 'W'][rnd(4)];

        edges.push({ from, to, type });
        g.addEdge({ id: `e${j}`, from: vs[from], to: vs[to], labels: [type], properties: {} });
      }

      const cut = rnd(10);

      for (const forward of [true, false]) {
        for (const [rel, wanted] of [
          [':T', ['T']],
          ['', ['T', 'U', 'W']],
          [':T|U', ['T', 'U']],
          [':W', ['W']],
        ] as [string, string[]][]) {
          const arrow = forward ? `-[${rel}]->` : `<-[${rel}]-`;
          const q = `MATCH (a:P)${arrow}(x) WHERE x.k > ${cut} RETURN count(*) AS c`;
          const want = edges.filter((e) => {
            if (!wanted.includes(e.type)) {
              return false;
            }

            const k = ks[forward ? e.to : e.from];

            return k !== undefined && k > cut;
          }).length;

          for (let ask = 0; ask < 3; ask += 1) {
            expect(query(g, q)).toStrictEqual([{ c: want }]);
            compared += 1;
          }

          if (want > 0) {
            nonZero += 1;
          }
        }
      }
    }

    expect(compared).toBe(1200);
    expect(nonZero).toBeGreaterThan(150);
  });
});
