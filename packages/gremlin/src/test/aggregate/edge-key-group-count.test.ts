import { describe, expect, test } from 'bun:test';

/**
 * Item 2996: `V()[.hasLabel(L)].outE(T)|inE(T).groupCount().by(k)` tallied off the adjacency buckets. Compared IN
 * ORDER (as entry arrays): the rung walks the generic pipeline's own order, so first-seen key order must match.
 * ORACLE: `identity()` between the hop and `groupCount`, which the rung refuses.
 */
import { Graph } from '@lenke/core';

import { edgeKeyGroupCount } from '../../executor/aggregate/edge-key-group-count.js';
import { normalizePlanForRun } from '../../executor/index.js';
import {
  V,
  bothE,
  groupCount,
  hasLabel,
  identity,
  inE,
  outE,
  toArray,
  traversal,
} from '../../index.js';

/** Repeats, a stored null, and a string among the numbers. */
const weightOf = (e: number): unknown => {
  if (e % 9 === 4) {
    return null;
  }

  return e % 11 === 5 ? 'two' : e % 4;
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      // `w`: repeats, a stored null, some absent (dropped), and a string; `s` on a few only.
      properties: e % 7 === 3 ? { s: 'x' } : { w: weightOf(e) },
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 7 + 3) % 20, ['E']);
    edge(i, (i * i + 5) % 20, i % 3 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 12, ['E', 'F']);
  edge(13, 13, ['E', 'F']);

  return g;
};

// `groupCount()`'s key order is UNSPECIFIED (owner ruling 2026-12-09, item 3701): Map entries compare SORTED, in the test.
const entries = (rows: readonly unknown[]): unknown[] =>
  rows.map((m) =>
    [...(m as Map<unknown, unknown>)]
      .map(([k, n]) => [JSON.stringify(k), n] as const)
      .toSorted(([x], [y]) => x.localeCompare(y)),
  );

describe('an edge-property histogram off the buckets (item 2996)', () => {
  const g = build();
  const hops: [string, () => ReturnType<typeof outE>][] = [
    ['outE(E)', () => outE('E')],
    ['inE(E)', () => inE('E')],
    ['outE(F)', () => outE('F')],
  ];

  for (const [name, hop] of hops) {
    for (const key of ['w', 's']) {
      for (const [sname, start] of [
        ['V()', []],
        ['V().hasLabel(Q)', [hasLabel('Q')]],
      ] as const) {
        test(`${sname}.${name}.groupCount().by(${key})`, () => {
          expect(
            entries(toArray(traversal(V(), ...start, hop(), groupCount().by(key)), g)),
          ).toEqual(
            entries(toArray(traversal(V(), ...start, hop(), identity(), groupCount().by(key)), g)),
          );
        });
      }
    }
  }

  test('the rung admits a one-type outE/inE with a key by; refuses bothE, two types, a side-effect key', () => {
    const ask = (t: ReturnType<typeof traversal>) => edgeKeyGroupCount(normalizePlanForRun(t), g);

    expect(ask(traversal(V(), outE('E'), groupCount().by('w')))).toBeDefined();
    expect(ask(traversal(V(), outE('E', 'F'), groupCount().by('w')))).toBeUndefined();
    expect(ask(traversal(V(), bothE('E'), groupCount().by('w')))).toBeUndefined();
    expect(ask(traversal(V(), outE('E'), groupCount({ by: 'w' })))).toBeUndefined();
  });

  test('not vacuous: several keys, a null key, and an absent key dropped', () => {
    const [m] = toArray(traversal(V(), outE('E'), groupCount().by('w')), g) as Map<
      unknown,
      number
    >[];
    const counted = [...m.values()].reduce((a, b) => a + b, 0);
    const edges = toArray(traversal(V(), outE('E')), g).length;

    expect(m.size).toBeGreaterThan(3);
    expect(m.has(null)).toBe(true);
    expect(counted).toBeLessThan(edges);
  });
});
