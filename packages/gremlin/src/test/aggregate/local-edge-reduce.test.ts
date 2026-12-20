import { describe, expect, test } from 'bun:test';

/**
 * Item 3021: `local(<edge step>.values(w).<reducer>())` from the vertex's own adjacency. ORACLE: an `identity()`
 * between the edge step and `values` inside `local`, which the shape check refuses, so the sub-plan runs. Compared IN
 * ORDER and BIT FOR BIT: weights are floats whose sum depends on order, and some vertices have no edges, only null
 * weights, or a string (the rung declines or raises exactly where the sub-plan does).
 */
import { Graph } from '@lenke/core';

import { markLocalMemo } from '../../executor/index.js';
import {
  V,
  bothE,
  count,
  hasLabel,
  identity,
  inE,
  local,
  max,
  mean,
  min,
  outE,
  out,
  project,
  in_,
  both,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (stringWeight: boolean): Graph => {
  const g = new Graph();

  // Item 3061: the VERTICES carry a `w` too, in the same mix as the edges (large floats whose sum order matters, a
  // null, an absent key, and a string in the second build), for the vertex-hop rows.
  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 7 !== 3) {
      properties.w = i % 5 === 2 ? null : 0.1 * i + 1e15 * ((i % 3) - 1);
    }

    if (stringWeight && i === 13) {
      properties.w = 'x';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[], w?: unknown): void => {
    e += 1;

    const properties: Record<string, unknown> = {};

    if (w !== undefined) {
      properties.w = w;
    } else if (e % 7 !== 3) {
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

  // v26..v29 have no edges; v25's only out-edge carries a NULL weight.
  for (let i = 0; i < 25; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(25, 3, ['E'], null);
  edge(4, 4, ['E']);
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
  // Item 3061: VERTEX hops, reading the neighbour's `w`.
  ['out(E)', () => out('E')],
  ['in(E)', () => in_('E')],
  ['both(E)', () => both('E')],
  ['out()', () => out()],
  ['out(E,F)', () => out('E', 'F')],
];

const reducers: [string, () => Step][] = [
  ['sum', () => sum()],
  ['mean', () => mean()],
  ['min', () => min()],
  ['max', () => max()],
  ['count', () => count()],
];

const outcome = (g: Graph, t: ReturnType<typeof traversal>): unknown => {
  try {
    return toArray(t, g);
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('project().by(<edge step>.values(w).<reducer>()) from the adjacency (item 3072)', () => {
  for (const stringWeight of [false, true]) {
    const g = build(stringWeight);

    for (const [hn, hop] of hops) {
      for (const [rn, reducer] of reducers) {
        for (const [sn, head] of [
          ['V()', () => [V()]],
          ['V().out(E)', () => [V(), out('E')]],
        ] as const) {
          test(`${stringWeight ? '[string w] ' : ''}${sn}.project(a, b).by(${hn}.values(w).${rn}()).by(n)`, () => {
            const fast = traversal(
              ...head(),
              project('a', 'b')
                .by(traversal(hop(), values('w'), reducer()))
                .by('n'),
            );
            const slow = traversal(
              ...head(),
              project('a', 'b')
                .by(traversal(hop(), identity(), values('w'), reducer()))
                .by('n'),
            );

            expect(outcome(g, fast)).toEqual(outcome(g, slow));
          });
        }
      }
    }
  }
});

describe('local(<edge step>.values(w).<reducer>()) from the adjacency (item 3021)', () => {
  for (const stringWeight of [false, true]) {
    const g = build(stringWeight);

    for (const [hn, hop] of hops) {
      for (const [rn, reducer] of reducers) {
        for (const [sn, head] of [
          ['V()', () => [V()]],
          ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
          // Item 3071: after a hop the stream REPEATS vertices, which the per-vertex memo answers once each.
          ['V().out(E)', () => [V(), out('E')]],
        ] as const) {
          test(`${stringWeight ? '[string w] ' : ''}${sn}.local(${hn}.values(w).${rn}())`, () => {
            const fast = traversal(...head(), local(traversal(hop(), values('w'), reducer())));
            const slow = traversal(
              ...head(),
              local(traversal(hop(), identity(), values('w'), reducer())),
            );

            expect(outcome(g, fast)).toEqual(outcome(g, slow));
          });
        }
      }
    }
  }

  test('a reducer over the per-vertex results, and not vacuous', () => {
    const g = build(false);
    const run = (t: ReturnType<typeof traversal>) => toArray(t, g);
    const fast = run(traversal(V(), local(traversal(outE('E'), values('w'), sum())), max()));
    const per = run(traversal(V(), local(traversal(outE('E'), values('w'), sum()))));

    expect(fast).toEqual(
      run(traversal(V(), local(traversal(outE('E'), identity(), values('w'), sum())), max())),
    );
    expect(per.length).toBeGreaterThan(20);
  });

  test('an empty or all-null vertex: the GENERIC reducers emit what the rung computes (null, and count 0 / 1)', () => {
    const g = new Graph();

    g.addVertex({ id: 'a', labels: ['P'], properties: {} });
    g.addVertex({ id: 'b', labels: ['P'], properties: {} });
    g.addEdge({
      id: 'e',
      from: g.getVertexById('b')!,
      to: g.getVertexById('a')!,
      labels: ['E'],
      properties: { w: null },
    });

    // `a` has no out-edge: its reduction emits NO ROW (owner ruling Q1, item 3727), so `local` emits nothing for it;
    // `b`'s one edge holds a null, which reduces to `null`. `count` answers both.
    for (const [rn, reducer, want] of [
      ['sum', sum, [null]],
      ['mean', mean, [null]],
      ['min', min, [null]],
      ['max', max, [null]],
      ['count', count, [0, 1]],
    ] as const) {
      const generic = toArray(
        traversal(V(), local(traversal(outE('E'), identity(), values('w'), reducer()))),
        g,
      );
      const rung = toArray(traversal(V(), local(traversal(outE('E'), values('w'), reducer()))), g);

      expect(`${rn} ${JSON.stringify(generic)}`).toBe(`${rn} ${JSON.stringify(want)}`);
      expect(`${rn} ${JSON.stringify(rung)}`).toBe(`${rn} ${JSON.stringify(want)}`);
    }
  });

  test('item 3071: a local after a HOP is marked for the per-vertex memo; one fed by the source is not', () => {
    const memoOf = (t: ReturnType<typeof traversal>): unknown =>
      (markLocalMemo(t).steps.find((x) => x.kind === 'local') as { memo?: boolean }).memo;
    const sub = () => local(traversal(out('E'), values('w'), sum()));

    expect(memoOf(traversal(V(), out('E'), sub(), max()))).toBe(true);
    expect(memoOf(traversal(V(), hasLabel('Q'), in_('E'), sub(), max()))).toBe(true);
    expect(memoOf(traversal(V(), sub(), max()))).toBeUndefined();
    expect(memoOf(traversal(V(), hasLabel('Q'), sub(), max()))).toBeUndefined();
  });
});

describe('item 3076: local / project min / max past the dense threshold (256 vertices)', () => {
  /*
   * 900 vertices so the per-step dense read (item 3075's slot tables) switches on part-way: the first 256 take the
   * iterator, the rest the tables, and both must equal the oracle. Values: numbers, signed zeros, nulls and missing
   * keys; edges include a two-label one and types created F-first. (A STRING used to sit among the numbers here, to
   * cover the total order; min/max over a number and a string now RAISES — owner ruling 2026-12-13, Q2 — so the mixed
   * case is its own test below, on both routes.)
   */
  const build = (withString = false): Graph => {
    const g = new Graph();
    const vals: unknown[] = [0, -0, 7, null, withString ? 'x' : 5.5, 3.5, -2, undefined, 0, -0, 11];

    for (let i = 0; i < 900; i += 1) {
      const x = vals[(i * 7) % vals.length];

      g.addVertex({ id: `v${i}`, labels: ['P'], properties: x === undefined ? {} : { w: x } });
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

    for (let i = 0; i < 900; i += 1) {
      edge(i, (i * 13 + 5) % 900, ['F']);
      edge(i, (i * 31 + 7) % 900, ['E']);
      edge(i, (i * i + 3) % 900, i % 9 === 0 ? ['E', 'F'] : ['E']);
    }

    return g;
  };

  const g = build();
  const same = (a: unknown[], b: unknown[]): boolean =>
    a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

  for (const [hn, hop] of [
    ['out(E)', () => out('E')],
    ['out()', () => out()],
    ['in(E)', () => in_('E')],
    ['both(E)', () => both('E')],
    ['out(E,F)', () => out('E', 'F')],
  ] as const) {
    for (const [rn, reducer] of [
      ['min', min],
      ['max', max],
    ] as const) {
      for (const [sn, head] of [
        ['V()', () => [V()]],
        ['V().out(E)', () => [V(), out('E')]],
      ] as const) {
        test(`${sn}.local(${hn}.values(w).${rn}()) and project().by(…)`, () => {
          const run = (t: ReturnType<typeof traversal>) => toArray(t, g);
          const fast = run(traversal(...head(), local(traversal(hop(), values('w'), reducer()))));
          const slow = run(
            traversal(...head(), local(traversal(hop(), identity(), values('w'), reducer()))),
          );

          expect(same(fast, slow)).toBe(true);

          const pf = run(
            traversal(...head(), project('a').by(traversal(hop(), values('w'), reducer()))),
          ) as { a?: unknown }[];
          const ps = run(
            traversal(
              ...head(),
              project('a').by(traversal(hop(), identity(), values('w'), reducer())),
            ),
          ) as { a?: unknown }[];

          expect(
            same(
              pf.map((r) => r.a),
              ps.map((r) => r.a),
            ),
          ).toBe(true);
        });
      }
    }
  }

  test('a number and a string in one neighbourhood RAISE on both routes (Q2)', () => {
    const mixed = build(true);
    const raise = /min\(\)\/max\(\) cannot compare across types \(got a number and a string\)/;

    for (const reducer of [min, max]) {
      expect(() =>
        toArray(traversal(V(), local(traversal(out('E'), values('w'), reducer()))), mixed),
      ).toThrow(raise);
      expect(() =>
        toArray(
          traversal(V(), local(traversal(out('E'), identity(), values('w'), reducer()))),
          mixed,
        ),
      ).toThrow(raise);
    }
  });
});
