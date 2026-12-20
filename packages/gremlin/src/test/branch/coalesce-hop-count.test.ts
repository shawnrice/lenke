import { describe, expect, test } from 'bun:test';

/**
 * Item 2990: `V()[.hasLabel(L)].coalesce(<hops>, …).count()` from per-branch walk counts. ORACLE: `identity()` before
 * `count()`, which the rung refuses (it needs `count()` right after `coalesce`).
 */
import { Graph } from '@lenke/core';

import { coalesceHopCount } from '../../executor/branch/coalesce-hop-count.js';
import { normalizePlanForRun } from '../../executor/index.js';
import {
  Scope,
  V,
  both,
  coalesce,
  count,
  hasLabel,
  identity,
  in_ as inV,
  out,
  toArray,
  traversal,
} from '../../index.js';

const build = (twoType: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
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

  // Every fourth vertex has NO out-edge of type E, so its first branch is empty and `coalesce` falls through.
  for (let i = 0; i < 26; i += 1) {
    if (i % 4 !== 0) {
      edge(i, (i * 7 + 3) % 26, ['E']);
    }

    if (i % 3 === 1) {
      edge(i, (i * i + 5) % 26, ['F']);
    }
  }

  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  if (twoType) {
    edge(10, 14, ['E', 'F']);
  }

  return g;
};

type Branch = ReturnType<typeof traversal>;

const cases: [string, () => Branch[]][] = [
  ['out.out | in', () => [traversal(out('E'), out('E')), traversal(inV('E'))]],
  ['out | in', () => [traversal(out('E')), traversal(inV('E'))]],
  [
    'out.out | out(F) | in',
    () => [traversal(out('E'), out('E')), traversal(out('F')), traversal(inV('E'))],
  ],
  ['both.both | out(F)', () => [traversal(both('E'), both('E')), traversal(out('F'))]],
  ['out(F).out | in(F)', () => [traversal(out('F'), out('E')), traversal(inV('F'))]],
  ['out() | in()', () => [traversal(out()), traversal(inV())]],
  ['in.in.in alone', () => [traversal(inV('E'), inV('E'), inV('E'))]],
];

for (const twoType of [false, true]) {
  describe(`coalesce(<hops>, …).count() (item 2990), ${twoType ? 'WITH' : 'without'} a two-type edge`, () => {
    const g = build(twoType);

    for (const [name, branches] of cases) {
      for (const [sname, start] of [
        ['V()', []],
        ['V().hasLabel(Q)', [hasLabel('Q')]],
      ] as const) {
        test(`${sname}.coalesce(${name}).count()`, () => {
          expect(toArray(traversal(V(), ...start, coalesce(...branches()), count()), g)).toEqual(
            toArray(traversal(V(), ...start, coalesce(...branches()), identity(), count()), g),
          );
        });
      }
    }
  });
}

describe('the rung itself (item 2990)', () => {
  const g = build(false);
  const ask = (t: ReturnType<typeof traversal>) => coalesceHopCount(normalizePlanForRun(t), g);

  test('takes plain hop branches; refuses a filter in a branch and a step after count', () => {
    expect(
      ask(traversal(V(), coalesce(traversal(out('E'), out('E')), traversal(inV('E'))), count())),
    ).toBeDefined();
    expect(
      ask(
        traversal(V(), coalesce(traversal(out('E'), hasLabel('Q')), traversal(inV('E'))), count()),
      ),
    ).toBeUndefined();
    expect(
      ask(traversal(V(), coalesce(traversal(out('E')), traversal(inV('E'))), identity(), count())),
    ).toBeUndefined();
  });

  // `count(local)` counts INSIDE each traverser's value: one row per traverser, not a total.
  test('count(local) after coalesce is not the total', () => {
    const branches = () => [traversal(out('E'), out('E')), traversal(inV('E'))];

    expect(toArray(traversal(V(), coalesce(...branches()), count(Scope.local)), g)).toEqual(
      toArray(traversal(V(), coalesce(...branches()), identity(), count(Scope.local)), g),
    );
  });

  test('not vacuous: the first branch is empty for some starts and not for others', () => {
    const first = toArray(
      traversal(V(), coalesce(traversal(out('E'), out('E'))), count()),
      g,
    )[0] as number;
    const both2 = toArray(
      traversal(V(), coalesce(traversal(out('E'), out('E')), traversal(inV('E'))), count()),
      g,
    )[0] as number;

    expect(first).toBeGreaterThan(0);
    expect(both2).toBeGreaterThan(first);
  });
});
