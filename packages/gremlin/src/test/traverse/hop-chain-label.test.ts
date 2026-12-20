/**
 * Item 2906 — `label()` as a hop-chain projection. Before it, `projectionOf` declined any step but
 * `values(k)` / `id()` / none, so `out()x3.label()…` ran element traversers end to end (1.3 s at 3.2M).
 *
 * The oracle is a brute-force walk over the adjacency using the generic step's rule: `labelOf(v)`, the
 * first label in insertion order for a multi-label vertex. That is independent of the walk; a
 * `fold().unfold()` oracle would not be, because the projection runs before either. Rows compare as
 * MULTISETS (walk order is not contracted), `groupCount` as sorted entries, plus a far filter and
 * `dedupe`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import type { Vertex } from '@lenke/core';

import {
  V,
  count,
  dedupe,
  groupCount,
  hasLabel,
  label,
  out,
  toArray,
  traversal,
} from '../../index.js';

const M = 80;
const graph = new Graph();

// Three label shapes: a sole label, a two-label vertex whose FIRST label differs, and the reverse order.
const labelsOf = (i: number): string[] => {
  switch (i % 4) {
    case 0:
      return ['A'];
    case 1:
      return ['B', 'A'];
    case 2:
      return ['A', 'C'];
    default:
      return ['C'];
  }
};

for (let i = 0; i < M; i += 1) {
  graph.addVertex({ id: `v${i}`, labels: labelsOf(i), properties: { n: i } });
}

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2, 3]) {
    graph.addEdge({
      id: `e${i}-${d}`,
      from: graph.getVertexById(`v${i}`)!,
      to: graph.getVertexById(`v${(i * 7 + d * 11) % M}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

/** Every k-hop far vertex passing `keep`, as its generic `label()`. */
const brute = (k: number, keep: (v: Vertex) => boolean = () => true): string[] => {
  const got: string[] = [];

  const walk = (v: Vertex, depth: number): void => {
    if (depth === k) {
      if (keep(v)) {
        got.push([...v.labelSet][0]);
      }

      return;
    }

    for (const edge of v.adjFrom?.get('E') ?? []) {
      walk(edge.to, depth + 1);
    }
  };

  for (const v of graph.verticesById.values()) {
    walk(v, 0);
  }

  return got;
};

const tally = (xs: readonly string[]): [string, number][] => {
  const m = new Map<string, number>();

  for (const x of xs) {
    m.set(x, (m.get(x) ?? 0) + 1);
  }

  return [...m.entries()].toSorted(([a], [b]) => a.localeCompare(b));
};

const hops = (k: number) => Array.from({ length: k }, () => out('E'));

describe('label() as a hop-chain projection (item 2906)', () => {
  test('the fixture is not vacuous: every label shape reaches the far end', () => {
    expect(tally(brute(3)).map(([l]) => l)).toStrictEqual(['A', 'B', 'C']);
  });

  for (const k of [2, 3]) {
    test(`${k} hops: label() rows, groupCount, dedupe and count match the brute-force walk`, () => {
      const want = brute(k);
      const rows = toArray(traversal(V(), ...hops(k), label()), graph) as string[];

      expect(rows.toSorted()).toStrictEqual(want.toSorted());

      const [m] = toArray(traversal(V(), ...hops(k), label(), groupCount()), graph) as [
        Map<string, number>,
      ];

      expect([...m.entries()].toSorted(([a], [b]) => a.localeCompare(b))).toStrictEqual(
        tally(want),
      );
      expect(
        (toArray(traversal(V(), ...hops(k), label(), dedupe()), graph) as string[]).toSorted(),
      ).toStrictEqual([...new Set(want)].toSorted());
      expect(toArray(traversal(V(), ...hops(k), label(), count()), graph)).toStrictEqual([
        want.length,
      ]);
    });
  }

  test('behind a far hasLabel: the label of a two-label vertex is still its FIRST label', () => {
    const want = brute(3, (v) => v.labelSet.has('A'));
    const [m] = toArray(
      traversal(V(), ...hops(3), hasLabel('A'), label(), groupCount()),
      graph,
    ) as [Map<string, number>];

    expect([...m.entries()].toSorted(([a], [b]) => a.localeCompare(b))).toStrictEqual(tally(want));
    expect(tally(want).map(([l]) => l)).toContain('B');
  });
});
