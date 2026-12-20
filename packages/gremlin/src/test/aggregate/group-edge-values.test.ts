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
  groupChainCount,
  groupEdgeValues,
  memoizedSums,
} from '../../executor/aggregate/group-edge-values.js';
import { newContext } from '../../executor/runtime.js';
import {
  T,
  V,
  bothE,
  count,
  effectivePlan,
  group,
  hasLabel,
  identity,
  inE,
  max,
  mean,
  min,
  outE,
  out,
  in_,
  both,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

// `twoLabel` (item 3080): without the two-label edge, the slot-table count routes take every hop shape.
const build = (stringWeight: boolean, twoLabel = true): Graph => {
  const g = new Graph();

  for (const i of Array.from({ length: 30 }, (_, j) => (j * 11) % 30)) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    // Item 3062: the VERTICES carry a `w` in the edges' mix (sum-order-sensitive floats, a null, an absent key, and a
    // string in the second build), for the vertex-hop rows.
    if (i % 7 !== 3) {
      properties.w = i % 5 === 4 ? null : 0.1 * i + 1e15 * ((i % 3) - 1);
    }

    if (stringWeight && i === 13) {
      properties.w = 'x';
    }

    // Item 3478: `h`, small values that are integers except every fifth (a fraction, still far inside 2^53), with a
    // string at v13 in the second build: the memo must decline a fraction and a string on their OWN, not because a
    // 1e15-scale total left the safe range.
    properties.h = i % 5 === 3 ? i + 0.25 : i;

    if (stringWeight && i === 13) {
      properties.h = 'x';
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

  if (twoLabel) {
    edge(10, 14, ['E', 'F']);
  }

  return g;
};

type Step = ReturnType<typeof outE>;

const hops: [string, () => Step][] = [
  ['outE(E)', () => outE('E')],
  ['inE(E)', () => inE('E')],
  ['bothE(E)', () => bothE('E')],
  ['outE()', () => outE()],
  ['outE(E,F)', () => outE('E', 'F')],
  // Item 3062: VERTEX hops, reading the neighbour's `w`.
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

describe('group().by(key).by(<hop>.count()), a bare count of adjacent edges (item 3062)', () => {
  const g = build(false);

  for (const [hn, hop] of hops) {
    for (const [kn, head, key] of [
      ['V().by(k)', () => [V()], 'k'],
      ['V().hasLabel(Q).by(n)', () => [V(), hasLabel('Q')], 'n'],
    ] as const) {
      test(`${kn} ${hn}.count()`, () => {
        const fast = traversal(...head(), group().by(key).by(traversal(hop(), count())));
        const slow = traversal(
          ...head(),
          group()
            .by(key)
            .by(traversal(hop(), identity(), count())),
        );

        expect(groupEdgeValues(fast, new Graph(), {} as never)).toBeDefined();
        expect(entries(g, fast)).toEqual(entries(g, slow));
      });
    }
  }

  test('a bare hop under any OTHER reducer is not admitted (it would reduce elements, not values)', () => {
    expect(
      groupEdgeValues(
        traversal(
          V(),
          group()
            .by('k')
            .by(traversal(out('E'), sum())),
        ),
        new Graph(),
        {} as never,
      ),
    ).toBeUndefined();
  });
});

describe('item 3075: a vertex-hop min / max from the dense neighbour table keeps the iterator answer', () => {
  /*
   * The dense read reorders a vertex's neighbours, which is invisible to min / max EXCEPT between distinct values that
   * compare equal: `0` and `-0`. Each group here meets both, in both edge orders, so a dense path that took `-0` would
   * keep the wrong zero for one of them. Compared with `Object.is`, because an equality matcher may not separate them.
   */
  // `withString` puts a STRING among the numbers: min/max over a number and a string RAISES (owner ruling 2026-12-13,
  // Q2), so the signed-zero rows use numbers only and the mixed case is its own test below.
  const build = (withString = false): Graph => {
    const g = new Graph();
    const vals: unknown[] = [0, -0, 0, -0, 5, -3, null, withString ? 'x' : 9];

    for (let i = 0; i < 8; i += 1) {
      g.addVertex({ id: `n${i}`, labels: ['N'], properties: { n: vals[i] } });
    }

    for (let i = 0; i < 6; i += 1) {
      g.addVertex({ id: `s${i}`, labels: ['S'], properties: { k: i % 3 } });
    }

    let e = 0;
    const edge = (from: string, to: string, labels = ['E']): void => {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(from)!,
        to: g.getVertexById(to)!,
        labels,
        properties: {},
      });
    };

    // s0: 0 then -0; s1: -0 then 0; s2: numbers only (dense); s3: a string beside numbers; s4: null and 5; s5: none.
    edge('s0', 'n0');
    edge('s0', 'n1');
    edge('s1', 'n1');
    edge('s1', 'n0');
    edge('s2', 'n4');
    edge('s2', 'n5', ['E', 'F']);
    edge('s3', 'n7');
    edge('s3', 'n4');
    edge('s4', 'n6');
    edge('s4', 'n4');
    // s5: an F edge to 0 BEFORE an E edge to -0. An untyped `out()` iterates in insertion order (0 first), while the
    // slot table lists the E bucket first (-0 first), so this is where a reorder WOULD show.
    edge('s5', 'n0', ['F']);
    edge('s5', 'n1', ['E']);

    return g;
  };

  const g = build();

  for (const [rn, reducer] of [
    ['min', min],
    ['max', max],
  ] as const) {
    for (const [hn, hop] of [
      ['out(E)', () => out('E')],
      ['out()', () => out()],
      ['out(E,F)', () => out('E', 'F')],
    ] as const) {
      test(`group().by(k).by(${hn}.values(n).${rn}()) over s-vertices with signed zeros`, () => {
        const [fast] = toArray(
          traversal(
            V(),
            hasLabel('S'),
            group()
              .by('k')
              .by(traversal(hop(), values('n'), reducer())),
          ),
          g,
        ) as [Map<unknown, unknown>];
        const [slow] = toArray(
          traversal(
            V(),
            hasLabel('S'),
            group()
              .by('k')
              .by(traversal(hop(), identity(), values('n'), reducer())),
          ),
          g,
        ) as [Map<unknown, unknown>];

        expect([...fast.keys()]).toEqual([...slow.keys()]);

        for (const [k, v] of slow) {
          expect(Object.is(fast.get(k), v)).toBe(true);
        }
      });
    }
  }

  test('a group mixing a number and a string RAISES on both routes (Q2)', () => {
    const mixed = build(true);
    const raise = /cannot compare across types \(got a number and a string\)/;

    for (const reducer of [min, max]) {
      expect(() =>
        toArray(
          traversal(
            V(),
            hasLabel('S'),
            group()
              .by('k')
              .by(traversal(out(), values('n'), reducer())),
          ),
          mixed,
        ),
      ).toThrow(raise);
      expect(() =>
        toArray(
          traversal(
            V(),
            hasLabel('S'),
            group()
              .by('k')
              .by(traversal(out(), identity(), values('n'), reducer())),
          ),
          mixed,
        ),
      ).toThrow(raise);
    }
  });

  test('per-member: each s-vertex alone keeps the zero its iterator meets first', () => {
    for (const [hop, reducer] of [
      [() => out('E'), max],
      [() => out(), max],
      [() => out(), min],
    ] as const) {
      const [m] = toArray(
        traversal(
          V(),
          hasLabel('S'),
          group()
            .by(T.id)
            .by(traversal(hop(), values('n'), reducer())),
        ),
        g,
      ) as [Map<unknown, unknown>];
      const [o] = toArray(
        traversal(
          V(),
          hasLabel('S'),
          group()
            .by(T.id)
            .by(traversal(hop(), identity(), values('n'), reducer())),
        ),
        g,
      ) as [Map<unknown, unknown>];

      for (const id of ['s0', 's1', 's5']) {
        expect(Object.is(m.get(id), o.get(id))).toBe(true);
      }
    }
  });
});

describe('item 3080: group().by(key).by(<two or more vertex hops>.count()) from suffix walk counts', () => {
  const chains: [string, () => ReturnType<typeof out>[]][] = [
    // Item 3081: ONE hop too.
    ['out(E)', () => [out('E')]],
    ['both(E)', () => [both('E')]],
    ['in()', () => [in_()]],
    ['out(E).out(E)', () => [out('E'), out('E')]],
    ['out(E).in(E)', () => [out('E'), in_('E')]],
    ['both(E).both(E)', () => [both('E'), both('E')]],
    ['out(E).out(E).out(E)', () => [out('E'), out('E'), out('E')]],
    ['out().out()', () => [out(), out()]],
    ['out(E,F).in(F)', () => [out('E', 'F'), in_('F')]],
  ];

  for (const twoLabel of [false, true]) {
    const g = build(false, twoLabel);

    for (const [cn, chain] of chains) {
      for (const [kn, keyBy] of [
        ['k', () => group().by('k')],
        ['T.id', () => group().by(T.id)],
      ] as const) {
        for (const [hn, head] of [
          ['V()', () => [V()]],
          ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
        ] as const) {
          test(`${twoLabel ? '[two-label] ' : ''}${hn}.group().by(${kn}).by(${cn}.count())`, () => {
            const fast = traversal(...head(), keyBy().by(traversal(...chain(), count())));
            const slow = traversal(
              ...head(),
              keyBy().by(traversal(...chain(), identity(), count())),
            );
            const [f] = toArray(fast, g) as [Map<unknown, unknown>];
            const [o] = toArray(slow, g) as [Map<unknown, unknown>];

            expect([...f].map(([k, n]) => [String(k), n])).toEqual(
              [...o].map(([k, n]) => [String(k), n]),
            );

            if (!twoLabel) {
              expect(groupEdgeValues(effectivePlan(fast, g, false), g, newContext())).toBeDefined();
              // Item 3081: the SUFFIX COUNT answers, one hop included (the fold would answer one hop too).
              expect(
                groupChainCount(
                  traversal(...chain(), count()).steps,
                  { kind: 'key', key: 'k' },
                  { label: undefined, prefix: [] },
                  g,
                  newContext(),
                ),
              ).toBeDefined();
            }
          });
        }
      }
    }
  }
});

/**
 * Item 3477: the same folds after a PREFIX of vertex hops (`out().group()…`): the members are the vertices the prefix
 * reaches, with multiplicity, in generic emit order. The oracle is the file's own (`identity()` inside the value
 * traversal, which every rung refuses), compared entry by entry IN ORDER and bit for bit (the fixture's 1e15-scale
 * floats would show a reordered `sum`).
 */
describe('a group after a prefix of vertex hops (item 3477)', () => {
  type Mk = (o: boolean) => ReturnType<typeof traversal>;
  const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];
  const prefixes: [string, () => Step[], string | undefined][] = [
    ['out(E)', () => [out('E')], undefined],
    ['hasLabel(Q).in(E)', () => [in_('E')], 'Q'],
    ['both(E)', () => [both('E')], undefined],
    ['out(E).out(E)', () => [out('E'), out('E')], undefined],
  ];
  const values_: [string, Mk][] = [
    ['outE(E).values(w).sum()', (o) => traversal(outE('E'), ...gap(o), values('w'), sum())],
    ['out(E).values(w).mean()', (o) => traversal(out('E'), ...gap(o), values('w'), mean())],
    ['both(E).values(w).max()', (o) => traversal(both('E'), ...gap(o), values('w'), max())],
    ['out(E).count()', (o) => traversal(out('E'), ...gap(o), count())],
    ['out(E).out(E).count()', (o) => traversal(out('E'), out('E'), ...gap(o), count())],
  ];
  const entries = (rows: unknown[]): string =>
    JSON.stringify(rows.map((m) => [...(m as Map<unknown, unknown>).entries()]));

  for (const twoLabel of [true, false]) {
    const g = build(false, twoLabel);

    for (const [pName, prefix, label] of prefixes) {
      for (const [vName, value] of values_) {
        test(`${twoLabel ? '' : 'one-label '}${label === undefined ? '' : `hasLabel(${label}).`}${pName}.group().by(k).by(${vName})`, () => {
          const head = label === undefined ? [V()] : [V(), hasLabel(label)];
          const fast = traversal(...head, ...prefix(), group().by('k').by(value(false)));
          const slow = traversal(...head, ...prefix(), group().by('k').by(value(true)));

          expect(groupEdgeValues(fast, g, newContext())).toBeDefined();
          expect(groupEdgeValues(slow, g, newContext())).toBeUndefined();
          expect(entries(toArray(fast, g))).toBe(entries(toArray(slow, g)));
        });
      }
    }
  }

  test('declines: a non-hop step in the prefix', () => {
    const g = build(false);

    expect(
      groupEdgeValues(
        traversal(
          V(),
          out('E'),
          identity(),
          group()
            .by('k')
            .by(traversal(out('E'), count())),
        ),
        g,
        newContext(),
      ),
    ).toBeUndefined();
  });
});

