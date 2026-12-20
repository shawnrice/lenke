/**
 * Item 3073 — `V()[.hasLabel(L)].<vertex hops>.order().by(k[, Order.desc]).limit(n)` from walk weights. ORACLE: an
 * `identity()` before the `order`, which no rung takes. A page of elements is compared as its KEY SEQUENCE (positional)
 * plus the MULTISET of its vertex ids: the order inside an equal-key group is unspecified (the 2026-11-22 contract), its
 * content is not. Fixtures: unique keys, low-cardinality keys (ties everywhere), and mixed keys (null, strings, a
 * missing key, `-0` beside `0`), with a self-loop, parallel edges and a two-label edge.
 */
import { describe, expect, test } from 'bun:test';

import { Graph, type Vertex } from '@lenke/core';

import { weightedElementTopK } from '../../executor/order/weighted-element-top-k.js';
import {
  V,
  Order,
  both,
  effectivePlan,
  hasLabel,
  identity,
  in_,
  limit,
  order,
  out,
  range,
  run,
  toArray,
  traversal,
  values,
} from '../../index.js';

type Mode = 'unique' | 'ties' | 'mixed';

const keyOf = (mode: Mode, i: number): unknown => {
  if (mode === 'unique') {
    return (i * 37) % 101;
  }

  if (mode === 'ties') {
    return i % 4;
  }

  return [null, 'b', 3, -0, 0, 'a', 2.5, undefined][i % 8];
};

const build = (mode: Mode): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const k = keyOf(mode, i);

    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      // Item 3079: `m`, a second LOW-cardinality key, missing on every 7th vertex (a missing key drops the vertex).
      properties: {
        ...(k === undefined ? {} : { n: k }),
        ...(i % 7 === 5 ? {} : { m: i % 3 }),
      },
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

  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 30, ['E']);
    edge(i, (i * i + 5) % 30, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);

  return g;
};

