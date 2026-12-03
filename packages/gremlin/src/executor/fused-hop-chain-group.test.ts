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

import {
  Scope,
  V,
  count,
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
} from '../index.js';
import { fusedHopChainGroup } from './index.js';
import { newContext } from './runtime.js';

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
