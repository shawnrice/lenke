import { describe, expect, test } from 'bun:test';

/**
 * Item 2960: `V()[.hasLabel].as(t).<hop>.<hop>.where(neq(t) | eq(t)).count()` from the adjacency, without walking.
 *
 * ORACLE: the same traversal with an `identity()` between the two hops, which the shape refuses, so the generic
 * pipeline runs and really compares each far vertex with its tag.
 */
import { Graph } from '@lenke/core';

import {
  Scope,
  V,
  as_,
  both,
  count,
  eq,
  gt,
  hasLabel,
  identity,
  in_ as inV,
  is,
  neq,
  out,
  toArray,
  traversal,
  where,
} from '../index.js';
import { taggedNeqCount } from './tagged-neq-count.js';

const M = 23;

const build = (twoLabelEdge: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < M; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    g.addEdge({
      id: `e${(e += 1)}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 3 + 1) % 20, ['E']);
    edge(i, (i * 7 + 2) % 20, i % 2 === 0 ? ['E'] : ['F']);
  }

  // 2-cycles (a walk that returns), a self-loop, a parallel pair; 20-22 are isolated.
  edge(1, 4, ['E']);
  edge(4, 1, ['E']);
  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(9, 6, ['F']);

  if (twoLabelEdge) {
    edge(10, 11, ['E', 'F']);
  }

  return g;
};

describe('tagged two-hop where(neq|eq) count from the adjacency (item 2960)', () => {
  const g = build(false);
  const multi = build(true);
  const pairs = [
    ['out.out', () => [out('E'), out('E')]],
    ['in.in', () => [inV('E'), inV('E')]],
    ['out.in', () => [out('E'), inV('E')]],
    ['both.both', () => [both('E'), both('E')]],
    ['out(E,F).out(E)', () => [out('E', 'F'), out('E')]],
    ['out(E).both(F)', () => [out('E'), both('F')]],
    ['out().in()', () => [out(), inV()]],
  ] as const;

  for (const [name, hops] of pairs) {
    for (const [opName, op] of [
      ['neq', () => where(neq('a'))],
      ['eq', () => where(eq('a'))],
    ] as const) {
      for (const label of [undefined, 'Q']) {
        test(`${label === undefined ? '' : `hasLabel(${label}) `}as(a).${name}.where(${opName}(a)).count()`, () => {
          const head = label === undefined ? [V()] : [V(), hasLabel(label)];
          const [h1, h2] = hops();
          const fused = traversal(...head, as_('a'), h1, h2, op(), count());
          const generic = traversal(...head, as_('a'), h1, identity(), h2, op(), count());
          const got = taggedNeqCount(fused, g);

          expect(got).not.toBeUndefined();
          expect(got).toEqual(toArray(generic, g));
          expect(toArray(fused, g)).toEqual(toArray(generic, g));
        });
      }
    }
  }

  // Item 2961: three and four hops — the closed walk is enumerated over the first k-1 hops.
  for (const [name, hops] of [
    ['out x3', () => [out('E'), out('E'), out('E')]],
    ['both x3', () => [both('E'), both('E'), both('E')]],
    ['out.in.out', () => [out('E'), inV('E'), out('E')]],
    ['out(F).both(E).in(E)', () => [out('F'), both('E'), inV('E')]],
    ['out x4', () => [out('E'), out('E'), out('E'), out('E')]],
    ['both.out.in.both', () => [both('E'), out('E'), inV('E'), both('E')]],
  ] as const) {
    for (const [opName, op] of [
      ['neq', () => where(neq('a'))],
      ['eq', () => where(eq('a'))],
    ] as const) {
      for (const label of [undefined, 'Q']) {
        test(`${label === undefined ? '' : `hasLabel(${label}) `}as(a).${name}.where(${opName}(a)).count()`, () => {
          const head = label === undefined ? [V()] : [V(), hasLabel(label)];
          const [h1, ...others] = hops();
          const fused = traversal(...head, as_('a'), h1, ...others, op(), count());
          const generic = traversal(...head, as_('a'), h1, identity(), ...others, op(), count());
          const got = taggedNeqCount(fused, g);

          expect(got).not.toBeUndefined();
          expect(got).toEqual(toArray(generic, g));
        });
      }
    }
  }

  test('not vacuous at three hops: the 3-cycles and self-loops make eq > 0', () => {
    const [closed] = toArray(
      traversal(V(), as_('a'), both('E'), both('E'), both('E'), where(eq('a')), count()),
      g,
    ) as number[];

    expect(closed).toBeGreaterThan(0);
  });

  test('not vacuous: walks DO return (eq > 0), and neq + eq is the whole two-hop count', () => {
    const [closed] = toArray(
      traversal(V(), as_('a'), both('E'), both('E'), where(eq('a')), count()),
      g,
    ) as number[];
    const [open] = toArray(
      traversal(V(), as_('a'), both('E'), both('E'), where(neq('a')), count()),
      g,
    ) as number[];
    const [all] = toArray(traversal(V(), both('E'), both('E'), count()), g) as number[];

    expect(closed).toBeGreaterThan(0);
    expect(open + closed).toBe(all);
  });

  test('an edge carrying two labels: a multi-label hop declines, and the answer still agrees', () => {
    for (const [name, hops] of pairs) {
      const [h1, h2] = hops();
      const fused = traversal(V(), as_('a'), h1, h2, where(neq('a')), count());
      const generic = traversal(V(), as_('a'), h1, identity(), h2, where(neq('a')), count());
      const multiLabel = name.includes('E,F') || name === 'out().in()';

      expect(`${name} ${taggedNeqCount(fused, multi) === undefined}`).toBe(`${name} ${multiLabel}`);
      expect(toArray(fused, multi)).toEqual(toArray(generic, multi));
    }
  });

  test('declines: five hops, one hop, another tag, an ordering predicate, a local count, a step after count', () => {
    for (const [i, plan] of [
      // FIVE hops (item 2961 admits two to four).
      traversal(
        V(),
        as_('a'),
        out('E'),
        out('E'),
        out('E'),
        out('E'),
        out('E'),
        where(neq('a')),
        count(),
      ),
      traversal(V(), as_('a'), out('E'), where(neq('a')), count()),
      traversal(V(), as_('a'), out('E'), out('E'), where(neq('b')), count()),
      traversal(V(), as_('a'), out('E'), out('E'), where(gt('a')), count()),
      traversal(V(), as_('a'), out('E'), out('E'), where(neq('a')), count(Scope.local)),
      traversal(V(), as_('a'), out('E'), out('E'), where(neq('a')), count(), is(gt(3))),
      traversal(V('v1'), as_('a'), out('E'), out('E'), where(neq('a')), count()),
    ].entries()) {
      expect(`${i} ${taggedNeqCount(plan, g) === undefined}`).toBe(`${i} true`);
    }
  });
});
