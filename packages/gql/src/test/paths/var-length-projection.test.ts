/**
 * Item 2803: a row-returning one-segment quantified hop, enumerated over the cached CSR.
 *
 * THE ORACLE IS BRUTE FORCE FROM THE EDGE LIST, not the engine with a spelling the rung refuses —
 * item 2801 found such an "oracle" taking the very route under test. Every path is enumerated here
 * directly (one row per PATH, TRAIL forbidding a repeated edge, WALK not), and the answers compared as
 * multisets, which is what an unordered result contracts.
 *
 * The rung declines while the CSR is cold and unasked-for, so each query is asked THREE times: the
 * first is answered by the general matcher, the later ones by the rung. Both must match the oracle.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

let seed = 0x2803;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

type E = { readonly from: number; readonly to: number; readonly type: string };

/** Every path's endpoint, by brute force: depth-first from each admitted start. */
const oracle = (
  edges: readonly E[],
  starts: readonly number[],
  spec: {
    forward: boolean;
    min: number;
    max: number;
    trail: boolean;
    farOk: (v: number) => boolean;
  },
): number[] => {
  const ends: number[] = [];
  const used: number[] = [];
  const go = (v: number, depth: number): void => {
    for (let i = 0; i < edges.length; i += 1) {
      const e = edges[i];

      if (e.type !== 'T' || (spec.forward ? e.from : e.to) !== v) {
        continue;
      }

      if (spec.trail && used.includes(i)) {
        continue;
      }

      const n = spec.forward ? e.to : e.from;
      const d = depth + 1;

      used.push(i);

      if (d >= spec.min && spec.farOk(n)) {
        ends.push(n);
      }

      if (d < spec.max) {
        go(n, d);
      }

      used.pop();
    }
  };

  for (const s of starts) {
    go(s, 0);
  }

  return ends;
};

const multiset = (xs: readonly unknown[]): string[] => xs.map((x) => JSON.stringify(x)).sort();

describe('the quantified-hop projection agrees with brute force (item 2803)', () => {
  test('60 random multigraphs: TRAIL and WALK, both directions, labels and an inline start filter', () => {
    let compared = 0;
    let nonEmpty = 0;

    for (let round = 0; round < 60; round += 1) {
      const g = new Graph();
      const nv = 2 + rnd(7);
      const labels: string[][] = [];
      const ks: (number | undefined)[] = [];
      const vs = Array.from({ length: nv }, (_, i) => {
        const ls = ['N'];

        if (rnd(3) > 0) {
          ls.push('S');
        }

        if (rnd(2) === 0) {
          ls.push('F');
        }

        const k = rnd(6) === 0 ? undefined : i;

        labels.push(ls);
        ks.push(k);

        return g.addVertex({ id: `v${i}`, labels: ls, properties: k === undefined ? {} : { k } });
      });
      const edges: E[] = [];
      const ne = rnd(2 * nv + 1);

      for (let j = 0; j < ne; j += 1) {
        const from = rnd(nv);
        const to = rnd(4) === 0 ? from : rnd(nv);
        const type = rnd(4) === 0 ? 'U' : 'T';

        edges.push({ from, to, type });
        g.addEdge({ id: `e${j}`, from: vs[from], to: vs[to], labels: [type], properties: {} });
      }

      const min = 1 + rnd(2);
      const max = min + rnd(3);

      for (const forward of [true, false]) {
        for (const trail of [true, false]) {
          for (const [start, startOk, far, farOk] of [
            ['(a)', () => true, '(y)', () => true],
            ['(a:S)', (v: number) => labels[v].includes('S'), '(y)', () => true],
            ['(a)', () => true, '(y:F)', (v: number) => labels[v].includes('F')],
            [
              '(a:S WHERE a.k < 4)',
              (v: number) => labels[v].includes('S') && ks[v] !== undefined && ks[v] < 4,
              '(y:F)',
              (v: number) => labels[v].includes('F'),
            ],
          ] as [string, (v: number) => boolean, string, (v: number) => boolean][]) {
            const arrow = forward ? `-[:T]->{${min},${max}}` : `<-[:T]-{${min},${max}}`;
            const q = `MATCH ${trail ? '' : 'WALK '}${start}${arrow}${far} RETURN y.k AS k`;
            const starts = [...Array(nv).keys()].filter(startOk);
            const want = oracle(edges, starts, { forward, min, max, trail, farOk }).map((v) => ({
              k: ks[v] ?? null,
            }));

            for (let ask = 0; ask < 3; ask += 1) {
              expect(multiset(query(g, q))).toStrictEqual(multiset(want));
              compared += 1;
            }

            if (want.length > 0) {
              nonEmpty += 1;
            }
          }
        }
      }
    }

    expect(compared).toBe(2880);
    expect(nonEmpty).toBeGreaterThan(400);
  });
});
