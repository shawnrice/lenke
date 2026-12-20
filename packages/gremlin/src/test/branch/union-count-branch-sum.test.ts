/**
 * Item 3151: `<pure prefix>.union(…, <pure hops>.count(), …).sum()` — a union branch ending in a bare `count()` counts
 * the WHOLE stream the union feeds it, so its value is the GLOBAL count of `<prefix>.<hops>`. ORACLE: the same union with
 * an `identity()` inside each branch, which `pure()` refuses, so the generic pipeline answers. Cases cover an EMPTY
 * prefix (the unsplit sum is `[0]`: each count branch still emits its 0, measured), branches counting 0 for some vertices, a mixed union of a value branch and a
 * count branch, a two-hop count, and a `hasLabel` prefix; each admitted case asserts the split ANSWERS.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { unionSumSplit } from '../../executor/branch/union-count-split.js';
import { run } from '../../executor/index.js';
import {
  Scope,
  V,
  count,
  hasLabel,
  identity,
  in_,
  out,
  sum,
  toArray,
  traversal,
  union,
  values,
} from '../../index.js';

const N = 25;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 4 === 1 ? {} : { n: i * 3 - 20 },
    });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    // Every fifth vertex has no out-edge, so its out-branch counts 0.
    for (let j = 0; j < (i % 5 === 2 ? 0 : 1 + (i % 3)); j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % N}`)!,
        labels: ['E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): unknown[] => (o ? [identity()] : []);

const CASES: [string, Mk][] = [
  [
    'union(out().count(), in().count()).sum()',
    (o) =>
      traversal(
        V(),
        union(
          traversal(out('E'), ...(id(o) as never[]), count()),
          traversal(in_('E'), ...(id(o) as never[]), count()),
        ),
        sum(),
      ),
  ],
  [
    'hasLabel(Q).union(out().out().count(), in().count()).sum()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        union(
          traversal(out('E'), out('E'), ...(id(o) as never[]), count()),
          traversal(in_('E'), ...(id(o) as never[]), count()),
        ),
        sum(),
      ),
  ],
  [
    'union(values(n), out().count()).sum()',
    (o) =>
      traversal(
        V(),
        union(
          traversal(values('n'), ...(id(o) as never[])),
          traversal(out('E'), ...(id(o) as never[]), count()),
        ),
        sum(),
      ),
  ],
  [
    'hasLabel(NONE).union(out().count(), in().count()).sum()  (empty prefix)',
    (o) =>
      traversal(
        V(),
        hasLabel('NONE'),
        union(
          traversal(out('E'), ...(id(o) as never[]), count()),
          traversal(in_('E'), ...(id(o) as never[]), count()),
        ),
        sum(),
      ),
  ],
];

describe('a union count branch under sum() (item 3151)', () => {
  const g = build();

  for (const [name, mk] of CASES) {
    test(name, () => {
      expect(unionSumSplit(mk(false) as never, run, g)).toBeDefined();
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('a LOCAL count(local) branch is not admitted, and answers agree', () => {
    const mk: Mk = (o) =>
      traversal(
        V(),
        union(
          traversal(out('E'), ...(id(o) as never[]), count(Scope.local)),
          traversal(in_('E'), count()),
        ),
        sum(),
      );

    expect(unionSumSplit(mk(false) as never, run, g)).toBeUndefined();
    expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
  });
});
