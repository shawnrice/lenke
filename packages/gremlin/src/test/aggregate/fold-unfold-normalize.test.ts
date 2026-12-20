import { describe, expect, test } from 'bun:test';

/**
 * Item 2953: `fold().unfold()` is removed where it is the identity (a pure prefix, nothing after it that reads tags
 * or the path, no write anywhere), so the rungs behind it are reachable: `out()x3.fold().unfold().count()` 997 ms.
 *
 * ORACLE: `fold(), identity(), unfold()`, which is not the adjacent pair, so it is never rewritten and runs the
 * real `fold` / `unfold` steps.
 */
import { Graph } from '@lenke/core';

import { normalizeFoldUnfold, normalizePlanForRun } from '../../executor/index.js';
import {
  V,
  as_,
  count,
  dedupe,
  drop,
  fail,
  fold,
  groupCount,
  hasLabel,
  identity,
  limit,
  max,
  out,
  path,
  select,
  sideEffect,
  store,
  sum,
  toArray,
  traversal,
  unfold,
  values,
  where,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 4 ? {} : { k: i % 7, n: i },
    });
  }

  for (let i = 0; i < 40; i += 1) {
    for (const d of [1, 6]) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 3 + d) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const json = (g: Graph, plan: Parameters<typeof toArray>[0]): string =>
  JSON.stringify(toArray(plan, g), (_k, v: unknown) => (v instanceof Map ? [...v] : v));

describe('fold().unfold() is the identity where nothing can tell (item 2953)', () => {
  const g = build();
  const suffixes = [
    ['count()', () => [count()]],
    ['values(n).sum()', () => [values('n'), sum()]],
    ['values(k)', () => [values('k')]],
    ['values(k).max()', () => [values('k'), max()]],
    ['dedupe().count()', () => [dedupe(), count()]],
    ['groupCount().by(k)', () => [groupCount().by('k')]],
    ['limit(3).values(n)', () => [limit(3), values('n')]],
  ] as const;

  for (const hops of [1, 2, 3]) {
    for (const [name, suffix] of suffixes) {
      for (const head of [() => [V()], () => [V(), hasLabel('Q')], () => [V(), hasLabel('NONE')]]) {
        test(`${head().length === 1 ? 'V()' : 'V().hasLabel'} out x${hops} fold().unfold().${name}`, () => {
          const walk = () => Array.from({ length: hops }, () => out('E'));
          const rewritten = traversal(...head(), ...walk(), fold(), unfold(), ...suffix());
          const oracle = traversal(...head(), ...walk(), fold(), identity(), unfold(), ...suffix());

          expect(json(g, rewritten)).toBe(json(g, oracle));
        });
      }
    }
  }

  test('the plan run routes on drops the pair', () => {
    const planned = normalizePlanForRun(
      traversal(V(), out('E'), out('E'), fold(), unfold(), count()),
    );

    expect(planned.steps.map((s) => s.kind)).toEqual(['V', 'out', 'out', 'count']);
  });

  test('declines: a tag or path reader after, a write anywhere, a side effect or fail before, a sub-plan before', () => {
    for (const [i, plan] of [
      // `fold` starts a new traverser: a later `select` / `path()` must not see the history.
      traversal(V(), as_('a'), out('E'), fold(), unfold(), select('a')),
      traversal(V(), out('E'), fold(), unfold(), path()),
      // A barrier is observable through a side effect or a raise before it.
      traversal(V(), out('E'), store('s'), fold(), unfold(), count()),
      traversal(V(), out('E'), sideEffect(traversal(identity())), fold(), unfold(), count()),
      traversal(V(), out('E'), fail('x'), fold(), unfold(), limit(0)),
      traversal(V(), where(traversal(out('E'))), fold(), unfold(), count()),
      // A WRITE after the barrier: `drop` is tag-blind, but collecting first and dropping while walking differ.
      traversal(V(), out('E'), fold(), unfold(), drop()),
      // An admitted kind holding a sub-plan, whose contents are not checked.
      traversal(V(), dedupe().by(traversal(out('E'))), fold(), unfold(), count()),
      // `fold` with nothing before it is not this shape.
      traversal(fold(), unfold(), count()),
    ].entries()) {
      expect(`${i} ${normalizeFoldUnfold(plan) === plan}`).toBe(`${i} true`);
    }
  });

  test('a drop after the pair answers as the real barrier does (everything collected before anything goes)', () => {
    const a = build();
    const b = build();

    toArray(traversal(V(), out('E'), fold(), unfold(), drop()), a);
    toArray(traversal(V(), out('E'), fold(), identity(), unfold(), drop()), b);

    expect(a.vertexCount).toBe(b.vertexCount);
    expect(a.edgeCount).toBe(b.edgeCount);
  });

  test('a select after the pair still answers as the real pair does (tags do not survive fold)', () => {
    const plan = traversal(V(), as_('a'), out('E'), fold(), unfold(), select('a'));
    const oracle = traversal(V(), as_('a'), out('E'), fold(), identity(), unfold(), select('a'));

    expect(json(g, plan)).toBe(json(g, oracle));
  });
});
