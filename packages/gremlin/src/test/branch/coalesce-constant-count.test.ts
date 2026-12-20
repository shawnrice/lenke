/**
 * Item 3085 — `coalesce(X, <one-result arm>).count()` counts as `optional(X).count()`: before a bare global `count()`,
 * a second arm that emits exactly one result per traverser (`constant`, a bare `fold()` or `count()`) is item 1990's
 * `identity()` arm for counting. ORACLE: an `identity()` between the `coalesce` and the `count`, which keeps the
 * rewrite away. The plan test pins where it is NOT applied: before anything but a bare global count.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizePlanForRun } from '../../executor/index.js';
import {
  Scope,
  V,
  both,
  coalesce,
  constant,
  count,
  fold,
  has,
  hasLabel,
  identity,
  in_,
  out,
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
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 2 ? { k: i % 3 } : { n: i, k: i % 3 },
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

  // v26..v29 have no edges: there X is empty and the second arm answers.
  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);

    if (i % 3 !== 0) {
      edge(i, (i * i + 5) % 26, ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E', 'F']);

  return g;
};

const firsts: [string, () => ReturnType<typeof traversal>][] = [
  ['out(E)', () => traversal(out('E'))],
  ['out(E).has(k,1)', () => traversal(out('E'), has('k', 1))],
  ['in(E).out(E)', () => traversal(in_('E'), out('E'))],
  ['values(n)', () => traversal(values('n'))],
];

const seconds: [string, () => ReturnType<typeof traversal>][] = [
  ['constant(0)', () => traversal(constant(0))],
  ['constant(undefined)', () => traversal(constant(undefined))],
  ['fold()', () => traversal(fold())],
  ['count()', () => traversal(count())],
];

describe('coalesce(X, <one-result arm>).count() as optional(X).count() (item 3085)', () => {
  const g = build();

  for (const [hn, head] of [
    ['V()', () => [V()]],
    ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
    ['V().both(E)', () => [V(), both('E')]],
  ] as const) {
    for (const [fn, first] of firsts) {
      for (const [sn, second] of seconds) {
        test(`${hn}.coalesce(${fn}, ${sn}).count()`, () => {
          const fast = traversal(...head(), coalesce(first(), second()), count());
          const slow = traversal(...head(), coalesce(first(), second()), identity(), count());

          expect(toArray(fast, g)).toStrictEqual(toArray(slow, g));
          expect(normalizePlanForRun(fast).steps.map((s) => s.kind)).toContain('optional');
        });
      }
    }
  }

  test('NOT rewritten before anything but a bare global count', () => {
    const kinds = (t: ReturnType<typeof traversal>) =>
      normalizePlanForRun(t).steps.map((s) => s.kind);
    const c = () => coalesce(traversal(out('E')), traversal(constant(0)));

    expect(kinds(traversal(V(), c(), sum()))).toContain('coalesce');
    expect(kinds(traversal(V(), c(), count(Scope.local)))).toContain('coalesce');
    expect(kinds(traversal(V(), c(), values('n'), count()))).toContain('coalesce');
    expect(kinds(traversal(V(), c()))).toContain('coalesce');
    // A second arm that can emit several results is not one-to-one.
    expect(
      kinds(traversal(V(), coalesce(traversal(out('E')), traversal(in_('E'))), count())),
    ).toContain('coalesce');
  });
});
