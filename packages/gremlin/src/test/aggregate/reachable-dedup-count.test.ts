import { describe, expect, test } from 'bun:test';

/**
 * Item 2964: `V()[.hasLabel].<hops or unions of single hops>.dedup().count()` from a reachable set.
 *
 * ORACLE: the same traversal with an `identity()` before the `dedup()`, which the shape refuses, so the generic
 * pipeline runs.
 */
import { Graph } from '@lenke/core';

import { reachableDedupCount } from '../../executor/aggregate/reachable-dedup-count.js';
import { vertexGateOf } from '../../executor/aggregate/walk-count-reduce.js';
import {
  Scope,
  V,
  both,
  count,
  dedupe,
  eq,
  gt,
  has,
  hasLabel,
  hasNot,
  identity,
  in_ as inV,
  lt,
  out,
  toArray,
  traversal,
  union,
  valueMap,
  values,
  where,
  not,
  outE,
  inE,
  bothE,
} from '../../index.js';

const ABSENT = Symbol('absent');
const K_VALUES: readonly unknown[] = [
  1,
  2,
  1,
  null,
  ABSENT,
  0,
  -0,
  Number.NaN,
  'a',
  'a',
  [1, 2],
  [1, 2],
  3,
];

const build = (twoLabelEdge: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    // Item 3346: `k` repeats, and carries a stored null, an absent key, 0 / -0, NaN, strings and equal lists.
    const k = K_VALUES[i % K_VALUES.length];

    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: k === ABSENT ? { n: i } : { n: i, k },
    });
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

  // Vertices 24-29 are isolated; sparse enough that the reachable sets are proper subsets.
  for (let i = 0; i < 24; i += 2) {
    edge(i, (i * 5 + 3) % 24, ['E']);
    edge(i + 1, (i * 3 + 7) % 24, ['F']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  if (twoLabelEdge) {
    edge(10, 11, ['E', 'F']);
  }

  return g;
};

describe('a reachable set answers <hops>.dedup().count() (item 2964)', () => {
  const chains = [
    ['union(out, in)', () => [union(traversal(out('E')), traversal(inV('E')))]],
    ['union(out(E), out(F))', () => [union(traversal(out('E')), traversal(out('F')))]],
    ['union(both, out) overlapping', () => [union(traversal(both('E')), traversal(out('E')))]],
    ['out x3', () => [out('E'), out('E'), out('E')]],
    ['both x2', () => [both('E'), both('E')]],
    ['union then out', () => [union(traversal(out('E')), traversal(inV('F'))), out()]],
    ['unlabeled out.in', () => [out(), inV()]],
    // Item 3340: vertex GATES after a segment mask that level's frontier.
    ['out.has(n, lt(15)).in', () => [out('E'), has('n', lt(15)), inV('E')]],
    ['out.hasLabel(Q).out', () => [out('E'), hasLabel('Q'), out()]],
    [
      'both.hasNot(z).has(n, gt(4)).both',
      () => [both('E'), hasNot('z'), has('n', gt(4)), both('E')],
    ],
    ['out.out.has(n, lt(20)) (gate at the end)', () => [out(), out(), has('n', lt(20))]],
    ['union then has', () => [union(traversal(out('E')), traversal(inV('F'))), has('n', gt(10))]],
  ] as const;

  for (const twoLabel of [false, true]) {
    const g = build(twoLabel);

    for (const [name, chain] of chains) {
      for (const label of [undefined, 'Q']) {
        test(`${twoLabel ? '(two-label edge) ' : ''}${label === undefined ? '' : `hasLabel(${label}) `}${name}.dedup().count()`, () => {
          const head = label === undefined ? [V()] : [V(), hasLabel(label)];
          const fused = traversal(...head, ...chain(), dedupe(), count());
          const generic = traversal(...head, ...chain(), identity(), dedupe(), count());
          const got = reachableDedupCount(fused, g);

          expect(got).not.toBeUndefined();
          expect(got).toEqual(toArray(generic, g));
        });
      }
    }
  }

  // Item 3346: `values(k).dedup().count()` — the distinct values over the reached set.
  for (const twoLabel of [false, true]) {
    const g = build(twoLabel);

    for (const [name, chain] of chains) {
      for (const label of [undefined, 'Q']) {
        test(`${twoLabel ? '(two-label edge) ' : ''}${label === undefined ? '' : `hasLabel(${label}) `}${name}.values(k).dedup().count()`, () => {
          const head = label === undefined ? [V()] : [V(), hasLabel(label)];
          const fused = traversal(...head, ...chain(), values('k'), dedupe(), count());
          const generic = traversal(
            ...head,
            ...chain(),
            values('k'),
            identity(),
            dedupe(),
            count(),
          );
          const got = reachableDedupCount(fused, g);

          expect(got).not.toBeUndefined();
          expect(got).toEqual(toArray(generic, g));
        });
      }
    }
  }

  test('item 3346 not vacuous: the distinct-value count is below both the reached-set size and the walk count', () => {
    const g = build(false);
    const [values_] = toArray(
      traversal(V(), both('E'), values('k'), dedupe(), count()),
      g,
    ) as number[];
    const [reached] = toArray(traversal(V(), both('E'), dedupe(), count()), g) as number[];
    const [walks] = toArray(traversal(V(), both('E'), values('k'), count()), g) as number[];

    expect(values_).toBeGreaterThan(3);
    expect(values_).toBeLessThan(reached);
    expect(values_).toBeLessThan(walks);
  });

  test('item 3346 declines: two keys, a values with no hop', () => {
    const g = build(false);

    for (const [i, plan] of [
      traversal(V(), out('E'), values('k', 'n'), dedupe(), count()),
      traversal(V(), values('k'), dedupe(), count()),
    ].entries()) {
      expect(`${i} ${reachableDedupCount(plan, g) === undefined}`).toBe(`${i} true`);
    }
  });

  test('not vacuous: the reachable set is a proper, non-empty subset, and dedup changes the count', () => {
    const g = build(false);
    const [distinct] = toArray(
      traversal(V(), both('E'), both('E'), dedupe(), count()),
      g,
    ) as number[];
    const [walks] = toArray(traversal(V(), both('E'), both('E'), count()), g) as number[];

    expect(distinct).toBeGreaterThan(0);
    expect(distinct).toBeLessThan(30);
    expect(distinct).not.toBe(walks);
  });

  // Item 3375: a gate BEFORE the first segment is a START gate now (item 3340 declined it), unless an index seeks it.
  for (const [name, head] of [
    ['has(n, lt(10))', () => [V(), has('n', lt(10))]],
    ['hasLabel(Q).has(n, gt(5))', () => [V(), hasLabel('Q'), has('n', gt(5))]],
    ['hasNot(z).hasLabel(Q)', () => [V(), hasNot('z'), hasLabel('Q')]],
  ] as const) {
    test(`item 3375: start gate ${name}.out.in.dedup().count() and values(k)`, () => {
      const g = build(false);
      const fused = traversal(...head(), out('E'), inV('E'), dedupe(), count());
      const generic = traversal(...head(), out('E'), inV('E'), identity(), dedupe(), count());

      expect(reachableDedupCount(fused, g)).not.toBeUndefined();
      expect(reachableDedupCount(fused, g)).toEqual(toArray(generic, g));

      const keyed = traversal(...head(), out('E'), values('k'), dedupe(), count());

      expect(reachableDedupCount(keyed, g)).toEqual(
        toArray(traversal(...head(), out('E'), values('k'), identity(), dedupe(), count()), g),
      );
    });
  }

  test('item 3375: an INDEXED start gate declines (the generic path seeks it); the gate is not vacuous', () => {
    const g = build(false);
    const plan = traversal(V(), has('n', eq(4)), out('E'), dedupe(), count());

    expect(reachableDedupCount(plan, g)).toBeDefined();
    expect(reachableDedupCount(plan, g)).not.toEqual(
      reachableDedupCount(traversal(V(), out('E'), dedupe(), count()), g),
    );
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['n'] });
    expect(reachableDedupCount(plan, g)).toBeUndefined();
  });

  test('declines: a keyed dedup, a two-step union branch, a local count, V(id), no hop', () => {
    const g = build(false);

    for (const [i, plan] of [
      traversal(V(), out('E'), dedupe().by('n'), count()),
      traversal(V(), union(traversal(out('E'), out('E')), traversal(inV('E'))), dedupe(), count()),
      traversal(V(), out('E'), dedupe(), count(Scope.local)),
      traversal(V('v1'), out('E'), dedupe(), count()),
      traversal(V(), dedupe(), count()),
    ].entries()) {
      expect(`${i} ${reachableDedupCount(plan, g) === undefined}`).toBe(`${i} true`);
    }
  });
});

