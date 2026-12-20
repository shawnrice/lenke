/**
 * Item 3132: `V()[.hasLabel(L)].outE(T)|inE(T).values(k).groupCount()` takes item 2996's edge-histogram rung
 * (`edgeKeyGroupCount`), the other spelling of `groupCount().by(k)`. ORACLE: an `identity()` after the edge step, which
 * the rung refuses, so the generic pipeline answers. Compared as the map's ENTRIES IN ORDER, because first-seen key
 * order is pinned. The values cover integers, a stored null, a list, a string, an absent key, and edges carrying two
 * labels; each admitted case also asserts the rung ANSWERS.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeKeyGroupCount } from '../../executor/aggregate/edge-key-group-count.js';
import {
  V,
  effectivePlan,
  groupCount,
  hasLabel,
  identity,
  inE,
  outE,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N = 19;
const VALUES: unknown[] = [3, 1, null, [1, 2], 'x', 1, 2, 3, 2];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      const v = VALUES[(i * 5 + j) % VALUES.length];
      const properties: Record<string, unknown> = {};

      if ((i + j) % 7 !== 6) {
        properties.w = Array.isArray(v) ? [...v] : v;
      }

      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 4 + 2) % N}`)!,
        labels: j === 2 ? ['E', 'F'] : [j === 1 && i % 2 === 0 ? 'F' : 'E'],
        properties,
      });
      e += 1;
    }
  }

  return g;
};

// `groupCount()`'s key order is UNSPECIFIED (owner ruling 2026-12-09, item 3701): Map entries compare SORTED, in the test.
const entries = (rows: unknown[]): unknown[] =>
  rows.map((r) =>
    r instanceof Map
      ? [...r]
          .map(([k, n]) => [JSON.stringify(k), n] as const)
          .toSorted(([x], [y]) => x.localeCompare(y))
      : r,
  );

describe('edge values(k).groupCount() (item 3132)', () => {
  const g = build();

  for (const [sn, step] of Object.entries({ outE, inE })) {
    for (const label of [undefined, 'Q']) {
      for (const type of ['E', 'F']) {
        const mk = (oracle: boolean): ReturnType<typeof traversal> =>
          traversal(
            V(),
            ...(label === undefined ? [] : [hasLabel(label)]),
            step(type),
            ...(oracle ? [identity()] : []),
            values('w'),
            groupCount(),
          );

        test(`V()${label === undefined ? '' : '.hasLabel(Q)'}.${sn}(${type}).values(w).groupCount()`, () => {
          const eff = effectivePlan(mk(false), g, false);

          // Item 3701: from a bare `V()`, `inE(L)` now scans the edge store (`E().hasLabel(L)`); the histogram rung
          // keeps every labelled start and every `outE(L)`.
          if (label === undefined && sn === 'inE') {
            expect(eff.steps[0].kind).toBe('E');
          } else {
            expect(edgeKeyGroupCount(eff, g)).toBeDefined();
          }

          expect(entries(toArray(mk(false), g))).toEqual(entries(toArray(mk(true), g)));
        });
      }
    }
  }

  test('declined: two keys, two types, a step after, a groupCount with a by', () => {
    const shapes = [
      traversal(V(), outE('E'), values('w', 'z'), groupCount()),
      traversal(V(), outE('E', 'F'), values('w'), groupCount()),
      traversal(V(), outE('E'), values('w'), groupCount(), identity()),
      traversal(V(), outE('E'), values('w'), groupCount().by('w')),
    ];

    for (const t of shapes) {
      expect(edgeKeyGroupCount(effectivePlan(t, g, false), g)).toBeUndefined();
    }
  });
});
