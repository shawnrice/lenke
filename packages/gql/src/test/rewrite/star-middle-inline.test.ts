import { describe, expect, test } from 'bun:test';

/**
 * Item 3394: `starAsFarCount` (item 3098) takes a MIDDLE node's own element `WHERE` as the clause `WHERE` it already
 * folds, when the predicate cannot raise and reads only that node. The lift is LOCAL to the rung (a global pass
 * regressed the general matcher 35-300x). ORACLE: the same query with a PATH VARIABLE bound and READ (`path_length(p) > 0`; an unread `p` is dropped by `dropUnreadPathVar` and the fold
 * would answer the oracle too, item 3398) bound, which every chain fold
 * refuses, so the general path answers.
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
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4;
    }

    if (i % 6 === 1) {
      properties.s = 'x';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 3 + 1) % 26, ['E']);
    edge(i, (i * 7 + 2) % 26, ['E']);
  }

  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const g = build();

const CASES = [
  'MATCH {p}(a:Q)-[:E]->(b WHERE b.k IS NOT NULL)-[:E]->(c) RETURN count(*) AS c',
  'MATCH {p}(a:Q WHERE a.k < 2)-[:E]->(b WHERE b.k IS NOT NULL)-[:E]->(c) RETURN count(*) AS c',
  'MATCH {p}(a)-[:E]->(b WHERE b.k = 1)-[:E]->(m WHERE m.n > 5)-[:E]->(c) RETURN count(*) AS c',
  'MATCH {p}(a:P)-[:E]->(b WHERE b.k IS NULL OR b.k > 2)-[:E]->(c:Q) RETURN count(*) AS c',
];

describe('an inline MIDDLE-node WHERE under count(*) (item 3394)', () => {
  for (const shape of CASES) {
    const text = shape.replace('{p}', '');

    test(text, () => {
      expect(query(g, text)).toEqual(
        query(
          g,
          shape.replace('{p}', 'p = ').replace(' RETURN', ' WHERE path_length(p) > 0 RETURN'),
        ),
      );
      expect(linear(text).chainStarCount?.(g, {})).toEqual(query(g, text));
    });
  }

  test('the inline and clause spellings agree', () => {
    expect(query(g, 'MATCH (a:Q)-[:E]->(b WHERE b.k = 3)-[:E]->(c) RETURN count(*) AS c')).toEqual(
      query(g, 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE b.k = 3 RETURN count(*) AS c'),
    );
  });

  test('the rung takes the inline spelling, and declines a raising predicate or one that reads back', () => {
    expect(
      linear('MATCH (a:Q)-[:E]->(b WHERE b.k = 3)-[:E]->(c) RETURN count(*) AS c').chainStarCount,
    ).not.toBeNull();

    for (const text of [
      'MATCH (a:Q)-[:E]->(b WHERE CAST(b.s AS INTEGER) > 1)-[:E]->(c) RETURN count(*) AS c',
      'MATCH (a:Q)-[:E]->(b WHERE b.k > a.k)-[:E]->(c) RETURN count(*) AS c',
    ]) {
      expect(`${text} ${linear(text).chainStarCount === null}`).toBe(`${text} true`);
    }

    // The raising one still raises (on the non-numeric `s`), through the general path.
    expect(() =>
      query(
        g,
        'MATCH (a:P)-[:E]->(b WHERE CAST(b.s AS INTEGER) > 1)-[:E]->(c) RETURN count(*) AS c',
      ),
    ).toThrow();
  });

  test('not vacuous: the middle filter changes the count', () => {
    const [{ c: all }] = query(g, 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(*) AS c');
    const [{ c: some }] = query(
      g,
      'MATCH (a:Q)-[:E]->(b WHERE b.k = 1)-[:E]->(c) RETURN count(*) AS c',
    );

    expect((some as number) > 0 && (some as number) < (all as number)).toBe(true);
  });
});