describe('item 3504: <hops>[.dedup()].valueMap(…).dedup().count() counts DISTINCT MAPS over the reached set', () => {
  // `k` carries NaN AND a stored null: as MAPS `{k: NaN}` and `{k: null}` dedupe together, as plain values they do not,
  // which is why the count is NOT "distinct values + 1" (item 3302's note).
  const mk = (head: unknown[], o: boolean): ReturnType<typeof traversal> =>
    traversal(
      V(),
      ...(head as never[]),
      ...((o ? [identity()] : []) as never[]),
      dedupe(),
      count(),
    );

  for (const twoLabelEdge of [false, true]) {
    const g = build(twoLabelEdge);

    for (const [name, head] of [
      ['out().valueMap(k)', [out('E'), valueMap('k')]],
      [
        "out().dedup().valueMap(k) (item 3302's normalized form)",
        [out('E'), dedupe(), valueMap('k')],
      ],
      [
        'hasLabel(Q).out().in().valueMap(k, n)',
        [hasLabel('Q'), out('E'), inV('E'), valueMap('k', 'n')],
      ],
      ['out().valueMap(true, k) (tokens)', [out('E'), valueMap(true, 'k')]],
      ['both().valueMap() (every key)', [both('E'), valueMap()]],
    ] as const) {
      test(`${name}${twoLabelEdge ? ' [two-label edge]' : ''}`, () => {
        expect(reachableDedupCount(mk([...head], false), g)).toBeDefined();
        expect(reachableDedupCount(mk([...head], true), g)).toBeUndefined();
        expect(toArray(mk([...head], false), g)).toEqual(toArray(mk([...head], true), g));
      });
    }
  }

  test('not vacuous: the map count differs from the distinct values plus one (NaN and null merge as maps)', () => {
    const g = build(false);
    const maps = toArray(mk([out('E'), valueMap('k')], false), g)[0] as number;
    const vals = toArray(
      traversal(V(), out('E'), values('k'), identity(), dedupe(), count()),
      g,
    )[0] as number;

    expect(maps).toBeGreaterThan(1);
    expect(maps).not.toBe(vals + 1);
  });

  test('declines: a keyed dedup between hops', () => {
    const g = build(false);

    expect(
      reachableDedupCount(
        traversal(V(), out('E'), dedupe().by('k'), valueMap('k'), dedupe(), count()),
        g,
      ),
    ).toBeUndefined();
  });
});

