import { describe, expect, test } from 'bun:test';

/**
 * Item 3011: `<vertex hops>.groupCount()` keyed by the reached vertex, from per-level walk weights in first-seen order.
 * ORACLE: `identity()` before `groupCount()`, which the rung refuses, so the generic pipeline answers. Compared IN
 * ORDER (entry order is the Map's first-seen order), each key by its vertex id.
 */
import { Graph } from '@lenke/core';

import { V, both, groupCount, hasLabel, identity, in_, out, toArray, traversal } from '../index.js';
import { elementGroupCount } from './element-group-count.js';

const build = (twoType = true): Graph => {
  const g = new Graph();

  // Ids inserted in a SHUFFLED order, so candidate order is not id order.
  for (const i of Array.from({ length: 30 }, (_, j) => (j * 11) % 30)) {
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
      properties: {},
    });
  };

  for (let i = 0; i < 26; i += 1) {
    if (i % 4 !== 0) {
      edge(i, (i * 7 + 3) % 26, ['E']);
    }

    edge(i, (i * i + 5) % 26, i % 3 === 1 ? ['F'] : ['E']);
  }

  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  // Item 3029: WITHOUT these two-type edges, untyped and multi-label hops take the dense path too.
  if (twoType) {
    edge(10, 14, ['E', 'F']);
    edge(12, 12, ['E', 'F']);
  }

  return g;
};

type Hop = ReturnType<typeof out>;

const chains: [string, () => Hop[]][] = [
  ['out(E)', () => [out('E')]],
  ['out(E)x2', () => [out('E'), out('E')]],
  ['out(E)x3', () => [out('E'), out('E'), out('E')]],
  ['in(E).out(E)', () => [in_('E'), out('E')]],
  ['both(E)x2', () => [both('E'), both('E')]],
  ['out()x2', () => [out(), out()]],
  ['out(E,F).in(F)', () => [out('E', 'F'), in_('F')]],
  ['both(E,F)', () => [both('E', 'F')]],
];

const entries = (rows: readonly unknown[]): [string, unknown][] =>
  [...(rows[0] as Map<{ id: string }, unknown>)].map(([k, n]) => [k.id, n]);

describe('a vertex-keyed groupCount over vertex hops (item 3011)', () => {
  const g = build();

  for (const [gn, graph] of [
    ['', g],
    ['[no two-type] ', build(false)],
  ] as const) {
    for (const [name, chain] of chains) {
      for (const [hn, head] of [
        ['V()', () => [V()]],
        ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
      ] as const) {
        test(`${gn}${hn}.${name}.groupCount()`, () => {
          const fast = traversal(...head(), ...chain(), groupCount());
          const slow = traversal(...head(), ...chain(), identity(), groupCount());

          expect(elementGroupCount(fast, graph)).toBeDefined();
          expect(entries(toArray(fast, graph))).toEqual(entries(toArray(slow, graph)));
        });
      }
    }
  }

  test('not vacuous: several keys, counts above one', () => {
    const rows = entries(toArray(traversal(V(), out('E'), out('E'), groupCount()), g));

    expect(rows.length).toBeGreaterThan(10);
    expect(rows.some(([, n]) => (n as number) > 1)).toBe(true);
  });

  test('the gate declines a by(), a side-effect key, an edge hop, and another step', () => {
    for (const t of [
      traversal(V(), out('E'), groupCount().by('n')),
      traversal(V(), out('E'), groupCount({ by: 'n' })),
      traversal(V(), out('E'), identity(), groupCount()),
      traversal(V(), groupCount()),
    ]) {
      expect(elementGroupCount(t, new Graph())).toBeUndefined();
    }
  });
});
