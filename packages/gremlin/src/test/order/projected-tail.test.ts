/**
 * Item 2903 — `… values(k).tail(n)` over a projected walk keeps the last `n` values in a ring over the
 * walk's cursor. The oracle inserts `fold().unfold()` before the `tail`, which no fused rung claims, so the
 * generic `tailTraversers` answers. Compared POSITIONALLY: the tail's ORDER is the walk's.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { fusableProjectedTail } from '../../executor/aggregation.js';
import { CURSOR_CHUNK } from '../../executor/routes/walk-cursor.js';
import { V, fold, out, tail, toArray, traversal, values, identity } from '../../index.js';

const build = (m: number, fan: readonly number[]): Graph => {
  const g = new Graph();

  for (let i = 0; i < m; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['T'], properties: i % 11 === 0 ? {} : { n: i } });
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
const hops = (k: number) => Array.from({ length: k }, () => out('E'));

const pair = (g: Graph, depth: number, n: number): [unknown[], unknown[]] => [
  toArray(traversal(V(), ...hops(depth), values('n'), tail(n)), g),
  toArray(traversal(V(), ...hops(depth), values('n'), identity(), tail(n)), g),
];

describe('projected tail (item 2903)', () => {
  for (const depth of [1, 2, 3]) {
    for (const n of [0, 1, 3, 7, 10_000]) {
      test(`${depth} hop(s), tail(${n}): the generic step's rows, in its order`, () => {
        const [fused, generic] = pair(small, depth, n);

        expect(fused).toStrictEqual(generic);
      });
    }
  }

  test('across cursor chunks: the ring wraps over several chunks and keeps walk order', () => {
    const [all] = toArray(traversal(V(), ...hops(3), values('n'), fold()), large) as [unknown[]];

    expect(all.length).toBeGreaterThan(CURSOR_CHUNK * 3);

    for (const n of [1, 5, 4097, 9000]) {
      const [fused, generic] = pair(large, 3, n);

      expect(fused).toStrictEqual(generic);
      expect(fused).toStrictEqual(all.slice(-n));
    }
  });

  test('THE GATE: a lone global tail', () => {
    expect(fusableProjectedTail([{ kind: 'tail', n: 3 }] as never)).toBe(3);
    expect(fusableProjectedTail([{ kind: 'tail', n: 3, scope: 'local' }] as never)).toBeUndefined();
    expect(
      fusableProjectedTail([{ kind: 'tail', n: 3 }, { kind: 'count' }] as never),
    ).toBeUndefined();
    expect(fusableProjectedTail([{ kind: 'count' }] as never)).toBeUndefined();
  });
});
