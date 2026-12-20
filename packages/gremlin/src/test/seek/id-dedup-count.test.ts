/**
 * Item 3152: `<element step>.id().dedup().count()` drops the `id()` (ids are unique per element, so `id()` is injective
 * over an element stream). Each admitted case asserts the REWRITE (the effective plan has no `id` step) and the ANSWER
 * against the generic pipeline (an `identity()` before `id()`, which `ELEMENT_STEPS` excludes). Declines: `dedup().by(k)`,
 * `count(local)`. (`id()` over a scalar frontier is refused statically by `assertFrontierTypes`, so it cannot run.)
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  Scope,
  V,
  both,
  count,
  dedupe,
  effectivePlan,
  id,
  identity,
  out,
  outE,
  toArray,
  traversal,
} from '../../index.js';

const N = 20;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: i % 3 === 0 ? {} : { k: i % 4, n: i } });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 1 && i % 4 === 0 ? `v${i}` : `v${(i * 3 + j * 7 + 1) % N}`)!,
        labels: ['E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const hasId = (t: ReturnType<typeof traversal>, g: Graph): boolean =>
  effectivePlan(t, g, false).steps.some((s) => s.kind === 'id');

describe('id() dropped before dedup().count() over elements (item 3152)', () => {
  const g = build();
  const o = (on: boolean): unknown[] => (on ? [identity()] : []);
  const admitted: [string, Mk][] = [
    [
      'out().id().dedup().count()',
      (on) => traversal(V(), out('E'), ...(o(on) as never[]), id(), dedupe(), count()),
    ],
    [
      'both().id().dedup().count()',
      (on) => traversal(V(), both('E'), ...(o(on) as never[]), id(), dedupe(), count()),
    ],
    [
      'outE().id().dedup().count()',
      (on) => traversal(V(), outE('E'), ...(o(on) as never[]), id(), dedupe(), count()),
    ],
    [
      'V().id().dedup().count()',
      (on) => traversal(V(), ...(o(on) as never[]), id(), dedupe(), count()),
    ],
  ];

  for (const [name, mk] of admitted) {
    test(name, () => {
      expect(hasId(mk(false), g)).toBe(false);
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('declined: dedup().by(k) and count(local); answers still agree (id() over scalars is a static error)', () => {
    const declined: [string, Mk][] = [
      [
        'dedup().by(k)',
        (on) => traversal(V(), out('E'), ...(o(on) as never[]), id(), dedupe().by('k'), count()),
      ],
      [
        'count(local)',
        (on) => traversal(V(), out('E'), ...(o(on) as never[]), id(), dedupe(), count(Scope.local)),
      ],
    ];

    for (const [name, mk] of declined) {
      expect(hasId(mk(false), g), name).toBe(true);
      expect(toArray(mk(false), g), name).toEqual(toArray(mk(true), g));
    }
  });
});