/**
 * Item 3478: an INTEGER `sum` / `mean` after a hop prefix merges per-member partials (`memoizedSums`). The integer
 * property here is `k` (0..2, a stored null, an absent key); the float `w` rows above all FALL BACK, so the memo must be
 * seen answering these and declining those. Same oracle and in-order comparison as item 3477's block.
 */
describe('a memoized integer fold after a hop prefix (item 3478)', () => {
  const g = build(false);
  const entries = (rows: unknown[]): string =>
    JSON.stringify(rows.map((m) => [...(m as Map<unknown, unknown>).entries()]));
  const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];
  const prefixes: [string, () => Step[]][] = [
    ['out(E)', () => [out('E')]],
    ['both(E)', () => [both('E')]],
    ['out(E).in(E)', () => [out('E'), in_('E')]],
  ];
  const memoOf = (plan: ReturnType<typeof traversal>): boolean => {
    const last = plan.steps.at(-1) as unknown as { bys: { plan: { steps: never[] } }[] };
    const steps = plan.steps.slice(1, -1) as never[];
    const [, valueBy] = last.bys;
    const [hop, read, reduce] = valueBy.plan.steps as {
      kind: string;
      labels?: string[];
      keys?: string[];
    }[];
    const fold = {
      hop: { kind: hop.kind, labels: hop.labels ?? [] },
      valueKey: read.keys?.[0],
      reducer: reduce.kind,
    } as never;

    return (
      memoizedSums(fold, g, { label: undefined, prefix: steps }, (v) => v.properties.n) !==
      undefined
    );
  };

  // Item 3489: the VALUE hop too (`out` / `in` / `both`), so each side of the memo's bucket read runs.
  for (const [vName, vhop] of [
    ['out', () => out('E')],
    ['in', () => in_('E')],
    ['both', () => both('E')],
  ] as const) {
    for (const [pName, prefix] of prefixes) {
      for (const reducer of [sum, mean]) {
        for (const [key, exact] of [
          ['k', true],
          ['w', false],
          ['h', false],
        ] as const) {
          test(`${pName}.group().by(k).by(${vName}(E).values(${key}).${reducer.name}()) memo ${exact}`, () => {
            const fast = traversal(
              V(),
              ...prefix(),
              group()
                .by('k')
                .by(traversal(vhop(), values(key), reducer())),
            );
            const slow = traversal(
              V(),
              ...prefix(),
              group()
                .by('k')
                .by(traversal(vhop(), ...gap(true), values(key), reducer())),
            );

            expect(memoOf(fast)).toBe(exact);

            // Item 3735: the memo is not only built but USED — `groupEdgeValues` answers from it rather than handing
            // the plan to the generic `group`. Untracked `emitted` made every memoized plan fall back after item 3727,
            // and the direct `memoOf` call above could not see it.
            if (exact) {
              expect(groupEdgeValues(fast, g, newContext())).toBeDefined();
            }

            expect(entries(toArray(fast, g))).toBe(entries(toArray(slow, g)));
          });
        }
      }
    }
  }

  test('a string value falls back, and raises as the generic fold does (h: small values beside it)', () => {
    const odd = build(true);
    const run = (o: boolean): string => {
      try {
        return entries(
          toArray(
            traversal(
              V(),
              out('E'),
              group()
                .by('k')
                .by(traversal(out('E'), ...gap(o), values('h'), sum())),
            ),
            odd,
          ),
        );
      } catch (error) {
        return `throws ${String(error)}`;
      }
    };

    expect(run(true)).toStartWith('throws');
    expect(run(false)).toBe(run(true));
  });
});

