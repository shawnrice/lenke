/**
 * Item 2911 — `coalesce(values(a), values(b), …)` as a hop-chain projection: the first PRESENT key's value
 * per far vertex, or nothing.
 *
 * Oracle: `identity()` before the `coalesce` declines the whole chain, so `coalesceStep` answers. Rows
 * compare as a multiset over vertices with the first key, the second only, both, neither, and a stored
 * `null` (present, so it IS the answer and must not fall through to the next option).
 *
 * The one convention the fusion shares with the walk's single-key `values(k)` and NOT with the generic
 * step: a key STORING `undefined` drops (the walk drops an `undefined` pick). That is pinned here as the
 * SAME behaviour as the fused `values(k)`, so the two cannot drift apart unnoticed.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { hopChainValuesShortcut } from '../../executor/traverse/hop-chain-values.js';
import {
  V,
  coalesce,
  constant,
  count,
  groupCount,
  gt,
  identity,
  is,
  out,
  pipe,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (withUndefined: boolean): Graph => {
  const g = new Graph();
  const M = 60;

  for (let i = 0; i < M; i += 1) {
    const props: Record<string, unknown> = {};

    switch (i % 5) {
      case 0:
        props.a = i;
        break;
      case 1:
        props.b = i * 10;
        break;
      case 2:
        props.a = i;
        props.b = -i;
        break;
      case 3:
        props.a = null;
        // A SENTINEL no other vertex can hold (an earlier `7` collided with `a = i` at i = 7).
        props.b = 777;
        break;
      default:
        if (withUndefined) {
          props.a = undefined;
        }
    }

    g.addVertex({ id: `v${i}`, labels: ['T'], properties: props });
  }

  for (let i = 0; i < M; i += 1) {
    for (const d of [1, 2]) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 13 + d * 7) % M}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build(false);
const hops = (k: number) => Array.from({ length: k }, () => out('E'));
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('coalesce(values…) as a hop-chain projection (item 2911)', () => {
  const FORMS: [string, () => unknown][] = [
    ['coalesce(values(a), values(b))', () => coalesce(values('a'), values('b'))],
    ['coalesce(values(b), values(a))', () => coalesce(values('b'), values('a'))],
    [
      'coalesce(values(nope), values(a), values(b))',
      () => coalesce(values('nope'), values('a'), values('b')),
    ],
    ['coalesce(values(nope))', () => coalesce(values('nope'))],
    // Item 2971: a `constant` option ALWAYS yields, so `coalesce` stops there.
    ['coalesce(values(a), constant(-1))', () => coalesce(values('a'), constant(-1))],
    ['coalesce(values(nope), constant(d))', () => coalesce(values('nope'), constant('d'))],
    ['coalesce(constant(5), values(a))', () => coalesce(constant(5), values('a'))],
    ['coalesce(values(b), constant(null))', () => coalesce(values('b'), constant(null))],
  ];

  // Item 3070: ONE hop too, which reaches this walk only for a `coalesce` / `choose` projection.
  for (const depth of [1, 2, 3]) {
    for (const [name, make] of FORMS) {
      test(`${depth} hops, ${name}: rows, sum-free count and groupCount match the generic path`, () => {
        const fused = toArray(traversal(V(), ...hops(depth), make() as never), g);
        const generic = toArray(traversal(V(), ...hops(depth), identity(), make() as never), g);

        expect(bag(fused)).toStrictEqual(bag(generic));
        expect(toArray(traversal(V(), ...hops(depth), make() as never, count()), g)).toStrictEqual([
          generic.length,
        ]);

        const [m] = toArray(traversal(V(), ...hops(depth), make() as never, groupCount()), g) as [
          Map<unknown, number>,
        ];

        expect(m.size).toBe(new Set(generic.map((r) => JSON.stringify(r))).size);
      });
    }
  }

  test('a constant default under sum() equals the generic path (item 2971)', () => {
    // Item 3070: ONE hop too, which reaches this walk only for a `coalesce` / `choose` projection.
    for (const depth of [1, 2, 3]) {
      const fused = toArray(
        traversal(V(), ...hops(depth), coalesce(values('a'), constant(-1)), sum()),
        g,
      );
      const generic = toArray(
        traversal(V(), ...hops(depth), identity(), coalesce(values('a'), constant(-1)), sum()),
        g,
      );

      expect(fused).toStrictEqual(generic);
    }
  });

  test('the constant default is not vacuous: it fills the vertices without the key', () => {
    const rows = toArray(traversal(V(), ...hops(2), coalesce(values('a'), constant(-1))), g);

    expect(rows).toContain(-1);
  });

  test("a stored null IS the first option's answer: it does not fall through", () => {
    const rows = toArray(traversal(V(), ...hops(2), coalesce(values('a'), values('b'))), g);

    expect(rows).toContain(null);
    expect(rows).not.toContain(777);
  });

  test('a stored `undefined` drops exactly as the fused `values(k)` drops it', () => {
    const gu = build(true);
    const viaCoalesce = toArray(traversal(V(), ...hops(2), coalesce(values('a')), count()), gu);
    const viaValues = toArray(traversal(V(), ...hops(2), values('a'), count()), gu);

    expect(viaCoalesce).toStrictEqual(viaValues);
  });

  test('THE ROUTE: only options that are each one single-key `values` are fused', () => {
    const route = (step: unknown) =>
      hopChainValuesShortcut(traversal(V(), out('E'), out('E'), step as never), g);

    expect(route(coalesce(values('a'), values('b')))).toBeDefined();
    // Item 2971 ADMITS a constant option (it was declined here at item 2911); `constant(undefined)` stays out —
    // the generic path emits it, while the walk drops an `undefined` pick.
    expect(route(coalesce(values('a'), constant(0)))).toBeDefined();
    expect(route(coalesce(values('a'), constant(undefined)))).toBeUndefined();
    // Item 3070: ONE hop is taken for a `coalesce` projection, and still left to the one-hop rungs otherwise.
    expect(
      hopChainValuesShortcut(traversal(V(), out('E'), coalesce(values('a'), constant(0))), g),
    ).toBeDefined();
    expect(hopChainValuesShortcut(traversal(V(), out('E'), values('a')), g)).toBeUndefined();
    expect(route(coalesce(values('a', 'b')))).toBeUndefined();
    expect(route(coalesce(values('a'), values('b'), out('E')))).toBeUndefined();
    // A MULTI-STEP option that STARTS with `values` must decline too: fusing it would drop the `is`.
    // (A mutant removing the one-step check survived until this line existed.)
    expect(route(coalesce(pipe(values('a'), is(gt(3))), values('b')))).toBeUndefined();

    const twoStep = () => coalesce(pipe(values('a'), is(gt(3))), values('b'));

    expect(bag(toArray(traversal(V(), ...hops(2), twoStep() as never), g))).toStrictEqual(
      bag(toArray(traversal(V(), ...hops(2), identity(), twoStep() as never), g)),
    );
    expect(
      toArray(traversal(V(), ...hops(2), coalesce(values('a'), constant(0)), sum()), g),
    ).toHaveLength(1);
  });
});
