/**
 * Item 3200: a streaming `flatMap(P)` inlines as `P`'s steps. ORACLE: the same sub-plan ending in a neutral
 * `sideEffect(identity())`, which is not on the streaming allowlist, so the `flatMap` runs as written. Compared IN
 * ORDER (JSON), because a Gremlin stream's order is the result's. The refusals are asserted on the plan: a local
 * reducer (`count`) and a path-reading plan keep their `flatMap`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  count,
  flatMap,
  gt,
  has,
  id,
  identity,
  inV,
  normalizePlanForRun,
  out,
  outE,
  path,
  sideEffect,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: ['P'],
      properties: i % 5 === 0 ? { n: [i, i + 1] } : { n: i, k: i % 3 },
    });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(i % 7 === 0 ? `v${i}` : `v${(i * 11 + j * 3 + 1) % 30}`)!,
        labels: ['E'],
        properties: { w: j % 2 },
      });
    }
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;

const inner = (steps: unknown[], o: boolean): Plan =>
  traversal(...((o ? [...steps, sideEffect(traversal(identity()))] : steps) as never[]));

const SHAPES: [string, (o: boolean) => Plan][] = [
  ['flatMap(out()).values(n)', (o) => traversal(V(), flatMap(inner([out('E')], o)), values('n'))],
  [
    'flatMap(out().has(k, 1)).values(n).sum()',
    (o) => traversal(V(), flatMap(inner([out('E'), has('k', 1)], o)), values('n'), sum()),
  ],
  [
    'flatMap(outE().has(w, 0)).inV().id()',
    (o) => traversal(V(), flatMap(inner([outE('E'), has('w', 0)], o)), inV(), id()),
  ],
  ['flatMap(values(n)) (list values)', (o) => traversal(V(), flatMap(inner([values('n')], o)))],
  [
    'flatMap(flatMap(out()).has(n, gt(10))).id()',
    (o) =>
      traversal(V(), flatMap(inner([flatMap(inner([out('E')], o)), has('n', gt(10))], o)), id()),
  ],
  ['flatMap(out()).count()', (o) => traversal(V(), flatMap(inner([out('E')], o)), count())],
];

describe('a streaming flatMap inlines (item 3200)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(normalizePlanForRun(mk(false)).steps.some((s) => s.kind === 'flatMap')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'flatMap')).toBe(true);
      expect(JSON.stringify(toArray(mk(false), g))).toBe(JSON.stringify(toArray(mk(true), g)));
    });
  }

  test('kept: a local reducer inside, and a path-reading plan', () => {
    const local = traversal(V(), flatMap(traversal(out('E'), count())), sum());
    const reads = traversal(V(), flatMap(traversal(out('E'))), path());

    expect(normalizePlanForRun(local).steps.some((s) => s.kind === 'flatMap')).toBe(true);
    expect(normalizePlanForRun(reads).steps.some((s) => s.kind === 'flatMap')).toBe(true);
    // The local count is per vertex: its sum is the edge count, not one global count.
    expect(toArray(local, g)).toEqual(toArray(traversal(V(), out('E'), count()), g));
  });
});
