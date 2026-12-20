/**
 * Item 3067 — `<pure prefix>.union(<pure branches>).count()` is the branches' counts summed, each counted as its own
 * plan. The ORACLE appends `identity()` inside each branch, which is outside the pure-step whitelist, so the rung
 * declines and the generic `union` answers. The fixture has a self-loop, parallel edges and a two-label edge.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { unionCountSplit } from '../../executor/branch/union-count-split.js';
import { run } from '../../executor/index.js';
import {
  V,
  aggregate,
  both,
  count,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  inE,
  out,
  outE,
  toArray,
  traversal,
  union,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 2 ? { n: i } : { k: i % 4, n: i },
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
      properties: { w: e % 3 },
    });
  };

  for (let i = 0; i < 24; i += 1) {
    edge(i, (i * 7 + 3) % 24, ['E']);
    edge(i, (i * i + 5) % 24, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);

  return g;
};

type Step = ReturnType<typeof out>;

describe('a pure union under count() is its branches counted and summed (item 3067)', () => {
  const g = build();
  const prefixes: [string, () => Step[]][] = [
    ['V()', () => [V()]],
    ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
    ['V().out(E)', () => [V(), out('E')]],
  ];
  const branchSets: [string, () => Step[][]][] = [
    ['out.out | in', () => [[out('E'), out('E')], [in_('E')]]],
    ['both | outE', () => [[both('E')], [outE('E')]]],
    [
      'out.has(k,1) | in.values(k)',
      () => [
        [out('E'), has('k', 1)],
        [in_('E'), values('k')],
      ],
    ],
    ['three branches', () => [[out()], [in_('E'), inE('F')], [both(), has('n', gt(10))]]],
    ['one branch', () => [[out('E'), out('E')]]],
  ];

  for (const [pn, prefix] of prefixes) {
    for (const [bn, branches] of branchSets) {
      test(`${pn}.union(${bn}).count()`, () => {
        const fast = traversal(
          ...prefix(),
          union(...branches().map((b) => traversal(...b))),
          count(),
        );
        const slow = traversal(
          ...prefix(),
          union(...branches().map((b) => traversal(...b, identity()))),
          count(),
        );

        expect(toArray(fast, g)).toEqual(toArray(slow, g));
      });
    }
  }

  test('the gate: taken for pure steps; declined for an impure branch or prefix, and a non-count tail', () => {
    const pureUnion = union(traversal(out('E')), traversal(in_('E')));

    expect(unionCountSplit(traversal(V(), pureUnion, count()), run, g)).toBeDefined();
    // A side effect in a branch would see the prefix run once per branch.
    expect(
      unionCountSplit(
        traversal(V(), union(traversal(out('E'), aggregate('x')), traversal(in_('E'))), count()),
        run,
        g,
      ),
    ).toBeUndefined();
    expect(unionCountSplit(traversal(V(), identity(), pureUnion, count()), run, g)).toBeUndefined();
    expect(unionCountSplit(traversal(V(), pureUnion, values('n')), run, g)).toBeUndefined();
  });
});