/**
 * Item 3478: each exactness check ALONE. The fixture above cannot tell them apart (a fraction usually also makes a
 * non-integer total), so these tiny graphs each defeat exactly one: two halves that cancel inside one member (only the
 * per-value check sees them), a string beside an integer, and a bucket reaching 2^53 from two reaches of a member worth
 * 2^52 (only the bucket check sees that).
 */
/**
 * Item 3735: owner ruling Q1 (item 3727) on the memoized route. A group whose members reach NO value is dropped, one
 * whose members reach only stored nulls maps to `null`, and the memo answers both itself. Members (reached by `out(E)`
 * from `x`): `ma` (A) reaches h = 4; `mb` (B) reaches a stored null; `mc` (C) reaches a vertex without `h`; `md` (D)
 * has no out-edge at all.
 */
describe('the memoized fold tells an empty group from an all-null one (item 3735)', () => {
  const g = new Graph();
  const v = (id: string, props: Record<string, unknown>) =>
    g.addVertex({ id, labels: ['P'], properties: props });
  const x = v('x', {});
  const ma = v('ma', { k: 'A' });
  const mb = v('mb', { k: 'B' });
  const mc = v('mc', { k: 'C' });
  const md = v('md', { k: 'D' });
  const pa = v('pa', { h: 4 });
  const pb = v('pb', { h: null });
  const pc = v('pc', {});
  let n = 0;
  const e = (from: typeof x, to: typeof x): void => {
    g.addEdge({ id: `e${(n += 1)}`, labels: ['E'], from, to, properties: {} });
  };

  for (const m of [ma, mb, mc, md]) {
    e(x, m);
  }

  e(ma, pa);
  e(mb, pb);
  e(mc, pc);

  const sorted = (rows: unknown[]): string =>
    JSON.stringify(rows.map((m) => [...(m as Map<unknown, unknown>).entries()].sort()));

  for (const reducer of [sum, mean]) {
    test(`out(E).group().by(k).by(out(E).values(h).${reducer.name}()): A answers, B is null, C and D dropped`, () => {
      const fast = traversal(
        V(),
        out('E'),
        group()
          .by('k')
          .by(traversal(out('E'), values('h'), reducer())),
      );
      const slow = traversal(
        V(),
        out('E'),
        group()
          .by('k')
          .by(traversal(out('E'), identity(), values('h'), reducer())),
      );

      expect(groupEdgeValues(fast, g, newContext())).toBeDefined();
      expect(sorted(toArray(fast, g))).toBe(sorted(toArray(slow, g)));
      expect(sorted(toArray(fast, g))).toBe(
        JSON.stringify([
          [
            ['A', 4],
            ['B', null],
          ],
        ]),
      );
    });
  }
});

