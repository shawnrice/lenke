/**
 * Item 3202: `or(a, b, …)` in item 3177's per-vertex filter chain. ORACLE: an `identity()` appended to the first
 * branch (neither all-`has` nor a `vertexTestOf` shape, so the whole `or` declines to the generic path). The fixture
 * has missing / null / NaN / list / string values, and edges for the existence branch.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { degreeWhereCount } from '../../executor/branch/degree-where-count.js';
import {
  V,
  count,
  gt,
  has,
  hasLabel,
  identity,
  lt,
  or,
  out,
  toArray,
  traversal,
  where,
} from '../../index.js';

const N_VALUES: readonly unknown[] = [1, 5, null, Number.NaN, [3], 'x', 12, 0];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 9 !== 2) {
      properties.n = N_VALUES[i % N_VALUES.length];
    }

    if (i % 4 !== 0) {
      properties.k = i % 3;
    }

    g.addVertex({ id: `v${i}`, labels: i % 5 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 60; i += 3) {
    g.addEdge({
      id: `e${i}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + 1) % 60}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  return g;
};

type Plan = ReturnType<typeof traversal>;

const branch = (steps: unknown[], o: boolean): Plan =>
  traversal(...((o ? [...steps, identity()] : steps) as never[]));

const CASES: [string, unknown[], (o: boolean) => unknown[]][] = [
  [
    'or(has(k,1), has(n,lt(10)))',
    [],
    (o) => [branch([has('k', 1)], o), traversal(has('n', lt(10)))],
  ],
  [
    'or(has(k,0), has(n,gt(4)), has(k,2)) three branches',
    [],
    (o) => [branch([has('k', 0)], o), traversal(has('n', gt(4))), traversal(has('k', 2))],
  ],
  [
    'or(has(k,1).has(n,lt(10)), has(n,null)) conjunction branch',
    [],
    (o) => [branch([has('k', 1), has('n', lt(10))], o), traversal(has('n', null))],
  ],
  [
    'or(out(E), has(k,2)) existence branch',
    [],
    (o) => [branch([out('E')], o), traversal(has('k', 2))],
  ],
  [
    'hasLabel(Q).where(out(E)).or(has(k,1), has(k,2))',
    [hasLabel('Q'), where(traversal(out('E')))],
    (o) => [branch([has('k', 1)], o), traversal(has('n', gt(1)))],
  ],
];

describe('or(...) as a per-vertex disjunction in the filter-chain count (item 3202)', () => {
  const g = build();

  for (const [name, pre, branches] of CASES) {
    test(name, () => {
      const fast = traversal(
        V(),
        ...(pre as never[]),
        or(...(branches(false) as never[])),
        count(),
      );
      const oracle = traversal(
        V(),
        ...(pre as never[]),
        or(...(branches(true) as never[])),
        count(),
      );

      expect(degreeWhereCount(fast, g)).toBeDefined();
      expect(degreeWhereCount(oracle, g)).toBeUndefined();
      expect(toArray(fast, g)).toEqual(toArray(oracle, g));
    });
  }
});
