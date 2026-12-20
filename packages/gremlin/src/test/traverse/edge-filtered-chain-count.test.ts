import { describe, expect, test } from 'bun:test';

/**
 * Item 2963: a hop chain whose EDGES are filtered (`outE(T).has(k, p).inV()`, two segments or more) under
 * `count()`, from forward walk counts.
 *
 * ORACLE: the same traversal with an `identity()` between the first two segments, which the shape refuses, so the
 * generic pipeline runs.
 */
import { Graph } from '@lenke/core';

import { edgeFilteredChainCount } from '../../executor/traverse/edge-filtered-chain-count.js';
import {
  Scope,
  V,
  both,
  bothE,
  count,
  gt,
  has,
  hasLabel,
  identity,
  in_ as inHop,
  inE,
  inV,
  lt,
  neq,
  optional,
  otherV,
  out,
  outE,
  outV,
  toArray,
  traversal,
} from '../../index.js';

const M = 25;

const build = (twoLabelEdge: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < M; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      // Integer weights, a stored null, some absent.
      properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : e % 5 },
    });
  };

  for (let i = 0; i < 22; i += 1) {
    edge(i, (i * 3 + 1) % 22, ['E']);
    edge(i, (i * 5 + 2) % 22, i % 2 === 0 ? ['E'] : ['F']);
    edge(i, (i * 7 + 4) % 22, ['E']);
  }

  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  if (twoLabelEdge) {
    edge(10, 11, ['E', 'F']);
  }

  return g;
};

