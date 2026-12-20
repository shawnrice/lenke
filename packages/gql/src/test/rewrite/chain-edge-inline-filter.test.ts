import { describe, expect, test } from 'bun:test';

/**
 * Item 3392: item 2973's edge-variable chain fold takes a relationship's own element `WHERE` (`[e:E WHERE e.w = 3]`)
 * as that segment's filter, when it cannot raise and reads only that relationship. ORACLE: item 2973's own — a vacuous
 * conjunct over a MIDDLE node, which the rung refuses, so the general path answers.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i, k: i % 4 },
    });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: e % 7 === 3 ? { s: 'x' } : { w: e % 9 === 4 ? null : (e % 6) - 1, s: `${e}` },
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 3 + 1) % 20, ['E']);
    edge(i, (i * 7 + 2) % 20, i % 2 === 0 ? ['E'] : ['F']);
  }

  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const ORACLE_NODE = '(b.n IS NULL OR b.n IS NOT NULL)';
const g = build();
const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

const CASES: [string, string, string][] = [
  ['MATCH (a:P)-[:E]->(b:P)-[r:E WHERE r.w > 0]->(z:P)', '', 'count(*) AS x'],
  ['MATCH (a:P)-[s:E WHERE s.w >= 1]->(b:P)-[r:E]->(z:P)', '', 'sum(r.w) AS x'],
  ['MATCH (a)-[s:E WHERE s.w < 3]->(b)-[r:E WHERE r.w IS NOT NULL]->(z)', '', 'max(r.w) AS x'],
  ['MATCH (a:Q)-[:E]->(b)-[r:E WHERE r.w <> 0]->(z)', 'a.k < 3', 'count(r.w) AS x'],
  ['MATCH (a:P)-[:E]->(b:P)-[r:E WHERE r.w > 0]->(z:P)', 'r.w < 4', 'count(*) AS x'],
];

describe('an inline relationship WHERE in the edge-variable chain fold (item 3392)', () => {
  for (const [match, where, agg] of CASES) {
    const text = `${match}${where === '' ? '' : ` WHERE ${where}`} RETURN ${agg}`;

    test(text, () => {
      const oracle = `${match} WHERE ${where === '' ? '' : `${where} AND `}${ORACLE_NODE} RETURN ${agg}`;

      expect(routes(text).chainFoldLevels).not.toBeNull();
      expect(routes(oracle).chainFoldLevels).toBeNull();
      expect(canon(query(g, text))).toEqual(canon(query(g, oracle)));
    });
  }

  test('the inline and clause spellings agree', () => {
    expect(query(g, 'MATCH (a:P)-[:E]->(b)-[r:E WHERE r.w > 0]->(z) RETURN sum(r.w) AS x')).toEqual(
      query(g, 'MATCH (a:P)-[:E]->(b)-[r:E]->(z) WHERE r.w > 0 RETURN sum(r.w) AS x'),
    );
  });

  test('declines: a predicate that can raise, one reading another variable, a user parameter', () => {
    for (const text of [
      'MATCH (a:P)-[:E]->(b)-[r:E WHERE CAST(r.s AS INTEGER) > 1]->(z) RETURN count(*) AS x',
      'MATCH (a:P)-[:E]->(b)-[r:E WHERE r.w > b.k]->(z) RETURN count(*) AS x',
      'MATCH (a:P)-[:E]->(b)-[r:E WHERE r.w > $p]->(z) RETURN count(*) AS x',
    ]) {
      expect(`${text} ${routes(text).chainFoldLevels === null}`).toBe(`${text} true`);
    }

    // And they still answer: the raising one raises on the non-numeric `s`, the cross-variable one is the general path.
    expect(() =>
      query(
        g,
        'MATCH (a:P)-[:E]->(b)-[r:E WHERE CAST(r.s AS INTEGER) > 1]->(z) RETURN count(*) AS x',
      ),
    ).toThrow();
    expect(
      query(g, 'MATCH (a:P)-[:E]->(b)-[r:E WHERE r.w > b.k]->(z) RETURN count(*) AS x'),
    ).toEqual(query(g, 'MATCH (a:P)-[:E]->(b)-[r:E]->(z) WHERE r.w > b.k RETURN count(*) AS x'));
  });

  test('not vacuous: the inline filter changes the count', () => {
    const [{ x: all }] = query(g, 'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) RETURN count(*) AS x');
    const [{ x: some }] = query(
      g,
      'MATCH (a:P)-[:E]->(b:P)-[r:E WHERE r.w > 0]->(z:P) RETURN count(*) AS x',
    );

    expect((some as number) > 0 && (some as number) < (all as number)).toBe(true);
  });
});
