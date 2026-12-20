/**
 * Item 2811: `levelWalk` answers ONE unlabelled level from every vertex as the in-degree off the in-adjacency CSR,
 * where it used to scatter over every edge. Every caller (`chainFoldLevels`, `chainDistinctLevels`, the grouped
 * levels, the OPTIONAL chain anchor, item 2799's extremum fold) reads `u[i]` against the returned `order[i]`, so the
 * contract asserted here is exactly that: for every vertex, `u` at its slot is the number of walks of the level
 * ending there — brute force from the edge list, on multigraphs with self-loops and multi-typed edges — and the same
 * holds for the cases the fast path must NOT take (a start label that filters, a label on the level).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { levelWalk } from '../../executor/aggregate/chain-fold-levels.js';

let seed = 0x2811;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

describe('levelWalk, one level (item 2811)', () => {
  test('u[slot] is the brute-force walk count into each vertex, fast path and slow alike', () => {
    let checked = 0;

    for (let round = 0; round < 60; round += 1) {
      const g = new Graph();
      const nv = 1 + rnd(10);
      const starts: boolean[] = [];
      const fars: boolean[] = [];
      const vs = Array.from({ length: nv }, (_, i) => {
        const labels = ['N'];

        starts.push(rnd(3) > 0);
        fars.push(rnd(2) === 0);

        if (starts[i]) {
          labels.push('S');
        }

        if (fars[i]) {
          labels.push('F');
        }

        return g.addVertex({ id: `v${i}`, labels, properties: {} });
      });
      const edges: { from: number; to: number; types: string[] }[] = [];

      for (let j = rnd(3 * nv + 1); j > 0; j -= 1) {
        const from = rnd(nv);
        const to = rnd(4) === 0 ? from : rnd(nv);
        const types = rnd(5) === 0 ? ['T', 'U'] : [['T', 'U'][rnd(2)]];

        edges.push({ from, to, types });
        g.addEdge({ id: `e${j}`, from: vs[from], to: vs[to], labels: types, properties: {} });
      }

      for (const forward of [true, false]) {
        for (const [startLabel, levelLabel] of [
          [undefined, undefined], // the fast path
          ['N', undefined], // vacuous start label: the fast path
          ['S', undefined], // a filtering start label: the slow path
          [undefined, 'F'], // a level label: the slow path
        ] as [string | undefined, string | undefined][]) {
          const { u, order } = levelWalk(
            g,
            [{ type: 'T', forward, label: levelLabel }],
            startLabel,
          );

          for (let slot = 0; slot < order.length; slot += 1) {
            const v = Number(order[slot].id.slice(1));
            const want =
              levelLabel === 'F' && !fars[v]
                ? 0
                : edges.filter(
                    (e) =>
                      e.types.includes('T') &&
                      (forward ? e.to : e.from) === v &&
                      (startLabel !== 'S' || starts[forward ? e.from : e.to]),
                  ).length;

            expect(u[slot]).toBe(want);
            checked += 1;
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(1500);
  });
});