describe('item 3505: a union branch may be a vertex GATE (census X17 `union(where(outE()), out())`)', () => {
  const mk = (head: unknown[], o: boolean): ReturnType<typeof traversal> =>
    traversal(
      V(),
      ...(head as never[]),
      ...((o ? [identity()] : []) as never[]),
      dedupe(),
      count(),
    );

  for (const twoLabelEdge of [false, true]) {
    const g = build(twoLabelEdge);

    for (const [name, head] of [
      [
        'union(where(outE()), out())',
        [union(traversal(where(traversal(outE()))), traversal(out()))],
      ],
      [
        'hasLabel(Q).union(where(inE(E)), out(E))',
        [hasLabel('Q'), union(traversal(where(traversal(inE('E')))), traversal(out('E')))],
      ],
      ['out().union(has(k), in())', [out('E'), union(traversal(has('k')), traversal(inV()))]],
      [
        'union(not(bothE(E)), out(E)).out()',
        [union(traversal(not(traversal(bothE('E')))), traversal(out('E'))), out()],
      ],
    ] as const) {
      test(`${name}${twoLabelEdge ? ' [two-label edge]' : ''}`, () => {
        expect(reachableDedupCount(mk([...head], false), g)).toBeDefined();
        expect(reachableDedupCount(mk([...head], true), g)).toBeUndefined();

        const want = toArray(mk([...head], true), g);

        expect(want[0]).toBeGreaterThan(0);
        expect(toArray(mk([...head], false), g)).toEqual(want);
      });
    }
  }

  test('the gate branch is not vacuous: dropping it changes the count', () => {
    const g = build(false);

    expect(
      toArray(mk([union(traversal(where(traversal(outE()))), traversal(out()))], false), g),
    ).not.toEqual(toArray(mk([out()], false), g));
  });

  test('declines: an edge step with something after it in the where, a two-step branch', () => {
    const g = build(false);

    for (const head of [
      [union(traversal(where(traversal(outE(), has('w')))), traversal(out()))],
      [union(traversal(has('k'), out()), traversal(out()))],
    ]) {
      expect(reachableDedupCount(mk(head, false), g)).toBeUndefined();
    }
  });
});

