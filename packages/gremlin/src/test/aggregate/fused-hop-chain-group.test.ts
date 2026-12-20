import { describe, expect, test } from 'bun:test';

/**
 * Item 2940: `<hop chain>.group().by(<key>).by(values(<v>).<reducer>())` from the FUSED hop walk.
 *
 * ORACLE: the same traversal with an `identity()` between the hops, which no fused walk takes, so it runs the
 * generic pipeline (`groupStep` over traversers). Compared as ARRAYS of the Map's entries: its first-seen order is
 * part of its answer. The fixture holds what the generic rules turn on: a stored null value (EMITTED by `values`,
 * so counted), an ABSENT value (not emitted), an ABSENT key (no bucket), a stored null key (a bucket), a bucket
 * with no value at all (`max` null, `count` 0), and a string (`sum` / `mean` RAISE, `max` / `min` compare it).
 */
import { Graph } from '@lenke/core';

import { fusedHopChainGroup } from '../../executor/index.js';
import { newContext } from '../../executor/runtime.js';
import {
  Scope,
  V,
  both,
  count,
  hasLabel,
  in_,
  group,
  identity,
  max,
  mean,
  min,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const ROWS: Record<string, unknown>[] = [
  { k: 'a', n: 1 },
  { k: 'a', n: 2 },
  { k: 'b' },
  { k: 'b' },
  { k: 'c', n: null },
  { k: 'c', n: 5 },
  { n: 7 },
  { k: null, n: 3 },
  { k: 'e', n: 2.5 },
  { k: 'a', n: 4 },
  { k: 'f', n: 0.1 },
  { k: 'f', n: 0.2 },
  // Two DISTINCT `[1, 2]` arrays: one bucket only under `groupKey`'s value equality, never by identity.
  { k: [1, 2], n: 9 },
  { k: [1, 2], n: 8 },
];

const build = (withString: boolean): Graph => {
  const g = new Graph();
  const rows = withString ? [...ROWS, { k: 'd', n: 'x' }] : ROWS;

  rows.forEach((properties, i) => {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties });
  });

  rows.forEach((_, i) => {
    for (const d of [1, 4]) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 5 + d) % rows.length}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  });

  return g;
};

const REDUCERS = { sum, max, min, mean, count } as const;

const answer = (g: Graph, plan: Parameters<typeof toArray>[0]): string => {
  try {
    const [m] = toArray(plan, g) as Map<unknown, unknown>[];

    return JSON.stringify([...m]);
  } catch (error) {
    return `RAISES ${String(error)}`;
  }
};

describe('a fused hop chain group with a values reducer (item 2940)', () => {
  for (const withString of [false, true]) {
    for (const [name, reducer] of Object.entries(REDUCERS)) {
      for (const hops of [2, 3]) {
        test(`${hops} hops, by(values(n).${name}())${withString ? ', with a string value' : ''}`, () => {
          const g = build(withString);
          const chain = Array.from({ length: hops }, () => out('E'));
          const valueBy = traversal(values('n'), (reducer as () => never)());
          const fused = answer(g, traversal(V(), ...chain, group().by('k').by(valueBy)));
          const generic = answer(
            g,
            traversal(V(), chain[0], identity(), ...chain.slice(1), group().by('k').by(valueBy)),
          );

          expect(fused).toBe(generic);
        });
      }
    }
  }

  test('not vacuous: the buckets carry real multiplicities, an empty bucket, and the null-key bucket', () => {
    const g = build(false);
    const [m] = toArray(
      traversal(
        V(),
        out('E'),
        out('E'),
        group()
          .by('k')
          .by(traversal(values('n'), count())),
      ),
      g,
    ) as Map<unknown, number>[];

    expect([...m.values()].some((c) => c > 2)).toBe(true);
    expect(m.has(null)).toBe(true);
    expect(m.get('b')).toBe(0);
  });

  describe('the gate', () => {
    const claims = (plan: Parameters<typeof toArray>[0]): boolean =>
      fusedHopChainGroup(plan, build(false), newContext(false)) !== undefined;

    test('claims each reducer over a values read', () => {
      for (const reducer of Object.values(REDUCERS)) {
        expect(
          claims(
            traversal(
              V(),
              out('E'),
              out('E'),
              group()
                .by('k')
                .by(traversal(values('n'), (reducer as () => never)())),
            ),
          ),
        ).toBe(true);
      }
    });

    test('refuses look-alikes: a scoped reducer, two keys, a step between, a single by, a path-tracking run', () => {
      for (const plan of [
        traversal(
          V(),
          out('E'),
          out('E'),
          group()
            .by('k')
            .by(traversal(values('n'), sum(Scope.local))),
        ),
        traversal(
          V(),
          out('E'),
          out('E'),
          group()
            .by('k')
            .by(traversal(values('n', 'k'), count())),
        ),
        traversal(
          V(),
          out('E'),
          out('E'),
          group()
            .by('k')
            .by(traversal(values('n'), identity(), sum())),
        ),
        traversal(V(), out('E'), out('E'), group().by('k')),
      ]) {
        expect(claims(plan)).toBe(false);
      }

      expect(
        fusedHopChainGroup(
          traversal(
            V(),
            out('E'),
            out('E'),
            group()
              .by('k')
              .by(traversal(values('n'), sum())),
          ),
          build(false),
          newContext(true),
        ),
      ).toBeUndefined();
    });
  });
});

describe('item 3087: a property key over a plain hop chain folds each vertex once with its walk count', () => {
  // Integers only (so sum / mean take the weighted fold), signed zeros for min / max, absent keys and values.
  const intGraph = (): Graph => {
    const g = new Graph();

    for (let i = 0; i < 30; i += 1) {
      const props: Record<string, unknown> = {};

      if (i % 7 !== 3) {
        props.k = i % 4;
      }

      if (i % 5 !== 2) {
        props.n = i * 3 - 40;

        if (i % 6 === 0) {
          props.n = i % 12 === 0 ? 0 : -0;
        }
      }

      g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
    }

    let e = 0;

    for (let i = 0; i < 26; i += 1) {
      for (const to of [(i * 7 + 3) % 26, (i * i + 5) % 26]) {
        e += 1;
        g.addEdge({
          id: `e${e}`,
          from: g.getVertexById(`v${i}`)!,
          to: g.getVertexById(`v${to}`)!,
          labels: ['E'],
          properties: {},
        });
      }
    }

    return g;
  };
  const g = intGraph();
  const show = (plan: Parameters<typeof toArray>[0]): string => {
    try {
      const [m] = toArray(plan, g) as Map<unknown, unknown>[];

      return JSON.stringify([...m].map(([k, v]) => [k, Object.is(v, -0) ? '-0' : v]));
    } catch (error) {
      return `raised: ${String(error)}`;
    }
  };

  for (const [cn, chain] of [
    ['out(E)', () => [out('E')]],
    ['out(E).out(E)', () => [out('E'), out('E')]],
    ['both(E).in(E)', () => [both('E'), in_('E')]],
  ] as const) {
    for (const [hn, head] of [
      ['V()', () => [V()]],
      ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
    ] as const) {
      for (const [rn, reducer] of Object.entries(REDUCERS)) {
        test(`${hn}.${cn}.group().by(k).by(values(n).${rn}())`, () => {
          const fast = traversal(
            ...head(),
            ...chain(),
            group()
              .by('k')
              .by(traversal(values('n'), reducer())),
          );
          const slow = traversal(
            ...head(),
            ...chain(),
            identity(),
            group()
              .by('k')
              .by(traversal(values('n'), reducer())),
          );

          expect(show(fast)).toBe(show(slow));
        });
      }
    }
  }
});
