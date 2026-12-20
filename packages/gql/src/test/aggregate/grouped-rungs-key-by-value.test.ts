/**
 * Item 2923 — the GROUPED RUNGS key a grouping value exactly as the general path does (item 2790's rule).
 *
 * `groupedNodeAggregate` (`node-scan.ts`), `groupedHopAggregate` and the primed grouped extremum (both
 * `grouped-hop.ts`) keyed an OBJECT by its bare `valueKey` string in the same `Map` as raw primitives. The string
 * `'[n1,n2,]'` is exactly `valueKey([1, 2])`, so that string and the list were ONE group:
 * `MATCH (a:P) RETURN a.k AS g, min(a.n)` answered a row short. Item 2790's own test forced the general path, so
 * it never reached these rungs; this one ASSERTS each rung fires, then compares it against the two-key general
 * path (`1 AS z` beside the key, which no one-key rung takes) as a multiset.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const keys: unknown[] = [
  -0,
  0,
  Number.NaN,
  Number.NaN,
  5,
  '5',
  true,
  'true',
  null,
  undefined,
  [1, 2],
  [1, 2],
  [2, 1],
  '[n1,n2,]',
  'n5',
];

const g = new Graph();

for (const [i, k] of keys.entries()) {
  const properties: Record<string, unknown> = { n: i };

  if (k !== undefined) {
    properties.k = k;
  }

  g.addVertex({ id: `v${i}`, labels: ['P'], properties });
}

for (let i = 0; i < keys.length; i += 1) {
  for (const d of [1, 3]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i + d) % keys.length}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

type Row = Record<string, unknown>;

/**
 * A multiset of rows, the `z` column dropped, NaN spelled out. `-0` reads as `0`: they are ONE group under
 * `valueKey`, and which member REPRESENTS it is the first one the walk meets (the general path itself reports
 * `-0` for one grouping and `0` for another), so it is walk order, which is unspecified (2026-11-22).
 */
const bag = (rows: readonly Row[]): string[] =>
  rows
    .map(({ z: _z, ...r }) =>
      JSON.stringify(
        Object.entries(r).sort(([a], [b]) => a.localeCompare(b)),
        (_k, v: unknown) => {
          if (typeof v === 'number' && Number.isNaN(v)) {
            return 'NaN';
          }

          return Object.is(v, -0) ? 0 : v;
        },
      ),
    )
    .sort();

const CASES: [rung: string, one: string, two: string][] = [
  [
    'groupedNodeAggregate',
    'MATCH (a:P) RETURN a.k AS g, min(a.n) AS v',
    'MATCH (a:P) RETURN a.k AS g, 1 AS z, min(a.n) AS v',
  ],
  [
    'groupedNodeAggregate',
    'MATCH (a:P) RETURN a.k AS g, count(a.n) AS v, count(*) AS c',
    'MATCH (a:P) RETURN a.k AS g, 1 AS z, count(a.n) AS v, count(*) AS c',
  ],
  [
    // Item 3045: a one-hop far-keyed group takes the level fold first; it must key by value just the same.
    'chainGroupedFoldLevels',
    'MATCH (s:P)-[:E]->(x:P) RETURN x.k AS g, sum(x.n) AS v',
    'MATCH (s:P)-[:E]->(x:P) RETURN x.k AS g, 1 AS z, sum(x.n) AS v',
  ],
  [
    // Item 3045: a one-hop far-keyed group takes the level fold first; it must key by value just the same.
    'chainGroupedFoldLevels',
    'MATCH (s:P)-[:E]->(x:P) RETURN x.k AS g, max(x.n) AS v',
    'MATCH (s:P)-[:E]->(x:P) RETURN x.k AS g, 1 AS z, max(x.n) AS v',
  ],
];

describe('the grouped rungs key one grouping value by value (item 2923)', () => {
  for (const [rung, one, two] of CASES) {
    test(`${one}: takes ${rung}, and groups exactly as the two-key general path`, () => {
      expect(routes(one)).toContain(rung);
      expect(routes(two)).not.toContain(rung);
      expect(bag(query(g, one))).toStrictEqual(bag(query(g, two)));
    });
  }

  test('not vacuous: the look-alike string and the list are separate groups, 11 in all', () => {
    const rows = query(g, CASES[0][1]);

    expect(rows).toHaveLength(11);
    expect(rows.filter((r) => r.g === '[n1,n2,]')).toHaveLength(1);
    expect(rows.filter((r) => Array.isArray(r.g) && r.g[0] === 1)).toHaveLength(1);
  });
});