const page = (g: Graph, t: ReturnType<typeof traversal>): unknown => {
  try {
    const rows = toArray(t, g) as Vertex[];

    return {
      // `-0` and `0` are ONE equal-key group under `compareTotal`, so their interleaving is unspecified; which
      // vertices made the page is pinned by `ids`.
      keys: rows.map((v) => (v.properties.n === 0 ? 0 : v.properties.n)),
      ids: rows.map((v) => v.id).sort(),
    };
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

const hops: [string, () => unknown[]][] = [
  ['out(E)', () => [out('E')]],
  ['in(E)', () => [in_('E')]],
  ['both(E)', () => [both('E')]],
  ['out()', () => [out()]],
  ['out(E,F)', () => [out('E', 'F')]],
  ['out(E).out(E)', () => [out('E'), out('E')]],
  ['in(E).both(E)', () => [in_('E'), both('E')]],
];

describe('order().by(k).limit(n) over a hop chain from walk weights (item 3073)', () => {
  for (const mode of ['unique', 'ties', 'mixed'] as const) {
    const g = build(mode);

    for (const [hn, hop] of hops) {
      for (const [hd, head] of [
        ['V()', () => [V()]],
        ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
      ] as const) {
        for (const desc of [false, true]) {
          for (const n of [1, 3, 7, 200]) {
            const by = () => (desc ? order().by('n', Order.desc) : order().by('n'));

            test(`[${mode}] ${hd}.${hn}.order().by(n${desc ? ', desc' : ''}).limit(${n})`, () => {
              const fast = traversal(...head(), ...(hop() as never[]), by(), limit(n));
              const slow = traversal(...head(), ...(hop() as never[]), identity(), by(), limit(n));

              expect(page(g, fast)).toStrictEqual(page(g, slow));
            });
          }
        }
      }
    }
  }

  test('THE ROUTE: taken on unique keys, declined where the cap cuts a tie, and on the declined shapes', () => {
    const route = (g: Graph, t: ReturnType<typeof traversal>) =>
      weightedElementTopK(effectivePlan(t, g, false), g, false, run);
    const unique = build('unique');
    const ties = build('ties');

    expect(
      route(unique, traversal(V(), out('E'), out('E'), order().by('n'), limit(5))),
    ).toHaveLength(5);
    // `ties` has keys 0..3 over 30 vertices: a cap of 1 cuts the key-0 group, which has several distinct vertices.
    // Item 3074 ANSWERS it from the prefix's own arrival order — the vertex the generic order keeps.
    const cut = traversal(V(), out('E'), order().by('n'), limit(3));
    const generic = toArray(traversal(V(), out('E'), identity(), order().by('n'), limit(3)), ties);

    const ids = (rows: unknown) => (rows as Vertex[]).map((v) => v.id);

    // Ids, not vertices: `toStrictEqual` calls any two vertices equal.
    expect(ids(route(ties, cut))).toStrictEqual(ids(generic));
    // A cap past every walk cuts nothing.
    expect(route(ties, traversal(V(), out('E'), order().by('n'), limit(1000)))).toBeDefined();
    // Declined shapes: no hop, and a non-key by.
    expect(route(unique, traversal(V(), order().by('n'), limit(5)))).toBeUndefined();
    expect(
      route(unique, traversal(V(), out('E'), order().by(traversal(out('E'))), limit(5))),
    ).toBeUndefined();
  });
});

describe('several key bys (item 3079)', () => {
  const orders: [string, () => ReturnType<typeof order>][] = [
    ['by(m).by(n)', () => order().by('m').by('n')],
    ['by(m, desc).by(n)', () => order().by('m', Order.desc).by('n')],
    ['by(n, desc).by(m)', () => order().by('n', Order.desc).by('m')],
    ['by(m).by(n, desc)', () => order().by('m').by('n', Order.desc)],
  ];
  const keysPage = (g: Graph, t: ReturnType<typeof traversal>): unknown => {
    try {
      const rows = toArray(t, g) as Vertex[];
      const norm = (x: unknown) => (x === 0 ? 0 : x);

      return {
        keys: rows.map((v) => [norm(v.properties.m), norm(v.properties.n)]),
        ids: rows.map((v) => v.id).sort(),
      };
    } catch (error) {
      return `raised: ${String(error)}`;
    }
  };

  for (const mode of ['unique', 'ties', 'mixed'] as const) {
    const g = build(mode);

    for (const [hn, hop] of hops.slice(0, 6)) {
      for (const [on, ord] of orders) {
        for (const n of [1, 4, 200]) {
          test(`[${mode}] V().${hn}.order().${on}.limit(${n})`, () => {
            const fast = traversal(V(), ...(hop() as never[]), ord(), limit(n));
            const slow = traversal(V(), ...(hop() as never[]), identity(), ord(), limit(n));

            expect(keysPage(g, fast)).toStrictEqual(keysPage(g, slow));
          });
        }
      }
    }
  }

  test('THE ROUTE: two key bys are taken', () => {
    const g = build('unique');

    expect(
      weightedElementTopK(
        effectivePlan(traversal(V(), out('E'), order().by('m').by('n'), limit(5)), g, false),
        g,
        false,
        run,
      ),
    ).toHaveLength(5);
  });
});

describe('a values(k) tail after the page (item 3512)', () => {
  const orders: [string, () => ReturnType<typeof order>][] = [
    ['by(m).by(n)', () => order().by('m').by('n')],
    ['by(n, desc)', () => order().by('n', Order.desc)],
  ];

  for (const mode of ['unique', 'ties', 'mixed'] as const) {
    const g = build(mode);

    for (const [hn, hop] of hops.slice(0, 6)) {
      for (const [on, ord] of orders) {
        for (const key of ['n', 'm', 'absent']) {
          for (const n of [1, 4, 200]) {
            test(`[${mode}] V().${hn}.order().${on}.limit(${n}).values(${key})`, () => {
              const fast = traversal(V(), ...(hop() as never[]), ord(), limit(n), values(key));
              const slow = traversal(
                V(),
                ...(hop() as never[]),
                identity(),
                ord(),
                limit(n),
                values(key),
              );

              const got = toArray(fast, g).map((x) => JSON.stringify(x));
              const want = toArray(slow, g).map((x) => JSON.stringify(x));

              // Positional only for a SORT key: rows tied on the sort keys come in unspecified order, which a
              // non-key projection shows (CLAUDE.md, cross-engine identity is content).
              if (on.includes(`(${key}`)) {
                expect(got).toEqual(want);
              } else {
                expect(got.toSorted()).toEqual(want.toSorted());
              }

              // The tail maps the route's OWN page, positionally.
              const page = toArray(
                traversal(V(), ...(hop() as never[]), ord(), limit(n)),
                g,
              ) as Vertex[];

              expect(got).toEqual(
                page
                  .filter((v) => key in v.properties)
                  .map((v) => JSON.stringify(v.properties[key])),
              );
            });
          }
        }
      }
    }
  }

  test('a TWO-key values tail is not the first key alone', () => {
    const g = build('mixed');
    const fast = traversal(V(), out('E'), order().by('m').by('n'), limit(6), values('n', 'm'));
    const slow = traversal(
      V(),
      out('E'),
      identity(),
      order().by('m').by('n'),
      limit(6),
      values('n', 'm'),
    );
    const rows = (t: ReturnType<typeof traversal>) =>
      toArray(t, g)
        .map((x) => JSON.stringify(x))
        .toSorted();

    expect(rows(fast)).toEqual(rows(slow));
  });

  test('THE ROUTE: a values tail is taken, and a vertex without the key yields nothing', () => {
    const g = build('unique');
    const plan = (key: string) =>
      effectivePlan(
        traversal(V(), out('E'), order().by('m').by('n'), limit(5), values(key)),
        g,
        false,
      );

    expect(weightedElementTopK(plan('n'), g, false, run)).toHaveLength(5);
    expect(weightedElementTopK(plan('absent'), g, false, run)).toEqual([]);
  });
});

describe('range(a, b) pages (item 3086)', () => {
  for (const mode of ['unique', 'ties', 'mixed'] as const) {
    const g = build(mode);

    for (const [hn, hop] of hops.slice(0, 6)) {
      for (const desc of [false, true]) {
        for (const [a, b] of [
          [0, 3],
          [2, 5],
          [5, 15],
          [1, 200],
          [7, 7],
        ] as const) {
          const by = () => (desc ? order().by('n', Order.desc) : order().by('n'));

          test(`[${mode}] V().${hn}.order().by(n${desc ? ', desc' : ''}).range(${a}, ${b})`, () => {
            const fast = traversal(V(), ...(hop() as never[]), by(), range(a, b));
            const slow = traversal(V(), ...(hop() as never[]), identity(), by(), range(a, b));

            expect(page(g, fast)).toStrictEqual(page(g, slow));
          });
        }
      }
    }
  }

  test('THE ROUTE: a range page is taken, and agrees with the generic page by ids IN ORDER', () => {
    const g = build('ties');
    const t = traversal(V(), out('E'), out('E'), order().by('n'), range(3, 9));
    const ids = (rows: unknown) => (rows as Vertex[]).map((v) => v.id);
    const routed = weightedElementTopK(effectivePlan(t, g, false), g, false, run);

    expect(routed).toBeDefined();
    expect(ids(routed)).toStrictEqual(
      ids(toArray(traversal(V(), out('E'), out('E'), identity(), order().by('n'), range(3, 9)), g)),
    );
  });
});
