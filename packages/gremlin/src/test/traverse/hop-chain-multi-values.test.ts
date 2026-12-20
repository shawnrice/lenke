/**
 * Item 2907 — multi-key `values(a, b, …)` and bare `values()` as hop-chain projections: the walk carries
 * each far vertex's present values as an array, and `flattenWalk` expands it.
 *
 * Oracle: `identity()` before `values(...)` declines the whole chain (`projectionOf` knows no
 * `identity`), so the generic `projectValues` answers. Rows compare as a MULTISET, since walk order is
 * not contracted, and separately for the in-vertex contract: KEY order, contiguous. Values encode
 * their vertex (`k12`, `n12`), so every `n<i>` must directly follow its own `k<i>` when that vertex has
 * both. Plus a stored-undefined key (present, so emitted) and a run across cursor chunks.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { CURSOR_CHUNK } from '../../executor/routes/walk-cursor.js';
import { V, count, dedupe, fold, identity, out, toArray, traversal, values } from '../../index.js';

const build = (m: number, fan: readonly number[]): Graph => {
  const g = new Graph();

  for (let i = 0; i < m; i += 1) {
    // 1 in 5 lacks k, 1 in 7 lacks n, 1 in 11 STORES `undefined` under n (present, so emitted).
    const props: Record<string, unknown> = { z: `z${i}` };

    if (i % 5 !== 0) {
      props.k = `k${i}`;
    }

    if (i % 7 !== 0) {
      props.n = i % 11 === 0 ? undefined : `n${i}`;
    }

    g.addVertex({ id: `v${i}`, labels: ['T'], properties: props });
  }

  for (let i = 0; i < m; i += 1) {
    for (const d of fan) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 13 + d * 31) % m}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const small = build(77, [1, 2]);
const hops = (k: number) => Array.from({ length: k }, () => out('E'));
const bag = (rows: readonly unknown[]): string[] =>
  rows.map((r) => JSON.stringify(r) ?? 'U').toSorted();

describe('multi-key values() as a hop-chain projection (item 2907)', () => {
  for (const depth of [2, 3]) {
    for (const keys of [['k', 'n'], ['n', 'k'], ['k', 'nope', 'n'], [] as string[]]) {
      test(`${depth} hops, values(${keys.join(', ')}): the generic rows as a multiset`, () => {
        const fused = toArray(traversal(V(), ...hops(depth), values(...keys)), small);
        const generic = toArray(traversal(V(), ...hops(depth), identity(), values(...keys)), small);

        expect(fused.length).toBeGreaterThan(0);
        expect(bag(fused)).toStrictEqual(bag(generic));
      });
    }

    test(`${depth} hops: each vertex's values are contiguous and in KEY order`, () => {
      const rows = toArray(traversal(V(), ...hops(depth), values('k', 'n')), small);
      let checked = 0;

      for (let r = 0; r < rows.length; r += 1) {
        const row = rows[r];

        if (typeof row === 'string' && row.startsWith('n')) {
          const i = Number(row.slice(1));

          if (i % 5 !== 0) {
            expect(rows[r - 1]).toBe(`k${i}`);
            checked += 1;
          }
        }
      }

      expect(checked).toBeGreaterThan(0);
      // An `n` written as `undefined` is ABSENT since item 3696 (owner ruling 2026-12-09): nothing undefined is emitted.
      expect(rows).not.toContain(undefined);
    });
  }

  test('folds over it: count, dedupe, fold length agree with the generic path', () => {
    for (const tail of [() => [count()], () => [dedupe(), count()], () => [fold()]]) {
      const fused = toArray(traversal(V(), ...hops(3), values('k', 'n'), ...tail()), small);
      const generic = toArray(
        traversal(V(), ...hops(3), identity(), values('k', 'n'), ...tail()),
        small,
      );

      expect(JSON.stringify(bag(fused.flat()))).toBe(JSON.stringify(bag(generic.flat())));
    }
  });

  test('across cursor chunks: a vertex straddling the buffer boundary is split, not dropped', () => {
    const large = build(300, [1, 2, 3, 4]);
    const fused = toArray(traversal(V(), ...hops(3), values('k', 'n', 'z')), large);
    const generic = toArray(traversal(V(), ...hops(3), identity(), values('k', 'n', 'z')), large);

    expect(fused.length).toBeGreaterThan(CURSOR_CHUNK * 8);
    expect(bag(fused)).toStrictEqual(bag(generic));
  });
});
