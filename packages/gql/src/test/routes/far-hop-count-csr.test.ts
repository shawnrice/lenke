/**
 * Item 2805: the far-filtered one-hop count (`farOnlyHopCount`) reads each passing vertex's degree from the
 * cached CSR once the shape's ask history says a build amortizes. That route is taken only on a REPEATED
 * ask, so every query is asked three times, against a BRUTE-FORCE oracle counted from the edge list (item
 * 2801: an engine spelling assumed to decline can take the route under test).
 *
 * Item 2806 adds the START-filtered twin (`startOnlyHopCount`), which reads the same degrees from the other
 * end of each edge.
 *
 * Covered: one edge type, NO type (every type — a different CSR shape), a type UNION, both directions,
 * self-loops, parallel edges, a vertex with no edges at all, and missing values.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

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
      const edges: { from: number; to: number; types: string[] }[] = [];
      const ne = rnd(3 * nv + 1);

      for (let j = 0; j < ne; j += 1) {
        const from = rnd(nv);
        const to = rnd(5) === 0 ? from : rnd(nv);
        // A MULTI-TYPED edge one time in five (item 2806): the bucket-sum degree counts it once per requested
        // type it carries and the CSR once, so `csrDegree` must decline on such a graph — it matches ONCE.
        const types = rnd(5) === 0 ? ['T', 'U'] : [['T', 'T', 'U', 'W'][rnd(4)]];

        edges.push({ from, to, types });
        g.addEdge({ id: `e${j}`, from: vs[from], to: vs[to], labels: types, properties: {} });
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
            if (!e.types.some((t) => wanted.includes(t))) {
              return false;
            }

            const k = ks[forward ? e.to : e.from];

            return k !== undefined && k > cut;
          }).length;

          for (let ask = 0; ask < 3; ask += 1) {
            expect(query(g, q)).toStrictEqual([{ c: want }]);
            compared += 1;
          }

          // The START-filtered twin (item 2806, `startOnlyHopCount`): the filter reads the edge's other end.
          const qs = `MATCH (a:P)${arrow}(x) WHERE a.k > ${cut} RETURN count(*) AS c`;
          const wantStart = edges.filter((e) => {
            if (!e.types.some((t) => wanted.includes(t))) {
              return false;
            }

            const k = ks[forward ? e.from : e.to];

            return k !== undefined && k > cut;
          }).length;

          for (let ask = 0; ask < 3; ask += 1) {
            expect(query(g, qs)).toStrictEqual([{ c: wantStart }]);
            compared += 1;
          }

          if (want > 0) {
            nonZero += 1;
          }
        }
      }
    }

    expect(compared).toBe(2400);
    expect(nonZero).toBeGreaterThan(150);
  });
});
