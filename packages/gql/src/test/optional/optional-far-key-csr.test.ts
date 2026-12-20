/**
 * Item 2807: `MATCH (a) OPTIONAL MATCH (a)-[…]->(b) RETURN b.k, count(…)` with every vertex an anchor is
 * answered from the CSR — each far vertex's in-degree in its key's group, plus one NULL row per anchor with no
 * qualifying edge. The route needs a warm CSR, so every query is asked THREE times, against a BRUTE-FORCE oracle
 * built from the edge list (item 2801: an engine spelling assumed to decline can take the route under test).
 *
 * Item 2813 adds the START-keyed spellings (`RETURN a.k, count(…)`), whose anchor degree now comes from the CSR too.
 *
 * Covered: one type, a union, no type; both directions; MULTI-TYPED edges (matched once); self-loops and
 * parallel edges; anchors with no edge; and far vertices with NO key, whose NULL group must MERGE with the
 * unmatched anchors' rows (item 2124's rule). `count(*)` and `count(b)` both.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

let seed = 0x2807;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

const asMultiset = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

describe('the OPTIONAL far-keyed grouped count agrees with brute force on repeated asks (item 2807)', () => {
  test('50 random multigraphs, three type spellings, both directions, count(*) and count(b)', () => {
    let compared = 0;
    let withNull = 0;

    for (let round = 0; round < 50; round += 1) {
      const g = new Graph();
      const nv = 2 + rnd(12);
      const ks: (number | undefined)[] = [];
      const fs: boolean[] = [];
      const vs = Array.from({ length: nv }, (_, i) => {
        const k = rnd(4) === 0 ? undefined : rnd(4);

        ks.push(k);
        fs.push(rnd(2) === 0);

        return g.addVertex({
          id: `v${i}`,
          labels: fs[i] ? ['P', 'F'] : ['P'],
          properties: k === undefined ? {} : { k },
        });
      });
      const edges: { from: number; to: number; types: string[] }[] = [];
      const ne = rnd(2 * nv + 1);

      for (let j = 0; j < ne; j += 1) {
        const from = rnd(nv);
        const to = rnd(5) === 0 ? from : rnd(nv);
        const types = rnd(5) === 0 ? ['T', 'U'] : [['T', 'T', 'U', 'W'][rnd(4)]];

        edges.push({ from, to, types });
        g.addEdge({ id: `e${j}`, from: vs[from], to: vs[to], labels: types, properties: {} });
      }

      for (const forward of [true, false]) {
        for (const [rel, wanted] of [
          [':T', ['T']],
          [':T|U', ['T', 'U']],
          ['', ['T', 'U', 'W']],
        ] as [string, string[]][]) {
          // Brute force: every anchor's rows — one per qualifying edge, or ONE null-filled row.
          const star = new Map<string, { g: unknown; c: number }>();
          const nonNull = new Map<string, { g: unknown; c: number }>();
          const bump = (key: unknown, isNullRow: boolean): void => {
            const id = JSON.stringify(key);
            const s = star.get(id) ?? { g: key, c: 0 };
            const b = nonNull.get(id) ?? { g: key, c: 0 };

            s.c += 1;
            b.c += isNullRow ? 0 : 1;
            star.set(id, s);
            nonNull.set(id, b);
          };

          // Item 2813: the START-keyed twin — an anchor's rows all land in ITS OWN group: max(1, matched) under
          // `count(*)`, `matched` under `count(b)` (which still OPENS the group at 0).
          const startStar = new Map<string, { g: unknown; c: number }>();
          const startB = new Map<string, { g: unknown; c: number }>();
          const startFar = new Map<string, { g: unknown; c: number }>();

          for (let a = 0; a < nv; a += 1) {
            const mine = edges.filter(
              (e) => (forward ? e.from : e.to) === a && e.types.some((t) => wanted.includes(t)),
            );
            const key = ks[a] ?? null;
            const id = JSON.stringify(key);
            const st = startStar.get(id) ?? { g: key, c: 0 };
            const sb = startB.get(id) ?? { g: key, c: 0 };

            st.c += Math.max(1, mine.length);
            sb.c += mine.length;
            startStar.set(id, st);
            startB.set(id, sb);

            // A far LABEL keeps the anchor's group but counts only edges landing on an `F` (item 2813's guard).
            const onF = mine.filter((e) => fs[forward ? e.to : e.from]).length;
            const fl = startFar.get(id) ?? { g: key, c: 0 };

            fl.c += Math.max(1, onF);
            startFar.set(id, fl);

            if (mine.length === 0) {
              bump(null, true);
            }

            for (const e of mine) {
              bump(ks[forward ? e.to : e.from] ?? null, false);
            }
          }

          const arrow = forward ? `-[${rel}]->` : `<-[${rel}]-`;
          const cases: [string, Map<string, { g: unknown; c: number }>][] = [
            [`MATCH (a:P) OPTIONAL MATCH (a)${arrow}(b) RETURN b.k AS g, count(*) AS c`, star],
            [`MATCH (a:P) OPTIONAL MATCH (a)${arrow}(b) RETURN b.k AS g, count(b) AS c`, nonNull],
            [`MATCH (a:P) OPTIONAL MATCH (a)${arrow}(b) RETURN a.k AS g, count(*) AS c`, startStar],
            [`MATCH (a:P) OPTIONAL MATCH (a)${arrow}(b) RETURN a.k AS g, count(b) AS c`, startB],
            [
              `MATCH (a:P) OPTIONAL MATCH (a)${arrow}(b:F) RETURN a.k AS g, count(*) AS c`,
              startFar,
            ],
          ];

          for (const [q, want] of cases) {
            const expected = asMultiset([...want.values()]);

            for (let ask = 0; ask < 3; ask += 1) {
              expect(asMultiset(query(g, q))).toStrictEqual(expected);
              compared += 1;
            }
          }

          if (star.has('null')) {
            withNull += 1;
          }
        }
      }
    }

    expect(compared).toBe(4500);
    expect(withNull).toBeGreaterThan(100);
  });
});
