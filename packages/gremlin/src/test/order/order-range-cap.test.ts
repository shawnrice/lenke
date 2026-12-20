import { describe, expect, test } from 'bun:test';

/**
 * Item 2970: `order()` then a global `range(a, b)` is a top-`b` sort (the cap item 1574 gave `take`). Item 1574
 * declined it to avoid an off-by-one that silently drops rows, so the bound is PINNED here: every page, including
 * ones that start, end or straddle a run of TIES, must equal the uncapped sort's page.
 *
 * ORACLE: an `identity()` between the `order` and the `range`, which leaves the order uncapped.
 */
import { Graph } from '@lenke/core';

import { fuseOrderTake } from '../../executor/index.js';
import { Order, V, identity, order, out, range, toArray, traversal, values } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  // Heavy TIES: `n` takes five values, so every page boundary below falls inside a run of equal keys.
  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: i % 5, m: i } });
  }

  for (let i = 0; i < 40; i += 1) {
    for (const d of [1, 7]) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 3 + d) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const PAGES: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 1],
  [0, 10],
  [3, 3],
  [5, 12],
  [10, 20],
  [15, 16],
  [17, 33],
  [70, 80],
  [79, 81],
  [0, 200],
];

/**
 * Item 3512: the rows inside one run of equal `n` come in unspecified order (CLAUDE.md, cross-engine identity is
 * content, decided 2026-11-22), and `m` exposes it. Since `n = m % 5`, each run of equal `n` is sorted by `m`. The
 * `n` sequence and each run's MEMBERS stay positional, so a page boundary that drops or adds a row is still caught.
 * Item 3512's weighted page now answers `range(0, 200)`, which cuts no tie, in its own walk order.
 */
const tieRuns = (ms: unknown[]): number[] => {
  const out: number[] = [];
  let start = 0;

  for (let i = 1; i <= ms.length; i += 1) {
    if (i === ms.length || (ms[i] as number) % 5 !== (ms[start] as number) % 5) {
      out.push(...(ms.slice(start, i) as number[]).toSorted((x, y) => x - y));
      start = i;
    }
  }

  return out;
};

describe('order().range(a, b) is a top-b sort, pinned at the boundaries (item 2970)', () => {
  const g = build();

  for (const [a, b] of PAGES) {
    for (const desc of [false, true]) {
      test(`out x2 order().by(n${desc ? ', desc' : ''}).range(${a}, ${b}) — elements, then their m`, () => {
        const by = () => (desc ? order().by('n', Order.desc) : order().by('n'));
        const capped = traversal(V(), out('E'), out('E'), by(), range(a, b), values('m'));
        const oracle = traversal(
          V(),
          out('E'),
          out('E'),
          by(),
          identity(),
          range(a, b),
          values('m'),
        );

        expect(tieRuns(toArray(capped, g))).toEqual(tieRuns(toArray(oracle, g)));
      });

      test(`values(n).order(${desc ? 'desc' : 'asc'}).range(${a}, ${b}) — bare values`, () => {
        const ord = () => (desc ? order().by(Order.desc) : order());
        const capped = traversal(V(), out('E'), values('n'), ord(), range(a, b));
        const oracle = traversal(V(), out('E'), values('n'), ord(), identity(), range(a, b));

        expect(toArray(capped, g)).toEqual(toArray(oracle, g));
      });
    }
  }

  test('the cap is the range END, and an open-ended range is not capped', () => {
    const capOf = (plan: ReturnType<typeof traversal>): unknown =>
      (fuseOrderTake(plan).steps.find((s) => s.kind === 'order') as { cap?: number }).cap;

    expect(capOf(traversal(V(), order().by('n'), range(5, 12)))).toBe(12);
    expect(capOf(traversal(V(), order().by('n'), range(5, -1)))).toBeUndefined();
  });

  test('not vacuous: the pages differ, and the ties make the order within a key observable', () => {
    const page = (a: number, b: number) =>
      toArray(traversal(V(), out('E'), out('E'), order().by('n'), range(a, b), values('m')), g);

    expect(page(0, 10)).not.toEqual(page(10, 20));
    expect(new Set(page(0, 10)).size).toBeGreaterThan(1);
  });
});