describe('the memoized fold declines each inexact case on its own (item 3478)', () => {
  const tiny = (values: unknown[], starts = 1): Graph => {
    const g = new Graph();
    const m = g.addVertex({ id: 'm', labels: ['P'], properties: { k: 1 } });

    for (let s = 0; s < starts; s += 1) {
      const a = g.addVertex({ id: `s${s}`, labels: ['P'], properties: {} });

      g.addEdge({ id: `sm${s}`, from: a, to: m, labels: ['E'], properties: {} });
    }

    values.forEach((h, i) => {
      const z = g.addVertex({ id: `z${i}`, labels: ['P'], properties: { h } });

      g.addEdge({ id: `mz${i}`, from: m, to: z, labels: ['E'], properties: {} });
    });

    return g;
  };
  const memo = (g: Graph): boolean =>
    memoizedSums(
      { hop: { kind: 'out', labels: ['E'] }, valueKey: 'h', reducer: 'sum' } as never,
      g,
      { label: undefined, prefix: [{ kind: 'out', labels: ['E'] }] },
      (v) => v.properties.k ?? NO_KEY,
    ) !== undefined;
  const NO_KEY = Symbol('absent');

  test('integers are taken (the control)', () => {
    expect(memo(tiny([1, 2, 3], 2))).toBe(true);
  });

  test('two halves summing to an integer decline', () => {
    expect(memo(tiny([0.5, 0.5]))).toBe(false);
  });

  test('a string beside an integer declines', () => {
    expect(memo(tiny(['x', 2]))).toBe(false);
  });

  test('a bucket reaching 2^53 declines', () => {
    expect(memo(tiny([2 ** 52], 2))).toBe(false);
  });

  test('a member rounding MID-SUM declines, though its end total is safe', () => {
    expect(memo(tiny([2 ** 52, 2 ** 52 + 1, -(2 ** 52)]))).toBe(false);
  });

  test('a bucket whose |values| pass 2^53 declines, though its signed total is small', () => {
    expect(memo(tiny([2 ** 52, -(2 ** 52)], 3))).toBe(false);
  });
});

