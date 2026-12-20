/**
 * Item 2915 — on an ELEMENT stream, `where(values(k…))` / `filter(values(k…))` is rewritten to `hasKey(k…)`:
 * the sub-plan yields exactly when one of the keys is in the bag, which is `hasKey`'s own test (ANY-of for
 * several keys on both sides).
 *
 * Answers are checked against brute force over the bag. The guard is checked where it matters:
 *
 * - after `properties()` the stream holds `{key, value}` objects, on which `hasKey` matches by KEY while
 *   `values(k)` yields nothing. The rewrite must not fire there, and the answer must stay the sub-plan's
 *   (nothing passes).
 * - bare `values()` has no `hasKey` form and must stay a `where`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  count,
  effectivePlan,
  filter,
  out,
  properties,
  toArray,
  traversal,
  values,
  where,
} from '../../index.js';

const g = new Graph();
const M = 40;

const propsOf = (i: number): Record<string, unknown> => {
  switch (i % 5) {
    case 0:
      return { k: i };
    case 1:
      return { n: i };
    case 2:
      return { k: null, n: i };
    case 3:
      return {};
    default:
      return { k: i, n: i };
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

/** k-hop far vertices whose bag holds ANY of `keys`, counted with multiplicity. */
const brute = (hops: number, keys: readonly string[]): number => {
  let n = 0;

  const walk = (id: string, depth: number): void => {
    const v = g.getVertexById(id)!;

    if (depth === hops) {
      n += keys.some((k) => k in v.properties) ? 1 : 0;

      return;
    }

    for (const e of v.adjFrom?.get('E') ?? []) {
      walk(e.to.id, depth + 1);
    }
  };

  for (const v of g.verticesById.values()) {
    walk(v.id, 0);
  }

  return n;
};

const kinds = (plan: Parameters<typeof effectivePlan>[0]): string[] =>
  effectivePlan(plan, g, false).steps.map((s) => s.kind);

const hopsOf = (k: number) => Array.from({ length: k }, () => out('E'));

describe('where(values(k)) on elements is hasKey(k) (item 2915)', () => {
  for (const depth of [0, 1, 2, 3]) {
    test(`${depth} hops: where / filter of values(k) and values(k, n) count the brute-force presence`, () => {
      for (const keys of [['k'], ['n'], ['k', 'n'], ['nope']]) {
        const want = brute(depth, keys);

        expect(
          toArray(traversal(V(), ...hopsOf(depth), where(values(...keys)), count()), g),
        ).toStrictEqual([want]);
        expect(
          toArray(traversal(V(), ...hopsOf(depth), filter(values(...keys)), count()), g),
        ).toStrictEqual([want]);
      }
    });
  }

  test('not vacuous: a stored null is PRESENT, and keys are ANY-of', () => {
    expect(brute(0, ['k'])).toBe(24);
    expect(brute(0, ['k', 'n'])).toBe(32);
  });

  test('THE PLAN: rewritten on elements, NOT after properties(), NOT for bare values()', () => {
    expect(kinds(traversal(V(), out('E'), where(values('k')), count()))).toContain('hasKey');
    expect(kinds(traversal(V(), properties(), where(values('k')), count()))).not.toContain(
      'hasKey',
    );
    expect(kinds(traversal(V(), out('E'), where(values()), count()))).not.toContain('hasKey');
  });

  test("after properties() the ANSWER stays the sub-plan's: values(k) yields nothing on a property", () => {
    expect(toArray(traversal(V(), properties(), where(values('k')), count()), g)).toStrictEqual([
      0,
    ]);
  });
});