describe('item 3505: `where(<edge step>)` is the existence of an adjacent edge of that type and side', () => {
  // `in1` has only an IN edge, `f` only an F edge, `none` no edge, `out1` an E out edge.
  const g = new Graph();

  for (const id of ['in1', 'f', 'none', 'out1', 'sink']) {
    g.addVertex({ id, labels: ['P'], properties: {} });
  }

  g.addEdge({
    id: 'e1',
    from: g.getVertexById('out1')!,
    to: g.getVertexById('in1')!,
    labels: ['E'],
    properties: {},
  });
  g.addEdge({
    id: 'e2',
    from: g.getVertexById('f')!,
    to: g.getVertexById('sink')!,
    labels: ['F'],
    properties: {},
  });

  const holds = (edgeStep: unknown): string[] => {
    const gate = vertexGateOf(traversal(where(traversal(edgeStep as never))).steps[0]);

    return ['in1', 'f', 'none', 'out1', 'sink'].filter(
      (id) => gate?.(g.getVertexById(id)!) === true,
    );
  };

  test('outE(E), inE(E), bothE(E) and an untyped outE()', () => {
    expect(holds(outE('E'))).toEqual(['out1']);
    expect(holds(inE('E'))).toEqual(['in1']);
    expect(holds(bothE('E'))).toEqual(['in1', 'out1']);
    expect(holds(outE())).toEqual(['f', 'out1']);
  });
});

// Item 3585: `setSize` sums the reached mask by index; the LAST slot (the last vertex inserted) must count. No test above
// reached it, so a loop stopping one short survived.
describe('the reached set counts its last slot (item 3585)', () => {
  test('the last-inserted vertex, reached, is counted', () => {
    const g = new Graph();

    for (let i = 0; i < 5; i += 1) {
      g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
    }

    g.addEdge({
      id: 'e0',
      from: g.getVertexById('v0')!,
      to: g.getVertexById('v4')!,
      labels: ['E'],
      properties: {},
    });
    g.addEdge({
      id: 'e1',
      from: g.getVertexById('v1')!,
      to: g.getVertexById('v4')!,
      labels: ['E'],
      properties: {},
    });
    g.addEdge({
      id: 'e2',
      from: g.getVertexById('v2')!,
      to: g.getVertexById('v3')!,
      labels: ['E'],
      properties: {},
    });

    const fast = traversal(V(), out('E'), dedupe(), count());
    const slow = traversal(V(), out('E'), identity(), dedupe(), count());

    for (let rep = 0; rep < 3; rep += 1) {
      expect(JSON.stringify(toArray(fast, g))).toBe(JSON.stringify(toArray(slow, g)));
    }

    expect(toArray(fast, g)).toEqual([2]);

    // The rung itself, asked twice (its tables are built on a second ask): it must answer, and count v4.
    void reachableDedupCount(fast, g);
    expect(reachableDedupCount(fast, g)).toEqual([2]);
  });
});
