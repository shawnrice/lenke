/**
 * Item 3264: `<hop chain>.group().by(<key>).by(values(<v>).fold())` over the fused walk, each bucket's list in WALK
 * order. ORACLE: an `identity()` between the hops, which no fused walk takes, so `groupStep` runs over traversers.
 * The ROUTE's own value is compared (item 3258's rule), as an array of the Map's entries: bucket order and each list's
 * order are part of the answer. The fixture holds a stored null value (emitted), an absent value (not emitted, so a
 * bucket can hold an EMPTY list), an absent key (no bucket), a null key, a list key, and repeated walks to the same
 * vertex (so walk order interleaves repeats).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { fusedHopChainGroup } from '../../executor/index.js';
import { newContext } from '../../executor/runtime.js';
import {
  V,
  both,
  fold,
  group,
  hasLabel,
  identity,
  in_,
  label,
  out,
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
  { k: 'a', n: 4 },
  { k: [1, 2], n: 9 },
  { k: [1, 2], n: 8 },
];

const build = (): Graph => {
  const g = new Graph();

  ROWS.forEach((properties, i) => {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  });

  let e = 0;

  ROWS.forEach((_, i) => {
    for (const d of [1, 4, 4]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 5 + d) % ROWS.length}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  });

  return g;
};

const entries = (m: unknown): string => JSON.stringify([...(m as Map<unknown, unknown>)]);

type Chain = () => never[];

const CHAINS: [string, Chain][] = [
  ['out()', () => [out('E')] as never[]],
  ['out().out()', () => [out('E'), out('E')] as never[]],
  ['out().in()', () => [out('E'), in_('E')] as never[]],
  ['hasLabel(Q).out()', () => [hasLabel('Q'), out('E')] as never[]],
];

describe('a fused hop chain group with a values fold (item 3264)', () => {
  const g = build();

  for (const [name, chain] of CHAINS) {
    test(`V().${name}.group().by(k).by(values(n).fold())`, () => {
      const by = (): ReturnType<typeof group> =>
        group()
          .by('k')
          .by(traversal(values('n'), fold()));
      const steps = chain();
      const plan = traversal(V(), ...steps, by());
      const oracle = traversal(V(), steps[0], identity(), ...steps.slice(1), by());
      const [want] = toArray(oracle, g);
      const route = fusedHopChainGroup(plan, g, newContext(false));

      expect(route).toBeDefined();
      expect(entries(route![0])).toBe(entries(want));
      expect(entries(toArray(plan, g)[0])).toBe(entries(want));
    });
  }

  test('not vacuous: an empty list, the null-key bucket, and a repeat-interleaved list', () => {
    const [m] = toArray(
      traversal(
        V(),
        out('E'),
        group()
          .by('k')
          .by(traversal(values('n'), fold())),
      ),
      g,
    ) as Map<unknown, unknown[]>[];

    expect(m.get('b')).toEqual([]);
    expect(m.has(null)).toBe(true);
    expect([...m.values()].some((l) => l.length > 3)).toBe(true);
  });

  test('a chain the fused walk does not take (in().both()) declines, and the generic answer stands', () => {
    const by = traversal(values('n'), fold());
    const plan = traversal(V(), in_('E'), both('E'), group().by('k').by(by));

    expect(fusedHopChainGroup(plan, g, newContext(false))).toBeUndefined();
    expect(entries(toArray(plan, g)[0])).toBe(
      entries(
        toArray(traversal(V(), in_('E'), identity(), both('E'), group().by('k').by(by)), g)[0],
      ),
    );
  });

  test('a label key goes through evalBy and agrees too', () => {
    const plan = traversal(
      V(),
      out('E'),
      group()
        .by(traversal(label()))
        .by(traversal(values('n'), fold())),
    );
    const oracle = traversal(
      V(),
      out('E'),
      identity(),
      group()
        .by(traversal(label()))
        .by(traversal(values('n'), fold())),
    );

    expect(entries(toArray(plan, g)[0])).toBe(entries(toArray(oracle, g)[0]));
  });
});
