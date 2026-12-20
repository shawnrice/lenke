/**
 * Item 3178: a trailing `aggregate(x).cap(x).count(local)` (or `store(x)`) is normalized to `count()`. ORACLE: an
 * `identity()` between `cap` and `count`, so the three are no longer trailing and the plan runs as written. NOT folded:
 * the key used earlier in the plan, a GLOBAL count after `cap` (it counts the one emitted collection), different keys.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  Scope,
  V,
  aggregate,
  cap,
  count,
  has,
  identity,
  normalizePlanForRun,
  out,
  store,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i % 4 } });
  }

  for (let i = 0; i < 20; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      // Parallel edges when j repeats a target: the collection keeps duplicates.
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i + 1) % 20}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const SHAPES: [string, Mk][] = [
  [
    'out().aggregate(x).cap(x).count(local)',
    (o) =>
      traversal(V(), out('E'), aggregate('x'), cap('x'), ...(id(o) as never[]), count(Scope.local)),
  ],
  [
    'out().store(x).cap(x).count(local)',
    (o) =>
      traversal(V(), out('E'), store('x'), cap('x'), ...(id(o) as never[]), count(Scope.local)),
  ],
  [
    'has(k, 1) (empty).aggregate(x).cap(x).count(local)',
    (o) =>
      traversal(
        V(),
        has('k', 1),
        aggregate('x'),
        cap('x'),
        ...(id(o) as never[]),
        count(Scope.local),
      ),
  ],
  [
    'out().values(n).aggregate(x).cap(x).count(local)',
    (o) =>
      traversal(
        V(),
        out('E'),
        values('n'),
        aggregate('x'),
        cap('x'),
        ...(id(o) as never[]),
        count(Scope.local),
      ),
  ],
  [
    'out().out().aggregate(x).cap(x).count(local)',
    (o) =>
      traversal(
        V(),
        out('E'),
        out('E'),
        aggregate('x'),
        cap('x'),
        ...(id(o) as never[]),
        count(Scope.local),
      ),
  ],
];

describe('aggregate(x).cap(x).count(local) is count() (item 3178)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(normalizePlanForRun(mk(false)).steps.some((s) => s.kind === 'cap')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'cap')).toBe(true);
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('NOT folded: the key used earlier, a global count, a different cap key', () => {
    for (const plan of [
      traversal(V(), aggregate('x'), out('E'), aggregate('x'), cap('x'), count(Scope.local)),
      traversal(V(), out('E'), aggregate('x'), cap('x'), count()),
      traversal(V(), out('E'), aggregate('x'), cap('y'), count(Scope.local)),
    ]) {
      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'cap')).toBe(true);
    }

    // The earlier aggregate into the same key adds to the collection, so the answer is NOT out().count().
    expect(
      toArray(
        traversal(V(), aggregate('x'), out('E'), aggregate('x'), cap('x'), count(Scope.local)),
        g,
      ),
    ).not.toEqual(toArray(traversal(V(), out('E'), count()), g));
  });
});
