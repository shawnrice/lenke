/**
 * Item 3058 — on an ELEMENT stream, `where(values(k).is(p))` / `filter(values(k).is(p))` is rewritten to `has(k, p)`:
 * `values(k)` emits at most one value per element (item 1314), so the sub-plan yields exactly when that value passes
 * `p`. `out()x2.where(values(k).is(gt(50))).count()` read 6785 ms against `has(k, …)`'s ~11 at 200,000 vertices.
 *
 * The ORACLE is the same sub-plan with a trailing `identity()`, which neither fold matches, so it runs as a `where`.
 * The bag holds a number, a STRING, a stored NULL, an ARRAY and an absent key, and the predicates cover a range, an
 * equality, `within` and `neq` (which a missing key must not pass).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  count,
  effectivePlan,
  eq,
  filter,
  gt,
  identity,
  is,
  neq,
  not,
  out,
  properties,
  toArray,
  traversal,
  values,
  where,
  within,
  without,
} from '../../index.js';

const g = new Graph();
const M = 40;

const propsOf = (i: number): Record<string, unknown> => {
  switch (i % 6) {
    case 0:
      return { k: i };
    case 1:
      return { k: String(i) };
    case 2:
      return { k: null, n: i };
    case 3:
      return {};
    case 4:
      return { k: [i, i + 1] };
    default:
      return { k: i % 4, n: i };
  }
};

for (let i = 0; i < M; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['T'], properties: propsOf(i) });
}

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + d * 3) % M}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const ids = (t: ReturnType<typeof traversal>): string[] =>
  toArray(t, g)
    .map((v) => (v as { id: string }).id)
    .sort();

const PREDS = [
  ['gt(10)', () => is(gt(10))],
  ['eq(2)', () => is(eq(2))],
  ['eq("6")', () => is(eq('6'))],
  ['within(1,2,30)', () => is(within(1, 2, 30))],
  ['neq(3)', () => is(neq(3))],
] as const;

describe('where / filter (values(k).is(p)) on elements is has(k, p) (item 3058)', () => {
  for (const [name, pred] of PREDS) {
    test(`where(values(k).is(${name})) matches the unfused sub-plan, at the source and after hops`, () => {
      for (const wrap of [where, filter]) {
        const fused = (...pre: Parameters<typeof traversal>) =>
          traversal(...pre, wrap(traversal(values('k'), pred())));
        const oracle = (...pre: Parameters<typeof traversal>) =>
          traversal(...pre, wrap(traversal(values('k'), pred(), identity())));

        expect(ids(fused(V()))).toEqual(ids(oracle(V())));
        expect(ids(fused(V(), out('E'), out('E')))).toEqual(ids(oracle(V(), out('E'), out('E'))));
        expect(
          toArray(traversal(V(), out('E'), wrap(traversal(values('k'), pred())), count()), g),
        ).toEqual(
          toArray(
            traversal(V(), out('E'), wrap(traversal(values('k'), pred(), identity())), count()),
            g,
          ),
        );
      }
    });
  }

  test('ITEM 1314 WRONG ANSWER: values(k).is(<negated>).count() keeps a MISSING key out, as the unfused path does', () => {
    // `values(k)` emits nothing for a vertex lacking `k`, so it cannot pass any predicate. Item 1314's fold rewrote this
    // to `has(k, p).count()`, and lenke's `has` admits a missing key under `neq` / `without` (items 2488 / 2489, an open
    // owner question), so it counted those vertices: 5 against 4 on a six-vertex graph. The fold now puts a
    // `hasKey(k)` in front for any predicate outside the key-required set.
    for (const p of [neq(3), without(3, 7), not(eq(3))]) {
      expect(toArray(traversal(V(), values('k'), is(p), count()), g)).toEqual(
        toArray(traversal(V(), values('k'), is(p), identity(), count()), g),
      );
      expect(
        toArray(traversal(V(), out('E'), where(traversal(values('k'), is(p))), count()), g),
      ).toEqual(
        toArray(
          traversal(V(), out('E'), where(traversal(values('k'), is(p), identity())), count()),
          g,
        ),
      );
    }
  });

  test('not vacuous: the predicates split the vertices', () => {
    const passed = ids(traversal(V(), where(traversal(values('k'), is(gt(10))))));

    expect(passed.length).toBeGreaterThan(0);
    expect(passed.length).toBeLessThan(M);
  });

  test('the plan: the wrapper becomes has(k, p); several keys and the properties() stream decline', () => {
    const kinds = (t: ReturnType<typeof traversal>): string[] =>
      effectivePlan(t, g, false).steps.map((s) => s.kind);

    expect(kinds(traversal(V(), where(traversal(values('k'), is(gt(10)))), count()))).not.toContain(
      'where',
    );
    expect(
      kinds(traversal(V(), where(traversal(values('k', 'n'), is(gt(10)))), count())),
    ).toContain('where');
    expect(
      kinds(traversal(V(), properties('k'), where(traversal(values('k'), is(gt(10)))), count())),
    ).toContain('where');
  });
});
