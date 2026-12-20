import { describe, expect, test } from 'bun:test';

/**
 * Item 3395: the `chainFoldLevels` slot retries a clause list whose MIDDLE nodes' element `WHERE`s are moved into the
 * clause `WHERE` (item 3394's local lift), when it declined the written form. ORACLE: the same query with a PATH
 * VARIABLE, which every chain fold refuses, so the general path answers.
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

const CASES = [
  'MATCH {p}(a:Q)-[:E]->(b WHERE b.k = 1)-[:E]->(c) RETURN sum(c.n) AS x',
  'MATCH {p}(a:Q)-[:E]->(b WHERE b.k IS NOT NULL)-[:E]->(c) RETURN min(c.n) AS x',
  'MATCH {p}(a)-[:E]->(b WHERE b.k <> 2)-[:E]->(c) RETURN max(c.n) AS x',
  'MATCH {p}(a:P)-[:E]->(b WHERE b.k < 3)-[:E]->(c) RETURN count(DISTINCT c) AS x',
  'MATCH {p}(a:Q WHERE a.k < 2)-[:E]->(b WHERE b.k = 1)-[:E]->(m WHERE m.n > 0)-[:E]->(c) RETURN count(c.n) AS x',
];

describe('an inline MIDDLE-node WHERE in the chain fold slot (item 3395)', () => {
  for (const shape of CASES) {
    const text = shape.replace('{p}', '');

    test(text, () => {
      expect(query(g, text)).toEqual(
        query(
          g,
          shape.replace('{p}', 'p = ').replace(' RETURN', ' WHERE path_length(p) > 0 RETURN'),
        ),
      );
      expect(linear(text).chainFoldLevels).not.toBeNull();
      expect(linear(text).chainFoldLevels?.(g, {})).toEqual(query(g, text));
    });
  }

  test('declines a raising or cross-variable middle predicate, which still answers', () => {
    for (const text of [
      'MATCH (a:Q)-[:E]->(b WHERE CAST(b.s AS INTEGER) > 1)-[:E]->(c) RETURN sum(c.n) AS x',
      'MATCH (a:Q)-[:E]->(b WHERE b.k > c.k)-[:E]->(c) RETURN sum(c.n) AS x',
    ]) {
      expect(`${text} ${linear(text).chainFoldLevels === null}`).toBe(`${text} true`);
    }

    expect(() =>
      query(
        g,
        'MATCH (a:P)-[:E]->(b WHERE CAST(b.s AS INTEGER) > 1)-[:E]->(c) RETURN sum(c.n) AS x',
      ),
    ).toThrow();
  });

  test('not vacuous: the middle filter changes the sum', () => {
    expect(
      query(g, 'MATCH (a:Q)-[:E]->(b WHERE b.k = 1)-[:E]->(c) RETURN sum(c.n) AS x'),
    ).not.toEqual(query(g, 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(c.n) AS x'));
  });
});
