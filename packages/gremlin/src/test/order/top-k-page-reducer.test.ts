// Item 3682: item 2970's top-k page (`values(k).order().range(a, b)|limit(n)`) also takes ONE bare reducer after it —
// `sum|mean|min|max|count()` — which runs as the GENERIC step over the page (`topKPage`). ORACLE: an `identity()`
// before the `order`, which the projected residual refuses, so the generic sort, page and reducer run. Each query runs
// twice. Covered: both directions, `range` and `limit`, an EMPTY page, a page past the end, and a STRING value (the
// generic `sum` raises, and so must this). The hop-prefixed shapes are the regression item 3682 found in its own probe:
// item 3263's weighted page also reads `fusableProjectedTopK`, and before it declined a tailed page it emitted the PAGE
// and dropped the reducer (`[2,3,3,…]` where the answer was `[37]`).
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  Order,
  V,
  count,
  hasLabel,
  identity,
  limit,
  max,
  mean,
  min,
  order,
  out,
  range,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (withString: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 50; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 9 !== 4) {
      properties.n = (i * 37) % 13;
    }

    if (withString && i === 6) {
      properties.n = 'x';
    }

    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let e = 0; e < 120; e += 1) {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${(e * 7) % 50}`)!,
      to: g.getVertexById(`v${(e * 13 + 5) % 50}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  return g;
};

type Step = Parameters<typeof traversal>[number];

const PREFIXES: [string, Step[]][] = [
  ['V()', []],
  ['hasLabel(Q)', [hasLabel('Q')]],
  ['out(E)', [out('E')]],
  ['hasLabel(Q).out(E)', [hasLabel('Q'), out('E')]],
];

const PAGES: [string, () => Step[]][] = [
  ['order().range(10, 20)', () => [order(), range(10, 20)]],
  ['order(desc).range(3, 9)', () => [order(Order.desc), range(3, 9)]],
  ['order().limit(5)', () => [order(), limit(5)]],
  ['order().range(5, 5) (empty)', () => [order(), range(5, 5)]],
  ['order().range(400, 410) (past the end)', () => [order(), range(400, 410)]],
];

const REDUCERS: [string, () => Step][] = [
  ['sum', () => sum()],
  ['mean', () => mean()],
  ['min', () => min()],
  ['max', () => max()],
  ['count', () => count()],
];

const settle = (steps: Step[], g: Graph): string => {
  try {
    return JSON.stringify(toArray(traversal(V(), ...steps), g));
  } catch (error) {
    return `throws ${String(error)}`;
  }
};

describe('a top-k page then one reducer (item 3682)', () => {
  for (const withString of [false, true]) {
    const g = build(withString);

    for (const [pn, prefix] of PREFIXES) {
      for (const [gn, page] of PAGES) {
        for (const [rn, red] of REDUCERS) {
          test(`${pn}.values(n).${gn}.${rn}()${withString ? ' [a string reached]' : ''}`, () => {
            const expected = settle([...prefix, values('n'), identity(), ...page(), red()], g);

            for (let rep = 0; rep < 2; rep += 1) {
              expect(settle([...prefix, values('n'), ...page(), red()], g)).toBe(expected);
            }
          });
        }
      }
    }
  }

  test('not vacuous: the reducer is applied (a sum is one row, the page is ten)', () => {
    const g = build(false);
    const page = toArray(traversal(V(), out('E'), values('n'), order(), range(10, 20)), g);
    const summed = toArray(traversal(V(), out('E'), values('n'), order(), range(10, 20), sum()), g);

    expect(page.length).toBe(10);
    expect(summed).toEqual([page.reduce((a, b) => (a as number) + (b as number), 0)]);
  });
});
