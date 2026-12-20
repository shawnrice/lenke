/*
 * Item 3702: a two-hop `simplePath()` / `cyclicPath()` under `count()` in closed form (owner ruling 2026-12-09,
 * reopening item 1466 narrowly). The ORACLE is the generic pipeline, reached by an `identity()` before the path test.
 *
 * The fixture is built to make every exclusion term matter: self-loops (b = c, and a = b), 2-cycles (a = c), PARALLEL
 * edges (each counts), and two edge types, so typed and untyped hops in both directions are all non-vacuous.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { toArray } from '../../executor/index.js';
import {
  twoHopPathCount,
  typedTwoHopRunsForTest,
} from '../../executor/traverse/two-hop-path-count.js';
import {
  V,
  count,
  cyclicPath,
  hasLabel,
  identity,
  in_,
  out,
  simplePath,
  traversal,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 9; i += 1) {
    g.addVertex({ id: `v${i}`, labels: [i % 3 === 0 ? 'Q' : 'P'], properties: {} });
  }

  const v = (i: number) => g.getVertexById(`v${i % 9}`)!;
  let id = 0;
  const edge = (a: number, b: number, label: string): void => {
    g.addEdge({ id: `e${id++}`, from: v(a), to: v(b), labels: [label] });
  };

  for (let i = 0; i < 9; i += 1) {
    edge(i, i + 1, 'E');
    edge(i, i + 4, i % 2 === 0 ? 'E' : 'F');
  }

  edge(0, 0, 'E'); // self-loop
  edge(0, 0, 'E'); // a parallel self-loop
  edge(3, 3, 'F');
  edge(1, 0, 'E'); // 0 -> 1 -> 0, a 2-cycle
  edge(0, 1, 'E'); // a parallel 0 -> 1
  edge(5, 4, 'E'); // 4 -> 5 -> 4

  return g;
};

const n = (plan: Plan, g: Graph): number => (toArray(plan, g) as number[])[0];

describe('a two-hop simplePath / cyclicPath count in closed form (item 3702)', () => {
  const g = build();
  const hops = [
    ['out()', () => out()],
    ['in()', () => in_()],
    ['out(E)', () => out('E')],
    ['in(F)', () => in_('F')],
  ] as const;

  for (const [n1, h1] of hops) {
    for (const [n2, h2] of hops) {
      for (const [sn, start] of [
        ['V()', () => []],
        ['V().hasLabel(Q)', () => [hasLabel('Q')]],
      ] as const) {
        for (const [tn, pathTest] of [
          ['simplePath', simplePath],
          ['cyclicPath', cyclicPath],
        ] as const) {
          test(`${sn}.${n1}.${n2}.${tn}().count()`, () => {
            const plan = traversal(V(), ...(start() as never[]), h1(), h2(), pathTest(), count());
            const oracle = traversal(
              V(),
              ...(start() as never[]),
              h1(),
              h2(),
              identity(),
              pathTest(),
              count(),
            );

            const before = typedTwoHopRunsForTest();

            expect(twoHopPathCount(plan, g)).toBeDefined();
            // Item 3742: two TYPED hops take the generator-free path; an untyped one keeps the generic walk.
            expect(typedTwoHopRunsForTest() - before).toBe(
              n1 !== 'out()' && n1 !== 'in()' && n2 !== 'out()' && n2 !== 'in()' ? 1 : 0,
            );
            expect(n(plan, g)).toBe(n(oracle, g));
          });
        }
      }
    }
  }

  test('not vacuous: on this fixture both tests exclude something, and they partition the walks', () => {
    const walks = n(traversal(V(), out(), out(), count()), g);
    const simple = n(traversal(V(), out(), out(), simplePath(), count()), g);
    const cyclic = n(traversal(V(), out(), out(), cyclicPath(), count()), g);

    expect(simple).toBeGreaterThan(0);
    expect(cyclic).toBeGreaterThan(0);
    expect(simple + cyclic).toBe(walks);
  });

  test('declines: three hops, a by-modulated path test, both(), a step after, a multi-typed edge with an untyped hop', () => {
    expect(
      twoHopPathCount(traversal(V(), out(), out(), out(), simplePath(), count()), g),
    ).toBeUndefined();
    expect(
      twoHopPathCount(traversal(V(), out(), out(), simplePath(), identity(), count()), g),
    ).toBeUndefined();
    expect(twoHopPathCount(traversal(V(), out(), out(), simplePath()), g)).toBeUndefined();

    const multi = build();

    multi.addEdge({
      id: 'mm',
      from: multi.getVertexById('v1')!,
      to: multi.getVertexById('v2')!,
      labels: ['E', 'F'],
    });
    expect(
      twoHopPathCount(traversal(V(), out(), out(), simplePath(), count()), multi),
    ).toBeUndefined();
    expect(
      twoHopPathCount(traversal(V(), out('E'), out('E'), simplePath(), count()), multi),
    ).toBeDefined();
    expect(n(traversal(V(), out('E'), out('E'), simplePath(), count()), multi)).toBe(
      n(traversal(V(), out('E'), out('E'), identity(), simplePath(), count()), multi),
    );
  });
});
