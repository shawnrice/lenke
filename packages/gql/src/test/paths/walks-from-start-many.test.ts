import { describe, expect, test } from 'bun:test';

/**
 * Item 3139: `walksFromStartMany` runs `walksFromStart`'s recurrence for several seed vectors in one pass, and the
 * grouped fold now asks for its walk count, Σ x and non-null count through it. The contract is BIT-identity: per
 * seed, the same additions in the same order. Compared element by element with `Object.is` against one
 * `walksFromStart` per seed, with FLOAT seeds (where a reordered sum would show), an `undefined` seed (1 per far
 * vertex), labels at every position, directions mixed, and one to three levels.
 */
import { Graph } from '@lenke/core';

import type { Level } from '../../executor/chain-shape.js';
import { walksFromStartMany, walksFromStart } from '../../executor/chain-shape.js';

const N = 40;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    // `P` is NOT universal (every fifth vertex is `R` only), so a label test SKIPS vertices on later levels too.
    let labels = i % 3 === 0 ? ['P', 'Q'] : ['P'];

    if (i % 5 === 4) {
      labels = ['R'];
    }

    g.addVertex({ id: `v${i}`, labels, properties: {} });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 1 + (i % 5); j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 3) % N}`)!,
        labels: [j % 3 === 2 ? 'F' : 'E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

const LEVELS: [string, Level[], string | undefined][] = [
  // A vertex seeded at the LAST level (label P) and then SKIPPED by the start label (Q) two iterations later: a
  // vector not cleared between levels would leak its seed here.
  [
    'two levels, seeded then skipped',
    [
      { type: 'E', forward: true, label: undefined },
      { type: 'F', forward: false, label: 'P' },
    ],
    'Q',
  ],
  ['one out level', [{ type: 'E', forward: true, label: undefined }], 'Q'],
  [
    'two levels, labelled',
    [
      { type: 'E', forward: true, label: 'Q' },
      { type: 'F', forward: false, label: 'P' },
    ],
    undefined,
  ],
  [
    'three levels',
    [
      { type: 'E', forward: false, label: undefined },
      { type: 'E', forward: true, label: 'Q' },
      { type: 'F', forward: true, label: undefined },
    ],
    'P',
  ],
];

describe('walksFromStartMany is bit-identical to walksFromStart per seed (item 3139)', () => {
  const g = build();

  for (const [name, levels, startLabel] of LEVELS) {
    test(name, () => {
      const { order } = walksFromStart(g, levels, startLabel);
      const n = order.length;
      // ±1e16 (ulp 2) plus a fraction: a REORDERED sum of three or more such terms changes bits, two terms cannot.
      const floats = Float64Array.from({ length: n }, (_, v) =>
        v % 7 === 0 ? 0 : 1e16 * ((v % 3) - 1) + 0.37 * v + 0.001,
      );
      const ints = Float64Array.from({ length: n }, (_, v) => v % 4);
      const seeds = [undefined, floats, ints, floats];
      const many = walksFromStartMany(g, levels, startLabel, seeds);

      expect(many.length).toBe(seeds.length);

      for (const [j, seed] of seeds.entries()) {
        const one = walksFromStart(g, levels, startLabel, seed).f;

        expect(many[j].length).toBe(one.length);

        for (let v = 0; v < n; v += 1) {
          expect(Object.is(many[j][v], one[v]), `${name} seed ${j} vertex ${v}`).toBe(true);
        }
      }
    });
  }
});
