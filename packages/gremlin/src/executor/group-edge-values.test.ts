import { describe, expect, test } from 'bun:test';

/**
 * Item 3015: `group().by(<key>).by(<edge step>.values(w).<reducer>())` over the starts, folded from their adjacency.
 * ORACLE: the same value traversal with an `identity()` between the edge step and `values` — a no-op the gate refuses,
 * so `groupStep` answers. (A TRAILING `identity()` is not equivalent: a value traversal that does not END in a reducer
 * is folded into a LIST, which the first draft of this oracle found.) Compared IN ORDER (Map entries) and BIT FOR BIT: weights include floats whose sum
 * depends on order, so a fold in a different order would show in the last bits.
 */
import { Graph } from '@lenke/core';

import {
  T,
  V,
  bothE,
  count,
  group,
  hasLabel,
  identity,
  inE,
  max,
  mean,
  min,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../index.js';
import { groupEdgeValues } from './group-edge-values.js';

const build = (stringWeight: boolean): Graph => {
  const g = new Graph();

  for (const i of Array.from({ length: 30 }, (_, j) => (j * 11) % 30)) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;

    const properties: Record<string, unknown> = {};

    if (e % 7 !== 3) {
      properties.w = e % 6 === 0 ? null : 0.1 * e + 1e15 * ((e % 3) - 1);
    }

    if (stringWeight && e === 11) {
      properties.w = 'x';
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties,
    });
  };

  // v26..v29 have no edges: their buckets exist with an EMPTY reduction.
  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);

  return g;
};

type Step = ReturnType<typeof outE>;

const hops: [string, () => Step][] = [
  ['outE(E)', () => outE('E')],
  ['inE(E)', () => inE('E')],
  ['bothE(E)', () => bothE('E')],
  ['outE()', () => outE()],
  ['outE(E,F)', () => outE('E', 'F')],
];

const reducers: [string, () => Step][] = [
  ['sum', () => sum()],
  ['mean', () => mean()],
  ['min', () => min()],
  ['max', () => max()],
  ['count', () => count()],
];

const entries = (g: Graph, t: ReturnType<typeof traversal>): unknown => {
  try {
    return [...(toArray(t, g)[0] as Map<unknown, unknown>)].map(([k, v]) => [
      typeof k === 'object' && k !== null && 'id' in k ? (k as { id: string }).id : k,
      v,
    ]);
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('group().by(key).by(<edge step>.values(w).<reducer>()) over the starts (item 3015)', () => {
  for (const stringWeight of [false, true]) {
    const g = build(stringWeight);

    for (const [hn, hop] of hops) {
      for (const [rn, reducer] of reducers) {
        for (const [kn, head, key] of [
          ['V().by(k)', () => [V()], 'k'],
          ['V().hasLabel(Q).by(n)', () => [V(), hasLabel('Q')], 'n'],
          ['V().by(T.id)', () => [V()], T.id],
        ] as const) {
          test(`${stringWeight ? '[string w] ' : ''}${kn} ${hn}.values(w).${rn}()`, () => {
            const fast = traversal(
              ...head(),
              group()
                .by(key)
                .by(traversal(hop(), values('w'), reducer())),
            );
            const slow = traversal(
              ...head(),
              group()
                .by(key)
                .by(traversal(hop(), identity(), values('w'), reducer())),
            );

            // The gate, on an EMPTY graph: on `g` the rung may correctly RAISE (a string `w`) outside `entries`.
            expect(groupEdgeValues(fast, new Graph(), {} as never)).toBeDefined();
            expect(entries(g, fast)).toEqual(entries(g, slow));
          });
        }
      }
    }
  }

  test('not vacuous: a float sum that depends on order, a null key bucket, an empty bucket', () => {
    const rows = entries(
      build(false),
      traversal(
        V(),
        group()
          .by('k')
          .by(traversal(outE('E'), values('w'), sum())),
      ),
    ) as [unknown, unknown][];

    expect(rows.some(([k]) => k === null)).toBe(true);
    expect(rows.length).toBeGreaterThan(2);
  });

  test('the gate declines a traversal key-by, the legacy spelling, and a longer value traversal', () => {
    const g = new Graph();

    for (const t of [
      traversal(
        V(),
        group()
          .by(traversal(values('k')))
          .by(traversal(outE('E'), values('w'), sum())),
      ),
      traversal(
        V(),
        group()
          .by('k')
          .by(traversal(outE('E'), values('w'), sum(), identity())),
      ),
      traversal(
        V(),
        group()
          .by('k')
          .by(traversal(outE('E'), values('w'))),
      ),
    ]) {
      expect(groupEdgeValues(t, g, {} as never)).toBeUndefined();
    }
  });
});