/**
 * Item 3483: a `sum` / `mean` over a ONE-label vertex hop reads the dense slot tables (item 3075's read) once they are
 * warm (item 3141's second-ask policy), so each case is asked TWICE before it is compared. Same oracle and in-order,
 * bit-for-bit comparison as above: the fixture's vertex `w` mixes 1e15-scale floats, nulls and absent keys, so a
 * reordered or duplicated value would show.
 */
describe('the dense neighbour read for a sum / mean (item 3483)', () => {
  const entries = (rows: unknown[]): string =>
    JSON.stringify(rows.map((m) => [...(m as Map<unknown, unknown>).entries()]));
  const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];
  const outcome = (g: Graph, o: boolean, hop: () => Step, reducer: typeof sum): string => {
    try {
      return entries(
        toArray(
          traversal(
            V(),
            group()
              .by('k')
              .by(traversal(hop(), ...gap(o), values('w'), reducer())),
          ),
          g,
        ),
      );
    } catch (error) {
      return `throws ${String(error)}`;
    }
  };

  for (const [name, hop] of [
    ['out(E)', () => out('E')],
    ['in(E)', () => in_('E')],
    ['both(E)', () => both('E')],
    ['out(E, F) (two labels: stays on the iterator)', () => out('E', 'F')],
  ] as const) {
    for (const reducer of [sum, mean]) {
      test(`${name} ${reducer.name}`, () => {
        const g = build(false);

        outcome(g, false, hop, reducer);

        expect(outcome(g, false, hop, reducer)).toBe(outcome(g, true, hop, reducer));
      });
    }
  }

  test('a TWO-label edge onto a numeric value counts once (the multi-label tables list it twice)', () => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: { k: 1 } });
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: { w: 5 } });
    const c = g.addVertex({ id: 'c', labels: ['P'], properties: { w: 2 } });

    g.addEdge({ id: 'ab', from: a, to: b, labels: ['E', 'F'], properties: {} });
    g.addEdge({ id: 'ac', from: a, to: c, labels: ['E'], properties: {} });

    for (const reducer of [sum, mean]) {
      outcome(g, false, () => out('E', 'F'), reducer);

      expect(outcome(g, false, () => out('E', 'F'), reducer)).toBe(
        outcome(g, true, () => out('E', 'F'), reducer),
      );
    }
  });

  test('a string value falls back to the iterator and raises as the generic fold does', () => {
    const g = build(true);

    outcome(g, false, () => out('E'), sum);

    const want = outcome(g, true, () => out('E'), sum);

    expect(want).toStartWith('throws');
    expect(outcome(g, false, () => out('E'), sum)).toBe(want);
  });
});
