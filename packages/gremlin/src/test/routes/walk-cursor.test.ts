/**
 * Item 2900 — the hop-chain walks are RESUMABLE CURSORS: `next(buf)` fills a 4096-slot buffer and keeps
 * its place between calls. Every other fixture in this package yields fewer than `CURSOR_CHUNK` values,
 * so none of them crosses a chunk boundary, and a cursor that lost or repeated its place at one would
 * pass them all. These fixtures yield several chunks' worth, and every answer is checked against a
 * brute-force walk over the adjacency, not against the engine.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import type { Vertex } from '@lenke/core';

import { CURSOR_CHUNK } from '../../executor/routes/walk-cursor.js';
import {
  V,
  aggregate,
  count,
  dedupe,
  fold,
  groupCount,
  has,
  lt,
  max,
  out,
  sum,
  toArray,
  traversal,
  values,
  identity,
} from '../../index.js';

const M = 300;
const graph = new Graph();

for (let i = 0; i < M; i += 1) {
  graph.addVertex({ id: `v${i}`, labels: ['T'], properties: { n: i, k: i % 7 } });
}

let e = 0;

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2, 3, 4]) {
    graph.addEdge({
      id: `e${e}`,
      from: graph.getVertexById(`v${i}`)!,
      to: graph.getVertexById(`v${(i * 13 + d * 31) % M}`)!,
      labels: ['E'],
      properties: {},
    });
    e += 1;
  }
}

/** Every 3-hop far value of `key` from starts passing `start`, as a multiset (sorted). */
const brute = (key: string, start: (v: Vertex) => boolean): number[] => {
  const out3: number[] = [];

  const walk = (v: Vertex, depth: number): void => {
    if (depth === 3) {
      out3.push(v.properties[key] as number);

      return;
    }

    for (const edge of v.adjFrom?.get('E') ?? []) {
      walk(edge.to, depth + 1);
    }
  };

  for (const v of graph.verticesById.values()) {
    if (start(v)) {
      walk(v, 0);
    }
  }

  return out3.toSorted((a, b) => a - b);
};

const run = (...steps: Parameters<typeof traversal>): unknown[] =>
  toArray(traversal(...steps), graph);

const hops = [out('E'), out('E'), out('E')] as const;

/**
 * THE SEEDED CURSOR (`starts`) is reached by an index seek on a FAR filter (item 2836), not by a start
 * filter, so it needs its own fixture: an indexed key filtered at the far end, over a dense cluster.
 */
const indexed = new Graph();
const MI = 200;
const CLUSTER = 12;

/*
 * The seeded walk declines when any level's backward closure exceeds a quarter of the graph
 * (`seedMasks`), so a random fanout-4 graph never reaches it. A DENSE CLUSTER does: the only `f = 0`
 * vertices are 12 that link to each other (all 144 ordered pairs, self-loops included), and no other edge
 * enters the cluster. Every level stays at 12 vertices while 12^4 = 20,736 three-hop paths end on a seed.
 */
for (let i = 0; i < MI; i += 1) {
  indexed.addVertex({
    id: `w${i}`,
    labels: ['T'],
    properties: { n: i, f: i < CLUSTER ? 0 : 1 + (i % 5) },
  });
}

