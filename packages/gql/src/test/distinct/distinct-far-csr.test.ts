/**
 * Item 2801: the far-driven DISTINCT walk (`walkFarSide`) tests "does this vertex have a qualifying
 * in-edge" from the cached CSR's degree once the shape's ask history says a build amortizes. A route
 * that is only taken on a REPEATED ask is invisible to a test that asks once, so every query here is
 * asked three times and each answer compared against a BRUTE-FORCE oracle computed from the edge list.
 *
 * NOT against the engine with the edge bound (`[e:T]`): that spelling takes THIS SAME route — the
 * first draft used it, and a mutant reading the wrong orientation survived because both sides were
 * wrong together (320 route hits counted, four per shape, the "oracle" among them).
 *
 * Each random graph has vertices with no in-edge at all, a second edge type the hop must ignore,
 * self-loops and parallel edges, and missing values. Values are unique per vertex (see below).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

let seed = 0x2801;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

const sorted = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

describe('far-driven DISTINCT agrees with a brute-force oracle on repeated asks (item 2801)', () => {
  test('40 random graphs, both directions, DISTINCT projection and count(DISTINCT)', () => {
    let nonEmpty = 0;
    let compared = 0;

    for (let round = 0; round < 40; round += 1) {
      const g = new Graph();
      const nv = 2 + rnd(14);
      const vs = Array.from({ length: nv }, (_, i) => {
        const r = rnd(6);
        const properties: Record<string, unknown> = {};

        // A UNIQUE value per vertex, so the DISTINCT set IS the reached set. With a handful of shared
        // values the in-reached and out-reached sets give the same values, and a mutant reading the
        // wrong orientation SURVIVED this test until the values were made unique.
        if (r > 0) {
          properties.k = i;
        }

        return g.addVertex({ id: `v${i}`, labels: ['P'], properties });
      });
      const ne = rnd(2 * nv);
      const edges: [number, number, string][] = [];

      for (let k = 0; k < ne; k += 1) {
        const from = rnd(nv);
        const to = rnd(5) === 0 ? from : rnd(nv);
        const type = rnd(3) === 0 ? 'U' : 'T';

        edges.push([from, to, type]);
        g.addEdge({ id: `e${k}`, from: vs[from], to: vs[to], labels: [type], properties: {} });
      }

      for (const forward of [true, false]) {
        // The far vertex f is the edge's TARGET for `->` and its SOURCE for `<-`.
        const reached = new Set(
          edges.filter((e) => e[2] === 'T').map((e) => (forward ? e[1] : e[0])),
        );
        const values = [...reached]
          .map((v) => vs[v].properties.k)
          .filter((k): k is number => typeof k === 'number')
          .sort((x, y) => x - y);
        const arrow = forward ? '-[:T]->' : '<-[:T]-';
        // The SAME question keyed on the pattern's START (item 2802's `walkStartSide` branch): f is the
        // edge's target for `(f)<-[:T]-(a)` and its source for `(f)-[:T]->(a)`.
        const mirrored = forward ? '<-[:T]-' : '-[:T]->';
        const rows = [...(reached.size > values.length ? [null] : []), ...values].map((x) => ({
          x,
        }));
        const cases: [string, unknown[]][] = [
          [`MATCH (a:P)${arrow}(f) RETURN DISTINCT f.k AS x ORDER BY x`, rows],
          [`MATCH (a:P)${arrow}(f) RETURN count(DISTINCT f.k) AS n`, [{ n: values.length }]],
          [`MATCH (f)${mirrored}(a:P) RETURN DISTINCT f.k AS x ORDER BY x`, rows],
          [`MATCH (f)${mirrored}(a:P) RETURN count(DISTINCT f.k) AS n`, [{ n: values.length }]],
        ];

        for (const [q, want] of cases) {
          for (let ask = 0; ask < 3; ask += 1) {
            const got = query(g, q);

            // NULL sorts per the engine's rule; compare as multisets of JSON, which is what a
            // DISTINCT projection contracts anyway.
            expect(sorted(got)).toStrictEqual(sorted(want as Record<string, unknown>[]));
            compared += 1;
          }
        }

        if (values.length > 0) {
          nonEmpty += 1;
        }
      }
    }

    expect(compared).toBe(960);
    expect(nonEmpty).toBeGreaterThan(50);
  });
});
