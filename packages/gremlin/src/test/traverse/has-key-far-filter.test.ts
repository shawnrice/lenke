/*
 * Item 3696 (item 2916's held fix): a single-key `has(k)` — a `hasKey` — after a hop chain is a FAR vertex filter of
 * the hop-chain values walk, as `has(k, p)` already was. `isVertexFilterStep` admitted `has` / `hasLabel` but not the
 * `hasKey` that `has(k)` builds, so `out().out().has(k).values(n).sum()` ran the generic pipeline, ~20x off its
 * `has(k, gt(-1))` spelling. It was HELD because the fused presence gate treats a stored `undefined` as absent while
 * the generic `hasKey` treated it as present; the owner ruled a written `undefined` ABSENT (2026-12-09), the core now
 * drops such a key, and both routes agree.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { toArray } from '../../executor/index.js';
import { hopChainValuesShortcut } from '../../executor/traverse/hop-chain-values.js';
import { isVertexFilterStep } from '../../executor/traverse/start-filtered-hop-values.js';
import { V, count, has, hasLabel, identity, out, sum, traversal, values } from '../../index.js';

const N = 30;

const fixture = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    // A third hold `k`, a third were WRITTEN `k: undefined` (absent), a third a stored null; all hold `n`.
    const k = [i, undefined, null][i % 3];

    g.addVertex({ id: `v${i}`, labels: [i % 2 === 0 ? 'Q' : 'P'], properties: { k, n: i } });
  }

  for (let i = 0; i < N; i += 1) {
    for (const d of [1, 7]) {
      g.addEdge({
        id: `e${i}_${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i + d) % N}`)!,
        labels: ['E'],
      });
    }
  }

  return g;
};

const hops = (k: number) => Array.from({ length: k }, () => out('E'));

describe('has(k) as a far vertex filter of the hop-chain values walk (item 3696, item 2916)', () => {
  const g = fixture();

  test('THE GATE: a single-key hasKey is a vertex filter step; a multi-key one is not', () => {
    expect(isVertexFilterStep({ kind: 'hasKey', keys: ['k'] })).toBe(true);
    expect(isVertexFilterStep({ kind: 'hasKey', keys: ['k', 'j'] })).toBe(false);
  });

  for (const depth of [1, 2, 3]) {
    test(`${depth} hop(s): has(k) is a far filter, and the answer agrees with the generic path`, () => {
      const plan = traversal(V(), ...hops(depth), has('k'), values('n'));

      // One hop is another rung's shape; the hop-chain walk starts at two.
      if (depth >= 2) {
        expect(hopChainValuesShortcut(plan, g)).toBeDefined();
      }

      const fused = toArray(plan, g) as number[];
      const generic = toArray(
        traversal(V(), ...hops(depth), identity(), has('k'), values('n')),
        g,
      ) as number[];

      expect(fused.toSorted((a, b) => a - b)).toEqual(generic.toSorted((a, b) => a - b));
      // Not vacuous: a stored null keeps its vertex, a key written as undefined drops it.
      expect(generic.length).toBeGreaterThan(0);
      expect(generic.some((n) => n % 3 === 2)).toBe(true);
      expect(generic.some((n) => n % 3 === 1)).toBe(false);

      for (const tail of [sum(), count()]) {
        expect(toArray(traversal(V(), ...hops(depth), has('k'), values('n'), tail), g)).toEqual(
          toArray(traversal(V(), ...hops(depth), identity(), has('k'), values('n'), tail), g),
        );
      }
    });
  }

  test('with a leading label and a trailing hasLabel, still the walk and still the same answer', () => {
    const plan = traversal(
      V(),
      hasLabel('Q'),
      out('E'),
      out('E'),
      has('k'),
      hasLabel('Q'),
      values('n'),
    );

    expect(hopChainValuesShortcut(plan, g)).toBeDefined();
    expect((toArray(plan, g) as number[]).toSorted((a, b) => a - b)).toEqual(
      (
        toArray(
          traversal(
            V(),
            hasLabel('Q'),
            out('E'),
            out('E'),
            identity(),
            has('k'),
            hasLabel('Q'),
            values('n'),
          ),
          g,
        ) as number[]
      ).toSorted((a, b) => a - b),
    );
  });
});
