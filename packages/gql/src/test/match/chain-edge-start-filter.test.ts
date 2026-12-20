import { describe, expect, test } from 'bun:test';

/**
 * Item 3391: item 2973's edge-variable chain fold takes clause-`WHERE` conjuncts reading ONLY the start variable, as a
 * per-start keep in the forward walk; the backward grouped walk (`detectChainStartGroupedEdgeCount`) declines them.
 *
 * ORACLE: item 2973's own — a vacuous conjunct over a MIDDLE node, which the rung refuses (it reads neither the start
 * nor one relationship variable), so the general path answers.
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
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4;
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
      properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : (e % 6) - 1 },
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

const START_FILTERS = ['a.k < 2', 'a.k IS NULL', 'a.n > 5 AND a.k <> 1', 'NOT a.k = 0'];

const SHAPES: [string, string, string][] = [
  ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', 'r.w > 0', 'count(*) AS x'],
  ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', 'r.w >= 0', 'sum(r.w) AS x'],
  ['MATCH (a)-[s:E]->(b)-[r:E]->(z)', 's.w > 0', 'max(r.w) AS x'],
  ['MATCH (a:Q)-[:E]->(b)-[:E]->(m)-[r:E]->(z)', 'r.w < 3', 'count(r.w) AS x'],
];

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

describe('a start conjunct in the edge-variable chain fold (item 3391)', () => {
  for (const [match, edgeFilter, agg] of SHAPES) {
    for (const start of START_FILTERS) {
      const text = `${match} WHERE ${start} AND ${edgeFilter} RETURN ${agg}`;

      test(text, () => {
        expect(routes(text).chainFoldLevels).not.toBeNull();

        const oracle = `${match} WHERE ${start} AND ${edgeFilter} AND ${ORACLE_NODE} RETURN ${agg}`;

        expect(routes(oracle).chainFoldLevels).toBeNull();
        expect(canon(query(g, text))).toEqual(canon(query(g, oracle)));
      });
    }
  }

  test('the grouped edge fold takes it too', () => {
    const text =
      'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) WHERE a.k < 2 RETURN z.n AS g, sum(r.w) AS s';
    const oracle =
      'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) WHERE a.k < 2 AND (b.n IS NULL OR b.n IS NOT NULL) RETURN z.n AS g, sum(r.w) AS s';

    expect(canon(query(g, text))).toEqual(canon(query(g, oracle)));
  });

  test('the START-grouped backward walk declines a start conjunct and answers the same', () => {
    const text =
      'MATCH (a:P)-[:E]->(b)-[r:E]->(z) WHERE a.k < 2 AND r.w > 0 RETURN a.n AS g, count(*) AS c';
    const oracle =
      'MATCH (a:P)-[:E]->(b)-[r:E]->(z) WHERE a.k < 2 AND r.w > 0 AND (b.n IS NULL OR b.n IS NOT NULL) RETURN a.n AS g, count(*) AS c';

    expect(canon(query(g, text))).toEqual(canon(query(g, oracle)));
  });

  test('not vacuous: the start conjunct changes the count', () => {
    const [{ x: all }] = query(
      g,
      'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) WHERE r.w > 0 RETURN count(*) AS x',
    );
    const [{ x: some }] = query(
      g,
      'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) WHERE a.k < 2 AND r.w > 0 RETURN count(*) AS x',
    );

    expect((some as number) > 0 && (some as number) < (all as number)).toBe(true);
  });
});
