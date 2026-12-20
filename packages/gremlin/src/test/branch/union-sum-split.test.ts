import { describe, expect, test } from 'bun:test';

/**
 * Item 3120: `<pure prefix>.union(<pure branches>).sum()` is the sum of each branch's own sum. ORACLE: the same traversal
 * with `identity()` between the union and the sum, which breaks the adjacency the split needs, so the general path
 * answers. Values: integers, absent keys, a branch that walks further, an all-empty union, and a STRING value, whose
 * sum raises on both paths.
 */
import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { V, both, has, identity, out, sum, traversal, union, values } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: ['P'],
      properties: i % 4 === 1 ? { n: i } : { n: i, k: (i * 7) % 11 },
    });
  }

  let seed = 5;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return seed >>> 8;
  };

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${next() % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const answer = (g: Graph, t: unknown): string => {
  try {
    return JSON.stringify([...run(t as never, g)]);
  } catch (error) {
    return `raises: ${String(error)}`;
  }
};

describe('a pure union under sum() is its branches summed (item 3120)', () => {
  const g = build();
  const cases: [string, unknown[], unknown[]][] = [
    ['out().union(values(n), values(k)).sum()', [V(), out('E')], [values('n'), values('k')]],
    ['both().union(values(k), values(n)).sum()', [V(), both('E')], [values('k'), values('n')]],
    [
      'out().out().union(values(n), values(k)).sum()',
      [V(), out('E'), out('E')],
      [values('n'), values('k')],
    ],
    [
      'V().has(k,3).union(values(n), out().values(n)).sum()',
      [V(), has('k', 3)],
      [values('n'), traversal(out('E'), values('n'))],
    ],
    [
      'out().union(values(q), values(r)).sum()  (all empty)',
      [V(), out('E')],
      [values('q'), values('r')],
    ],
  ];

  for (const [name, prefix, branches] of cases) {
    test(name, () => {
      const fast = answer(
        g,
        traversal(...(prefix as never[]), union(...(branches as never[])), sum()),
      );
      const slow = answer(
        g,
        traversal(...(prefix as never[]), union(...(branches as never[])), identity(), sum()),
      );

      expect(fast).toBe(slow);
    });
  }

  test('a string value raises on both paths', () => {
    const s = build();

    s.getVertexById('v3')!.setProperty('k', 'x');

    const fast = answer(s, traversal(V(), out('E'), union(values('n'), values('k')), sum()));
    const slow = answer(
      s,
      traversal(V(), out('E'), union(values('n'), values('k')), identity(), sum()),
    );

    expect(fast).toBe(slow);
  });
});
