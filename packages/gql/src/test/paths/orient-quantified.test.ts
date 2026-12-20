/**
 * Item 2821: `orient` may now walk a single QUANTIFIED segment from its other end when the far node seeks narrower.
 * Reversal must be answer-preserving, so the oracle is the SAME query on the SAME graph built WITHOUT the index —
 * there `orient` cannot reverse (nothing seeks), so it walks forward as before. The two are compared as multisets
 * (row order is unspecified) across every path mode, the selectors, ranges starting at 0 and at 1, both
 * directions, labels on either end, self-loops, parallel edges and a second edge type. Bare `ANY` is included
 * because it must NOT reverse (it dedups per one endpoint) — a mutant admitting it is what that case catches.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

let seed = 0x2821;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

type Spec = {
  nv: number;
  labels: string[][];
  edges: { from: number; to: number; type: string }[];
};

const build = (spec: Spec, indexed: boolean): Graph => {
  const g = new Graph();

  if (indexed) {
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['uid'] });
  }

  const vs = spec.labels.map((labels, i) =>
    g.addVertex({ id: `v${i}`, labels, properties: { uid: i % 4, k: i } }),
  );

  spec.edges.forEach((e, j) => {
    g.addEdge({ id: `e${j}`, from: vs[e.from], to: vs[e.to], labels: [e.type], properties: {} });
  });

  return g;
};

const multiset = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

/** Every (selector/mode, range, direction, start label) combination, flattened for the nesting cap. */
const COMBOS: [string, string, (r: string) => string, string][] = [];

for (const prefix of [
  '',
  'WALK ',
  'ACYCLIC ',
  'SIMPLE ',
  'ANY SHORTEST ',
  'ALL SHORTEST ',
  'ANY ',
]) {
  for (const range of ['{1,2}', '{0,2}', '{1,3}']) {
    // A shortest selector rejects a zero lower bound in this parser; skip that combination.
    if (prefix.includes('SHORTEST') && range === '{0,2}') {
      continue;
    }

    for (const arrowOf of [
      (r: string): string => `-[:T]->${r}`,
      (r: string): string => `<-[:T]-${r}`,
    ]) {
      for (const start of ['(a:P)', '(a:Q)']) {
        COMBOS.push([prefix, range, arrowOf, start]);
      }
    }
  }
}

describe('orient reverses a single quantified segment without changing the answer (item 2821)', () => {
  test('indexed (reversed) against unindexed (forward), every mode and selector', () => {
    let compared = 0;
    let nonEmpty = 0;

    for (let round = 0; round < 25; round += 1) {
      const nv = 2 + rnd(7);
      const labels = Array.from({ length: nv }, () => (rnd(3) === 0 ? ['P', 'Q'] : ['P']));
      const edges = Array.from({ length: rnd(3 * nv + 1) }, () => {
        const from = rnd(nv);

        return { from, to: rnd(5) === 0 ? from : rnd(nv), type: rnd(4) === 0 ? 'U' : 'T' };
      });
      const spec = { nv, labels, edges };
      const withIndex = build(spec, true);
      const without = build(spec, false);

      for (const [prefix, range, arrowOf, start] of COMBOS) {
        const uid = rnd(4);
        const q = `MATCH ${prefix}${start}${arrowOf(range)}(b:P) WHERE b.uid = ${uid} RETURN a.k AS a, b.k AS b`;
        let want: string[];

        try {
          want = multiset(query(without, q));
        } catch {
          continue; // a combination this parser rejects outright
        }

        expect(multiset(query(withIndex, q))).toStrictEqual(want);
        compared += 1;

        // Item 2823: the same far anchor under `count(*)` — the level recurrence seeds the far end and walks inward.
        if (prefix === '' || prefix === 'WALK ' || prefix === 'ACYCLIC ') {
          const cq = `MATCH ${prefix}${start}${arrowOf(range)}(b:P) WHERE b.uid = ${uid} RETURN count(*) AS c`;
          const cw = query(without, cq);

          // THREE asks: since item 2824 the reversal waits for the ask history, so a single ask never reverses.
          for (let ask = 0; ask < 3; ask += 1) {
            expect(query(withIndex, cq)).toStrictEqual(cw);
            compared += 1;
          }
        }

        // Spellings reversal MUST NOT take: a relationship variable and a quantified UNIT both bind ORDERED lists,
        // so the FIRST element names the hop nearest the start — reversing would hand back the last one instead.
        if (prefix === '' && start === '(a:P)') {
          const dir = arrowOf(range).startsWith('<') ? ['<-', '-'] : ['-', '->'];
          const withVar = `MATCH (a:P)${dir[0]}[e:T]${dir[1]}${range}(b:P) WHERE b.uid = ${uid} RETURN a.k AS a, element_id(e[0]) AS first`;
          const withUnit = `MATCH (a:P)((x)${dir[0]}[:T]${dir[1]}(y))${range}(b:P) WHERE b.uid = ${uid} RETURN a.k AS a, x[0].k AS first`;

          for (const ordered of [withVar, withUnit]) {
            let w: string[];

            try {
              w = multiset(query(without, ordered));
            } catch {
              continue;
            }

            expect(multiset(query(withIndex, ordered))).toStrictEqual(w);
            compared += 1;
          }
        }

        if (want.length > 0) {
          nonEmpty += 1;
        }
      }
    }

    expect(compared).toBeGreaterThan(1500);
    expect(nonEmpty).toBeGreaterThan(400);
  });
});
