/**
 * Item 3185: a trailing bare `fold().count(local)` normalizes to `count()`. ORACLE: an `identity()` between the two
 * steps, which the pass does not admit. The fixture has LIST-valued properties (each stays one folded element), a
 * missing property, and an empty stream.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  Scope,
  V,
  count,
  fold,
  has,
  identity,
  normalizePlanForRun,
  out,
  toArray,
  traversal,
  unfold,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 12; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: ['P'],
      properties: i % 4 === 0 ? {} : { n: i % 3 === 0 ? [i, i, i] : i },
    });
  }

  for (let i = 0; i < 12; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 5 + j + 1) % 12}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().values(n).fold().count(local)',
    (o) => traversal(V(), out('E'), values('n'), fold(), ...id(o), count(Scope.local)),
  ],
  [
    'values(n).fold().count(local) (list-valued)',
    (o) => traversal(V(), values('n'), fold(), ...id(o), count(Scope.local)),
  ],
  [
    'has(k, 1).fold().count(local) (empty)',
    (o) => traversal(V(), has('k', 1), fold(), ...id(o), count(Scope.local)),
  ],
  [
    'values(n).unfold().fold().count(local)',
    (o) => traversal(V(), values('n'), unfold(), fold(), ...id(o), count(Scope.local)),
  ],
];

describe('fold().count(local) is count() (item 3185)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(normalizePlanForRun(mk(false)).steps.some((s) => s.kind === 'fold')).toBe(false);
      expect(normalizePlanForRun(mk(true)).steps.some((s) => s.kind === 'fold')).toBe(true);
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('NOT rewritten: a global count after fold (always 1)', () => {
    const plan = traversal(V(), values('n'), fold(), count());

    expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'fold')).toBe(true);
    expect(toArray(plan, g)).toEqual([1]);
  });
});
