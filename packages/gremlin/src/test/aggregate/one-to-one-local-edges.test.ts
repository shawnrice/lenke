/**
 * Item 3183: item 3078's `local(P).count()` drop admits EDGE steps in `P` by a frontier walk (vertex hops on vertices,
 * edge steps to edges, `inV` / `outV` / `otherV` back, `has*` on either, `values` then only `is`). ORACLE: an
 * `identity()` inside `P`, which is not an admitted transition, so the `local` stays. A body outside the transitions (a
 * vertex hop on an edge) must keep its `local`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  bothE,
  count,
  fold,
  has,
  identity,
  inE,
  inV,
  local,
  normalizePlanForRun,
  out,
  outE,
  otherV,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i } });
  }

  for (let i = 0; i < 20; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 1) % 20}`)!,
        labels: ['E'],
        properties: j === 1 ? {} : { w: j },
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk][] = [
  [
    'local(outE().values(w).fold()).count()',
    (o) =>
      traversal(
        V(),
        local(traversal(outE('E'), ...(id(o) as never[]), values('w'), fold())),
        count(),
      ),
  ],
  [
    'local(inE().fold()).count()',
    (o) => traversal(V(), local(traversal(inE('E'), ...(id(o) as never[]), fold())), count()),
  ],
  [
    'local(bothE().has(w, 0).count()).count()',
    (o) =>
      traversal(
        V(),
        local(traversal(bothE('E'), ...(id(o) as never[]), has('w', 0), count())),
        count(),
      ),
  ],
  [
    'local(outE().inV().values(n).fold()).count()',
    (o) =>
      traversal(
        V(),
        local(traversal(outE('E'), inV(), ...(id(o) as never[]), values('n'), fold())),
        count(),
      ),
  ],
  [
    'out().local(outE().otherV().out().fold()).count()',
    (o) =>
      traversal(
        V(),
        out('E'),
        local(traversal(outE('E'), otherV(), ...(id(o) as never[]), out('E'), fold())),
        count(),
      ),
  ],
];

describe('one-to-one local before count, with edge steps (item 3183)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(normalizePlanForRun(mk(false)).steps.some((s) => s.kind === 'local')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'local')).toBe(true);
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('a body outside the transitions keeps its local: a vertex hop on edges', () => {
    // TS yields NOTHING for `out()` over an edge rather than raising, so this body's answer stands either way; the walk
    // still refuses it, since a frontier mismatch is not a transition it can vouch for.
    const plan = traversal(V(), local(traversal(outE('E'), out('E'), fold())), count());
    const oracle = traversal(
      V(),
      local(traversal(outE('E'), identity(), out('E'), fold())),
      count(),
    );

    expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'local')).toBe(true);
    expect(toArray(plan, g)).toEqual(toArray(oracle, g));
  });
});