describe('edge-filtered hop chains under count() from walk counts (item 2963)', () => {
  const g = build(false);
  const multi = build(true);
  const chains = [
    [
      'outE.has.inV x2',
      () => [
        [outE('E'), has('w', gt(1)), inV()],
        [outE('E'), has('w', gt(1)), inV()],
      ],
    ],
    ['out, inE.has.outV', () => [[out('E')], [inE('E'), has('w', lt(3)), outV()]]],
    ['bothE.has.otherV, both', () => [[bothE('E'), has('w', neq(2)), otherV()], [both('E')]]],
    ['two has, then out', () => [[outE('E'), has('w', gt(0)), has('w', lt(4)), inV()], [out('E')]]],
    [
      'unlabeled outE.has.inV x2',
      () => [
        [outE(), has('w', gt(1)), inV()],
        [outE(), has('w', gt(1)), inV()],
      ],
    ],
    [
      'F filtered then E',
      () => [
        [outE('F'), has('w', gt(0)), inV()],
        [outE('E'), inV()],
      ],
    ],
    // Item 3573: a FILTERED multi-label segment reads each named bucket in place (no per-vertex bucket array).
    [
      'outE(E,F).has.inV, outE(F,E).has.inV',
      () => [
        [outE('E', 'F'), has('w', gt(0)), inV()],
        [outE('F', 'E'), has('w', lt(4)), inV()],
      ],
    ],
    [
      'three segments',
      () => [[outE('E'), has('w', gt(1)), inV()], [out('E')], [inE('E'), has('w', lt(4)), outV()]],
    ],
  ] as const;

  for (const [name, chain] of chains) {
    for (const label of [undefined, 'Q']) {
      test(`${label === undefined ? '' : `hasLabel(${label}) `}${name}.count()`, () => {
        const head = label === undefined ? [V()] : [V(), hasLabel(label)];
        const [first, ...others] = chain();
        const fused = traversal(...head, ...first, ...others.flat(), count());
        const generic = traversal(...head, ...first, identity(), ...others.flat(), count());
        const got = edgeFilteredChainCount(fused, g);

        expect(got).not.toBeUndefined();
        expect(got).toEqual(toArray(generic, g));
        expect(toArray(fused, g)).toEqual(toArray(generic, g));
      });
    }
  }

  // Item 2969: `optional(<single hop>)` segments — a vertex the hop leaves empty-handed passes through.
  const optionals = [
    ['optional(out) alone', () => [[optional(traversal(out('E')))]]],
    ['out, optional(out)', () => [[out('E')], [optional(traversal(out('E')))]]],
    ['optional(in), out', () => [[optional(traversal(inHop('E')))], [out('E')]]],
    ['both, optional(both)', () => [[both('E')], [optional(traversal(both('E')))]]],
    ['out, optional(out(E,F))', () => [[out('E')], [optional(traversal(out('E', 'F')))]]],
    [
      'filtered, optional(out)',
      () => [[outE('E'), has('w', gt(1)), inV()], [optional(traversal(out('F')))]],
    ],
    ['optional x2', () => [[optional(traversal(out('F')))], [optional(traversal(out('F')))]]],
  ] as const;

  for (const [name, chain] of optionals) {
    for (const label of [undefined, 'Q']) {
      test(`${label === undefined ? '' : `hasLabel(${label}) `}${name}.count()`, () => {
        const head = label === undefined ? [V()] : [V(), hasLabel(label)];
        const segments = chain();
        const fused = traversal(...head, ...segments.flat(), count());
        const generic = traversal(...head, identity(), ...segments.flat(), count());
        const got = edgeFilteredChainCount(fused, g);

        expect(got).not.toBeUndefined();
        expect(got).toEqual(toArray(generic, g));
      });
    }
  }

  test('optional is not vacuous: dead ends pass through (the count exceeds the plain hop count)', () => {
    const [withOptional] = toArray(
      traversal(V(), optional(traversal(out('F'))), count()),
      g,
    ) as number[];
    const [plain] = toArray(traversal(V(), out('F'), count()), g) as number[];

    expect(withOptional).toBeGreaterThan(plain);
  });

  test('optional on the two-label graph: a multi-label optional declines; answers agree', () => {
    for (const [name, chain] of optionals) {
      const segments = chain();
      const fused = traversal(V(), ...segments.flat(), count());
      const generic = traversal(V(), identity(), ...segments.flat(), count());

      expect(`${name} ${edgeFilteredChainCount(fused, multi) === undefined}`).toBe(
        `${name} ${name.includes('E,F')}`,
      );
      expect(toArray(fused, multi)).toEqual(toArray(generic, multi));
    }
  });

  test('optional declines a two-step body', () => {
    expect(
      edgeFilteredChainCount(traversal(V(), optional(traversal(out('E'), out('E'))), count()), g),
    ).toBeUndefined();
  });

  test('not vacuous: the filter changes the count, and null / absent weights are dropped by it', () => {
    const [filtered] = toArray(
      traversal(V(), outE('E'), has('w', gt(1)), inV(), outE('E'), has('w', gt(1)), inV(), count()),
      g,
    ) as number[];
    const [unfiltered] = toArray(traversal(V(), out('E'), out('E'), count()), g) as number[];

    expect(filtered).toBeGreaterThan(0);
    expect(filtered).toBeLessThan(unfiltered);
  });

  test('an edge carrying two labels: a multi-label segment declines; the answer still agrees', () => {
    for (const [name, chain] of chains) {
      const [first, ...others] = chain();
      const fused = traversal(V(), ...first, ...others.flat(), count());
      const generic = traversal(V(), ...first, identity(), ...others.flat(), count());
      const multiLabel = name.startsWith('unlabeled') || name.includes('(E,F)');

      expect(`${name} ${edgeFilteredChainCount(fused, multi) === undefined}`).toBe(
        `${name} ${multiLabel}`,
      );
      expect(toArray(fused, multi)).toEqual(toArray(generic, multi));
    }
  });

  test('declines: one segment, no filter, the wrong move, a local count, V(id)', () => {
    for (const [i, plan] of [
      traversal(V(), outE('E'), has('w', gt(1)), inV(), count()),
      traversal(V(), outE('E'), inV(), outE('E'), inV(), count()),
      traversal(V(), outE('E'), has('w', gt(1)), outV(), out('E'), count()),
      traversal(V(), outE('E'), has('w', gt(1)), inV(), out('E'), count(Scope.local)),
      traversal(V('v1'), outE('E'), has('w', gt(1)), inV(), out('E'), count()),
    ].entries()) {
      expect(`${i} ${edgeFilteredChainCount(plan, g) === undefined}`).toBe(`${i} true`);
    }
  });
});
