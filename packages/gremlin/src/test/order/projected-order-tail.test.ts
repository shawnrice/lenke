/**
 * Item 2914 — `… values(k).order().tail(n)` over a projected walk is a bounded selection: the `n` GREATEST
 * under the order, where among EQUAL keys the LATER arrival wins (a stable sort puts it later, and `tail`
 * keeps the end), returned ascending with ties in walk order.
 *
 * TIES ARE ONLY OBSERVABLE BETWEEN VALUES THAT COMPARE EQUAL YET DIFFER, so the fixture carries `0` and
 * `-0` (equal under the total order, distinguishable by `Object.is`). Every comparison is ELEMENT-WISE
 * WITH `Object.is` against the generic path, which `fold().unfold()` before the `order` forces: a fusion
 * keeping the EARLIER of two tied values, or emitting ties in the wrong order, fails here and nowhere
 * else.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { fusableProjectedOrderTail } from '../../executor/aggregation.js';
import { CURSOR_CHUNK } from '../../executor/routes/walk-cursor.js';
import { V, order, out, tail, toArray, traversal, values, identity } from '../../index.js';

const VALS: readonly unknown[] = [0, -0, 3, -0, 0, 'a', 3, null, 7, -0, 0, 7, 'b', [1, 2]];

const build = (m: number, fan: readonly number[], value: (i: number) => unknown): Graph => {
  const g = new Graph();

  for (let i = 0; i < m; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['T'], properties: { k: value(i) } });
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

const small = build(70, [1, 2], (i) => VALS[i % VALS.length]);
const hops = (k: number) => Array.from({ length: k }, () => out('E'));

const sameElements = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length &&
  a.every((x, i) => Object.is(x, b[i]) || JSON.stringify(x) === JSON.stringify(b[i]));

const pair = (g: Graph, depth: number, desc: boolean, n: number): [unknown[], unknown[]] => [
  toArray(traversal(V(), ...hops(depth), values('k'), order({ desc }), tail(n)), g),
  toArray(traversal(V(), ...hops(depth), values('k'), identity(), order({ desc }), tail(n)), g),
];

describe('values(k).order().tail(n) over a projected walk (item 2914)', () => {
  for (const depth of [1, 2, 3]) {
    for (const desc of [false, true]) {
      for (const n of [0, 1, 2, 5, 40, 10_000]) {
        test(`${depth} hop(s), ${desc ? 'desc' : 'asc'}, tail(${n}): element-wise (Object.is) the generic rows`, () => {
          const [fused, generic] = pair(small, depth, desc, n);

          expect(sameElements(fused, generic)).toBe(true);
        });
      }
    }
  }

  test('not vacuous: a 0 / -0 tie sits at the cut, so WHICH of the tied values survives is observable', () => {
    // Only 0 and -0, so the tail(3) cut always falls inside a tie.
    const zeros = build(60, [1, 2], (i) => (i % 3 === 0 ? 0 : -0));
    const [fused, generic] = pair(zeros, 2, false, 3);
    const signs = (xs: readonly unknown[]) => xs.map((x) => (Object.is(x, -0) ? '-0' : '0')).join();

    expect(new Set(generic.map((x) => Object.is(x, -0))).size).toBe(2);
    expect(signs(fused)).toBe(signs(generic));
  });

  test('across cursor chunks', () => {
    const large = build(300, [1, 2, 3, 4], (i) => (i % 9 === 0 ? -0 : i % 41));

    expect(300 * 64).toBeGreaterThan(CURSOR_CHUNK * 4);

    for (const desc of [false, true]) {
      for (const n of [3, 500]) {
        const [fused, generic] = pair(large, 3, desc, n);

        expect(sameElements(fused, generic)).toBe(true);
      }
    }
  });

  test('THE GATE: an uncapped identity order then a global tail, after one-key values', () => {
    const vals = { kind: 'values', keys: ['k'] } as never;

    expect(
      fusableProjectedOrderTail([{ kind: 'order' }, { kind: 'tail', n: 3 }] as never, vals),
    ).toStrictEqual({
      desc: true,
      cap: 3,
    });
    expect(
      fusableProjectedOrderTail(
        [
          { kind: 'order', cap: 5 },
          { kind: 'tail', n: 3 },
        ] as never,
        vals,
      ),
    ).toBeUndefined();
    expect(
      fusableProjectedOrderTail(
        [{ kind: 'order' }, { kind: 'tail', n: 3, scope: 'local' }] as never,
        vals,
      ),
    ).toBeUndefined();
    expect(fusableProjectedOrderTail([{ kind: 'order' }] as never, vals)).toBeUndefined();
    expect(
      fusableProjectedOrderTail(
        [{ kind: 'order' }, { kind: 'tail', n: 3 }] as never,
        {
          kind: 'id',
        } as never,
      ),
    ).toBeUndefined();
  });
});
