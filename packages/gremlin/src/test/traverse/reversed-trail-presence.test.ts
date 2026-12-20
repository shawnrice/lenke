/**
 * Item 2896 — `reversedTrailChain` reads its trailing filters through `asHasFilter`, so a PRESENCE
 * filter (`has(k)`, which builds a `hasKey`, and `values(k)` before a count, which item 1585 rewrites to
 * one) reverses like a value filter. Before, it tested the raw step kind and declined: `out x3 .has(k)
 * .count()` read 1120.7 ms against 4.0 for `has(k, gt(-1))`.
 *
 * PRESENCE IS THE POINT, so this fixture has vertices WITHOUT the key and vertices whose key holds an
 * explicit `null` (present: `values(k)` emits it, item 1141). A filter that synthesised a VALUE
 * predicate instead of `{op:'present'}` would drop the nulls, and one that ignored the filter would
 * count the absent ones. Both are checked against a brute-force walk, not against the engine.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import type { Vertex } from '@lenke/core';

import { reversedTrailChain } from '../../executor/routes/count-shortcut.js';
import { V, count, has, hasKey, out, toArray, traversal, values } from '../../index.js';

const M = 40;
const graph = new Graph();

const kOf = (i: number): Record<string, unknown> => {
  if (i % 3 === 0) {
    return { other: i };
  }

  if (i % 3 === 1) {
    return { k: null, n: i };
  }

  return { k: i, ...(i % 2 === 0 ? { n: i } : {}) };
};

for (let i = 0; i < M; i += 1) {
  graph.addVertex({ id: `v${i}`, labels: ['A'], properties: kOf(i) });
}

let edgeId = 0;

for (let i = 0; i < M; i += 1) {
  for (let d = 1; d <= 3; d += 1) {
    graph.addEdge({
      id: `x${edgeId}`,
      from: graph.getVertexById(`v${i}`)!,
      to: graph.getVertexById(`v${(i * 7 + d * 3) % M}`)!,
      labels: ['E'],
      properties: {},
    });
    edgeId += 1;
  }
}

const brute = (k: number, keep: (v: Vertex) => boolean): number => {
  let found = 0;

  const walk = (v: Vertex, depth: number): void => {
    if (depth === k) {
      found += keep(v) ? 1 : 0;

      return;
    }

    for (const edge of v.adjFrom?.get('E') ?? []) {
      walk(edge.to, depth + 1);
    }
  };

  for (const v of graph.verticesById.values()) {
    walk(v, 0);
  }

  return found;
};

const hasK = (v: Vertex): boolean => 'k' in v.properties;
const hops = (n: number) => Array.from({ length: n }, () => out('E'));
const answered = (plan: Parameters<typeof toArray>[0]): unknown => toArray(plan, graph)[0];

describe('presence filters reverse through asHasFilter (item 2896)', () => {
  test('the fixture separates the three cases: absent, present-null, present-value', () => {
    const all = brute(3, () => true);

    expect(brute(3, hasK)).toBeGreaterThan(0);
    expect(brute(3, hasK)).toBeLessThan(all);
    expect(brute(3, (v) => v.properties.k === null)).toBeGreaterThan(0);
  });

  for (const n of [2, 3]) {
    test(`${n} hops: has(k).count() and values(k).count() equal the brute-force presence count`, () => {
      const want = brute(n, hasK);

      expect(answered(traversal(V(), ...hops(n), has('k'), count()))).toBe(want);
      expect(answered(traversal(V(), ...hops(n), values('k'), count()))).toBe(want);
    });

    test(`${n} hops: two presence filters are a CONJUNCTION`, () => {
      const want = brute(n, (v) => hasK(v) && 'n' in v.properties);

      expect(answered(traversal(V(), ...hops(n), has('k'), has('n'), count()))).toBe(want);
    });

    test(`${n} hops: a MULTI-key hasKey is ANY-of, and still answers right`, () => {
      const want = brute(n, (v) => hasK(v) || 'other' in v.properties);

      expect(answered(traversal(V(), ...hops(n), hasKey('k', 'other'), count()))).toBe(want);
    });
  }

  describe('the rewrite', () => {
    const mid = (plan: { steps: readonly unknown[] }): readonly unknown[] =>
      plan.steps.slice(1, -1);

    test('`[out, out, hasKey(k)]` becomes `[has(k, present), in, in]`', () => {
      const got = reversedTrailChain(
        mid(traversal(V(), out('E'), out('E'), has('k'), count())) as never,
      );

      expect(got?.map((s) => s.kind)).toStrictEqual(['has', 'in', 'in']);
      expect(got?.[0]).toStrictEqual({ kind: 'has', key: 'k', pred: { op: 'present' } });
    });

    test('a MULTI-key hasKey is refused — ANY-of cannot be one conjunctive filter', () => {
      expect(
        reversedTrailChain(
          mid(traversal(V(), out('E'), out('E'), hasKey('k', 'other'), count())) as never,
        ),
      ).toBeUndefined();
    });
  });
});
