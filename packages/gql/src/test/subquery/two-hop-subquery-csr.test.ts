/**
 * Item 2808: a correlated two-hop `COUNT { MATCH (n)-[…]->(m)-[…]->(f) }` with no middle or far label reads the
 * CSR once the slow path's accumulated walk has paid for the build (`csrAfterWork`), and keeps the resolved tables
 * per plan for one topology version. So each query is asked THREE times (the first ask's walk builds the tables
 * on these small graphs), then the graph is WRITTEN and asked again — the memo must not outlive the topology.
 *
 * Item 2809 adds the ONE-hop twin, asked alongside each two-hop query.
 *
 * The oracle is brute force from the edge list: per outer vertex, every (first edge, second edge) pair in the
 * written directions and types, a multi-typed edge matching once.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

let seed = 0x2808;
const rnd = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;

  return Math.floor((seed / 2147483648) * n);
};

type E = { readonly from: number; readonly to: number; readonly types: string[] };

const brute = (
  edges: readonly E[],
  nv: number,
  hops: readonly { forward: boolean; wanted: readonly string[] }[],
  ks: readonly number[],
  cut: number,
): number[] => {
  const step = (v: number, h: { forward: boolean; wanted: readonly string[] }): number[] =>
    edges
      .filter((e) => (h.forward ? e.from : e.to) === v && e.types.some((t) => h.wanted.includes(t)))
      .map((e) => (h.forward ? e.to : e.from));
  const out: number[] = [];

  for (let n = 0; n < nv; n += 1) {
    if (ks[n] > cut) {
      out.push(step(n, hops[0]).reduce((acc, m) => acc + step(m, hops[1]).length, 0));
    }
  }

  return out;
};

/** Brute force for the one-hop twin: the first hop's degree per admitted outer vertex. */
const oneHop = (
  edges: readonly E[],
  nv: number,
  h: { forward: boolean; wanted: readonly string[] },
  ks: readonly number[],
  cut: number,
): number[] => {
  const out: number[] = [];

  for (let n = 0; n < nv; n += 1) {
    if (ks[n] > cut) {
      out.push(
        edges.filter(
          (e) => (h.forward ? e.from : e.to) === n && e.types.some((t) => h.wanted.includes(t)),
        ).length,
      );
    }
  }

  return out;
};

const spell = (h: { forward: boolean; rel: string }): string =>
  h.forward ? `-[${h.rel}]->` : `<-[${h.rel}]-`;

describe('the correlated two-hop COUNT {} agrees with brute force across asks and writes (item 2808)', () => {
  test('40 random multigraphs, mixed directions and type spellings', () => {
    let compared = 0;
    let nonZero = 0;
    const rels: [string, string[]][] = [
      [':T', ['T']],
      [':T|U', ['T', 'U']],
      ['', ['T', 'U', 'W']],
    ];

    for (let round = 0; round < 40; round += 1) {
      const g = new Graph();
      const nv = 2 + rnd(10);
      const ks = Array.from({ length: nv }, () => rnd(4));
      const vs = ks.map((k, i) => g.addVertex({ id: `v${i}`, labels: ['P'], properties: { k } }));
      const edges: E[] = [];
      const addEdge = (): void => {
        const from = rnd(nv);
        const to = rnd(5) === 0 ? from : rnd(nv);
        const types = rnd(5) === 0 ? ['T', 'U'] : [['T', 'T', 'U', 'W'][rnd(4)]];

        g.addEdge({
          id: `e${edges.length}`,
          from: vs[from],
          to: vs[to],
          labels: types,
          properties: {},
        });
        edges.push({ from, to, types });
      };
      const ne = rnd(3 * nv + 1);

      for (let j = 0; j < ne; j += 1) {
        addEdge();
      }

      const [r1, w1] = rels[rnd(3)];
      const [r2, w2] = rels[rnd(3)];
      const h1 = { forward: rnd(2) === 0, rel: r1, wanted: w1 };
      const h2 = { forward: rnd(2) === 0, rel: r2, wanted: w2 };
      const cut = rnd(3) - 1;
      const q = `MATCH (n:P) WHERE n.k > ${cut} RETURN COUNT { MATCH (n)${spell(h1)}(m)${spell(h2)}(f) } AS c`;
      // Item 2809: the ONE-hop twin (`oneHopCountOf`), the first hop's degree per outer vertex.
      const q1 = `MATCH (n:P) WHERE n.k > ${cut} RETURN COUNT { MATCH (n)${spell(h1)}(m) } AS c`;
      const ask = (): void => {
        const want = brute(edges, nv, [h1, h2], ks, cut).sort((a, b) => a - b);
        const got = query(g, q)
          .map((r) => r.c as number)
          .sort((a, b) => a - b);

        expect(got).toStrictEqual(want);
        compared += 1;

        const one = oneHop(edges, nv, h1, ks, cut);

        expect(
          query(g, q1)
            .map((r) => r.c as number)
            .sort((a, b) => a - b),
        ).toStrictEqual(one.sort((a, b) => a - b));
        compared += 1;

        if (want.some((c) => c > 0)) {
          nonZero += 1;
        }
      };

      for (let i = 0; i < 3; i += 1) {
        ask();
      }

      // A WRITE between asks: the per-plan table memo is keyed on the topology version and must go stale.
      addEdge();
      addEdge();
      ask();
      ask();
    }

    expect(compared).toBe(400);
    expect(nonZero).toBeGreaterThan(100);
  });
});
