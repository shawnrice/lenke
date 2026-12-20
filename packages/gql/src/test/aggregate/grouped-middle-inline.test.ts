import { describe, expect, test } from 'bun:test';

/**
 * Item 3396: the far-keyed grouped level fold (item 3045's `farGroupedFold`) retries with each MIDDLE node's element
 * `WHERE` lifted into the clause `WHERE` (item 3395's local retry). ORACLE: the same query with a PATH VARIABLE bound and READ (`path_length(p) > 0`; an unread `p` is dropped by `dropUnreadPathVar` and the fold
 * would answer the oracle too, item 3398), which
 * every chain fold refuses. Rows compare as a multiset: group order is unspecified.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const linear = (text: string) => {
  const parsed = parse(text) as never as { parts: readonly unknown[] };

  return compileLinear(parsed.parts[0] as never);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i * 3 - 20 };

    if (i % 5 !== 2) {
      properties.k = i % 4;
    }

    if (i % 6 === 1) {
      properties.s = 'x';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: ['E'],
      properties: {},
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 3 + 1) % 26);
    edge(i, (i * 7 + 2) % 26);
  }

  edge(5, 5);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const g = build();
const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

const CASES = [
  'MATCH {p}(a:Q)-[:E]->(b WHERE b.k = 1)-[:E]->(c) RETURN c.k AS g, count(*) AS x',
  'MATCH {p}(a:Q)-[:E]->(b WHERE b.k IS NOT NULL)-[:E]->(c) RETURN c.k AS g, sum(c.n) AS x',
  'MATCH {p}(a)-[:E]->(b WHERE b.k <> 2)-[:E]->(c) RETURN c.n % 3 AS g, max(c.n) AS x',
  'MATCH {p}(a:Q WHERE a.k < 2)-[:E]->(b WHERE b.k = 1)-[:E]->(m WHERE m.n > 0)-[:E]->(c) RETURN c.k AS g, count(*) AS x',
];

describe('an inline MIDDLE-node WHERE in the far-keyed grouped fold (item 3396)', () => {
  for (const shape of CASES) {
    const text = shape.replace('{p}', '');

    test(text, () => {
      expect(canon(query(g, text))).toEqual(
        canon(
          query(
            g,
            shape.replace('{p}', 'p = ').replace(' RETURN', ' WHERE path_length(p) > 0 RETURN'),
          ),
        ),
      );
      expect(linear(text).chainGroupedFoldLevels).not.toBeNull();
      expect(canon(linear(text).chainGroupedFoldLevels?.(g, {}) ?? [])).toEqual(
        canon(query(g, text)),
      );
    });
  }

  test('declines a raising middle predicate, which still raises', () => {
    const text =
      'MATCH (a:P)-[:E]->(b WHERE CAST(b.s AS INTEGER) > 1)-[:E]->(c) RETURN c.k AS g, count(*) AS x';

    expect(linear(text).chainGroupedFoldLevels).toBeNull();
    expect(() => query(g, text)).toThrow();
  });

  test('not vacuous: the middle filter changes the groups', () => {
    expect(
      canon(
        query(g, 'MATCH (a:Q)-[:E]->(b WHERE b.k = 1)-[:E]->(c) RETURN c.k AS g, count(*) AS x'),
      ),
    ).not.toEqual(
      canon(query(g, 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN c.k AS g, count(*) AS x')),
    );
  });
});
