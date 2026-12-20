/**
 * Item 3281: item 3087's weighted grouped fold takes a `T.label` / `T.id` key (token, or a bare `label()` / `id()`
 * traversal), read through `evalBy`. ORACLE: an `identity()` between the hops (no fused walk), compared as ARRAYS of the
 * Map's entries (first-seen bucket order is part of the answer). The ROUTE's own value is compared. The fixture has
 * multi-label vertices (whatever `T.label` yields for them must agree), repeated walks, missing and null values.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { fusedHopChainGroup, weightedKeyOf } from '../../executor/index.js';
import { newContext } from '../../executor/runtime.js';
import {
  T,
  V,
  constant,
  count,
  group,
  id,
  identity,
  label,
  max,
  mean,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 5 === 1) {
      props.n = null;
    } else if (i % 5 !== 0) {
      props.n = i;
    }

    const LABELS = [['P', 'Q'], ['R'], ['P'], ['P']];
    const labels = LABELS[i % 4];

    g.addVertex({ id: `v${i}`, labels, properties: props });
  }

  let e = 0;

  for (let i = 0; i < 24; i += 1) {
    for (const d of [1, 5, 5]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + d) % 24}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const entries = (m: unknown): string => JSON.stringify([...(m as Map<unknown, unknown>)]);

const KEYS = {
  'T.label': () => T.label,
  'label()': () => traversal(label()),
  'T.id': () => T.id,
  'id()': () => traversal(id()),
} as const;

const REDUCERS = { sum, count, max, mean } as const;

describe('a T.label / T.id key on the weighted grouped fold (item 3281)', () => {
  const g = build();

  for (const [kn, key] of Object.entries(KEYS)) {
    for (const [rn, reducer] of Object.entries(REDUCERS)) {
      test(`out().out().group().by(${kn}).by(values(n).${rn}())`, () => {
        const by = (): ReturnType<typeof group> =>
          group()
            .by(key())
            .by(traversal(values('n'), (reducer as () => never)()));
        const plan = traversal(V(), out('E'), out('E'), by());
        const oracle = traversal(V(), out('E'), identity(), out('E'), by());
        const [want] = toArray(oracle, g);
        const route = fusedHopChainGroup(plan, g, newContext(false));

        expect(route).toBeDefined();
        expect(entries(route![0])).toBe(entries(want));
        expect(entries(toArray(plan, g)[0])).toBe(entries(want));
      });
    }
  }

  test('the gate: a token / bare label() / id() key is weighted; a longer traversal is not', () => {
    const ctx = newContext(false);
    const keyBy = (key: Parameters<ReturnType<typeof group>['by']>[0]): unknown => {
      const step = traversal(
        V(),
        group()
          .by(key)
          .by(traversal(values('n'), sum())),
      ).steps.at(-1);

      return step?.kind === 'group' ? step.bys?.[0] : undefined;
    };

    for (const key of [T.label, T.id, traversal(label()), traversal(id())]) {
      expect(typeof weightedKeyOf(keyBy(key) as never, g, ctx)).toBe('function');
    }

    expect(
      weightedKeyOf(keyBy(traversal(label(), constant('x'))) as never, g, ctx),
    ).toBeUndefined();
  });

  test('not vacuous: the label groups differ and a multi-label vertex is in one', () => {
    const [m] = toArray(
      traversal(
        V(),
        out('E'),
        group()
          .by(T.label)
          .by(traversal(values('n'), count())),
      ),
      g,
    ) as Map<unknown, number>[];

    expect(m.size).toBeGreaterThan(1);
  });

  test('a longer key traversal is not a token key (the fused walk keeps it, answers agree)', () => {
    const by = (): ReturnType<typeof group> =>
      group()
        .by(traversal(label(), constant('x')))
        .by(traversal(values('n'), sum()));

    expect(entries(toArray(traversal(V(), out('E'), out('E'), by()), g)[0])).toBe(
      entries(toArray(traversal(V(), out('E'), identity(), out('E'), by()), g)[0]),
    );
  });
});
