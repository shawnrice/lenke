/**
 * Item 2902 — `… values(k).order().limit(n)` over a projected walk takes a bounded top-K over the walk's
 * cursor. The planner emits that shape as `[order{cap: n}, take{n}]`.
 *
 * The oracle is the same query with `fold().unfold()` inserted before the `order`: that residual is not
 * claimed by any fused rung, so the generic capped `order` answers it. Compared POSITIONALLY through JSON,
 * over a fixture whose values span `compareTotal`'s type ranks (numbers, strings, booleans, null, lists),
 * in both directions, at several caps, and across cursor chunks.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { fusableProjectedTopK } from '../../executor/aggregation.js';
import { CURSOR_CHUNK } from '../../executor/routes/walk-cursor.js';
import { V, limit, order, out, toArray, traversal, values, identity } from '../../index.js';

const mixed = (i: number): unknown => {
  switch (i % 9) {
    case 0:
      return i % 31;
    case 1:
      return `s${i % 17}`;
    case 2:
      return i % 2 === 0;
    case 3:
      return null;
    case 4:
      return [i % 3, 1];
    case 5:
      return -(i % 13) - 0.5;
    default:
      return i % 23;
  }
};

const build = (m: number, fan: readonly number[]): Graph => {
  const g = new Graph();

  for (let i = 0; i < m; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['T'], properties: { k: mixed(i), n: i } });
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

const small = build(60, [1, 2]);
const large = build(300, [1, 2, 3, 4]);
const hops = (n: number) => Array.from({ length: n }, () => out('E'));

const both = (
  g: Graph,
  depth: number,
  key: string,
  ord: ReturnType<typeof order>,
  n: number,
): [string, string] => [
  JSON.stringify(toArray(traversal(V(), ...hops(depth), values(key), ord, limit(n)), g)),
  JSON.stringify(
    toArray(traversal(V(), ...hops(depth), values(key), identity(), ord, limit(n)), g),
  ),
];

describe('projected top-K (item 2902)', () => {
  for (const depth of [1, 2, 3]) {
    for (const n of [0, 1, 5, 40, 10_000]) {
      for (const desc of [false, true]) {
        test(`${depth} hop(s), limit ${n}, ${desc ? 'desc' : 'asc'}, mixed types: equals the generic order`, () => {
          const [fused, generic] = both(small, depth, 'k', order({ desc }), n);

          expect(fused).toBe(generic);
        });
      }
    }
  }

  test('across cursor chunks: 3 hops over 19,200 values, asc and desc', () => {
    expect(300 * 64).toBeGreaterThan(CURSOR_CHUNK * 4);

    for (const desc of [false, true]) {
      for (const n of [5, 300]) {
        const [fused, generic] = both(large, 3, 'n', order({ desc }), n);

        expect(fused).toBe(generic);
        expect(JSON.parse(fused)).toHaveLength(n);
      }
    }
  });

  test('THE GATE', () => {
    const vals = { kind: 'values', keys: ['k'] } as never;

    expect(fusableProjectedTopK([{ kind: 'order', cap: 5 }] as never, vals)).toStrictEqual({
      desc: false,
      cap: 5,
    });
    expect(
      fusableProjectedTopK(
        [
          { kind: 'order', cap: 5 },
          { kind: 'take', n: 3 },
        ] as never,
        vals,
      ),
    ).toStrictEqual({ desc: false, cap: 3 });
    // Item 3682: a page then ONE bare reducer is admitted, the reducer carried as `tail` (see
    // `top-k-page-reducer.test.ts` for its answers against the generic path).
    expect(
      fusableProjectedTopK(
        [{ kind: 'order', cap: 5 }, { kind: 'take', n: 5 }, { kind: 'count' }] as never,
        vals,
      ),
    ).toStrictEqual({ desc: false, cap: 5, tail: { kind: 'count' } });
    // Uncapped is `fusableProjectedOrder`'s; a local take, a non-reducer third step, a reducer with no page step, or
    // a non-values source decline.
    expect(fusableProjectedTopK([{ kind: 'order' }] as never, vals)).toBeUndefined();
    expect(
      fusableProjectedTopK(
        [
          { kind: 'order', cap: 5 },
          { kind: 'take', n: 5, scope: 'local' },
        ] as never,
        vals,
      ),
    ).toBeUndefined();
    expect(
      fusableProjectedTopK(
        [{ kind: 'order', cap: 5 }, { kind: 'take', n: 5 }, { kind: 'dedupe' }] as never,
        vals,
      ),
    ).toBeUndefined();
    expect(
      fusableProjectedTopK([{ kind: 'order', cap: 5 }, { kind: 'count' }] as never, vals),
    ).toBeUndefined();
    expect(
      fusableProjectedTopK([{ kind: 'order', cap: 5 }] as never, { kind: 'out' } as never),
    ).toBeUndefined();
  });
});