for (let a = 0; a < CLUSTER; a += 1) {
  for (let b = 0; b < CLUSTER; b += 1) {
    indexed.addEdge({
      id: `c${a}-${b}`,
      from: indexed.getVertexById(`w${a}`)!,
      to: indexed.getVertexById(`w${b}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

for (let i = CLUSTER; i < MI - 1; i += 1) {
  indexed.addEdge({
    id: `r${i}`,
    from: indexed.getVertexById(`w${i}`)!,
    to: indexed.getVertexById(`w${i + 1}`)!,
    labels: ['E'],
    properties: {},
  });
}

indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['f'] });

const farFiltered = (): number[] => {
  const got: number[] = [];

  const walk = (v: Vertex, depth: number): void => {
    if (depth === 3) {
      if (v.properties.f === 0) {
        got.push(v.properties.n as number);
      }

      return;
    }

    for (const edge of v.adjFrom?.get('E') ?? []) {
      walk(edge.to, depth + 1);
    }
  };

  for (const v of indexed.verticesById.values()) {
    walk(v, 0);
  }

  return got.toSorted((x, y) => x - y);
};

describe('hop-chain walk cursors across chunk boundaries (item 2900)', () => {
  const all = brute('n', () => true);
  const seeded = brute('n', (v) => (v.properties.n as number) < 70);

  test('the fixtures span several chunks — otherwise this file tests nothing', () => {
    expect(all.length).toBeGreaterThan(CURSOR_CHUNK * 4);
    expect(seeded.length).toBeGreaterThan(CURSOR_CHUNK);
  });

  test('fold: every value exactly once, unseeded', () => {
    const [got] = run(V(), ...hops, values('n'), fold()) as [number[]];

    expect(got.toSorted((a, b) => a - b)).toStrictEqual(all);
  });

  test('fold: every value exactly once, SEEDED (the `starts` cursor)', () => {
    const [got] = run(V(), has('n', lt(70)), ...hops, values('n'), fold()) as [number[]];

    expect(got.toSorted((a, b) => a - b)).toStrictEqual(seeded);
  });

  test('the SEEDED cursor (far index seek) yields every value exactly once across chunks', () => {
    const want = farFiltered();

    expect(want.length).toBeGreaterThan(CURSOR_CHUNK);

    const rows = toArray(
      traversal(V(), out('E'), out('E'), out('E'), has('f', 0), values('n')),
      indexed,
    ) as number[];
    const [got] = toArray(
      traversal(V(), out('E'), out('E'), out('E'), has('f', 0), values('n'), fold()),
      indexed,
    ) as [number[]];

    expect(rows.toSorted((x, y) => x - y)).toStrictEqual(want);
    expect(got.toSorted((x, y) => x - y)).toStrictEqual(want);
    expect(
      toArray(
        traversal(V(), out('E'), out('E'), out('E'), has('f', 0), values('n'), sum()),
        indexed,
      ),
    ).toStrictEqual([want.reduce((x, y) => x + y, 0)]);
  });

  test('sum, max, dedupe().count() and aggregate().count() fold the same values', () => {
    expect(run(V(), ...hops, values('n'), sum())).toStrictEqual([all.reduce((a, b) => a + b, 0)]);
    expect(run(V(), ...hops, values('n'), max())).toStrictEqual([all.at(-1)]);
    expect(run(V(), ...hops, values('n'), dedupe(), count())).toStrictEqual([new Set(all).size]);
    expect(run(V(), ...hops, values('n'), aggregate('x'), count())).toStrictEqual([all.length]);
    expect(run(V(), has('n', lt(70)), ...hops, values('n'), sum())).toStrictEqual([
      seeded.reduce((a, b) => a + b, 0),
    ]);
  });

  test('bare dedupe (item 2901): first-seen order, positionally equal to the generic step, across chunks', () => {
    const fused = run(V(), ...hops, values('n'), dedupe());
    const generic = run(V(), ...hops, values('n'), identity(), dedupe());

    expect(fused.length).toBe(new Set(all).size);
    expect(fused).toStrictEqual(generic);
  });

  test('groupCount tallies every value once', () => {
    const [m] = run(V(), ...hops, values('k'), groupCount()) as [Map<number, number>];
    const want = new Map<number, number>();

    for (const n of all) {
      want.set(n % 7, (want.get(n % 7) ?? 0) + 1);
    }

    expect(new Map([...m.entries()].toSorted(([a], [b]) => a - b))).toStrictEqual(
      new Map([...want.entries()].toSorted(([a], [b]) => a - b)),
    );
  });
});
