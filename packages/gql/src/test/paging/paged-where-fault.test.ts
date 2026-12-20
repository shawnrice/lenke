/**
 * Item 3314: a FILTER that raises on a row a page would discard must still raise. The general path filters (and groups)
 * EVERY row before it sorts and pages, so any rung that prunes rows under `ORDER BY … LIMIT` must not skip a raise.
 * Item 3313 fixed one rung that did (the start-pruned page, since item 3308); this pins the rule across the page shapes
 * the rungs reach, each checked against the same query WITHOUT its page, on a plain and a range-indexed graph.
 *
 * The fixture's raising value sits on the LOWEST `n`, so a DESC page would prune it first: `v0.s` and `e0.ws` are the
 * string `'x'`, and `v17 -> v0` puts it on a FAR end too.
 *
 * NOT pinned here, by design (item 610): a faulting PROJECTED item under a window does not raise, because the windowed
 * general path projects only the survivors (item 604 measured both engines answering). Two rows below pin that half too,
 * so the test documents where the line is.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (indexed: boolean): Graph => {
  const g = new Graph();
  const vs = [];

  for (let i = 0; i < 40; i += 1) {
    vs.push(
      g.addVertex({
        id: `v${i}`,
        labels: ['Q'],
        properties: { n: i, s: i === 0 ? 'x' : i, k: i % 5 },
      }),
    );
  }

  for (let i = 0; i < 40; i += 1) {
    g.addEdge({
      id: `e${i}`,
      from: vs[i],
      to: vs[(i * 7 + 1) % 40],
      labels: ['E'],
      properties: { w: i, ws: i === 0 ? 'x' : i },
    });
  }

  if (indexed) {
    g.createIndex({ on: 'vertex', kind: 'range', keys: ['n'] });
  }

  return g;
};

const RAISING = [
  'MATCH (a:Q) WHERE a.s + 1 > 0 RETURN a.n AS x ORDER BY x DESC LIMIT 2',
  'MATCH (a:Q) WHERE a.s + 1 > 0 RETURN a ORDER BY a.n DESC LIMIT 2',
  'MATCH (a:Q) WHERE a.s + 1 > 0 RETURN a.n AS x ORDER BY x DESC OFFSET 1 LIMIT 1',
  'MATCH (a:Q) WHERE a.s + 1 > 0 RETURN a.k AS k, count(*) AS c ORDER BY k LIMIT 1',
  'MATCH (a:Q) WHERE a.s + 1 > 0 WITH a ORDER BY a.n DESC LIMIT 2 RETURN a.n AS x',
  'MATCH (a:Q) WITH a WHERE a.s + 1 > 0 RETURN a.n AS x ORDER BY x DESC LIMIT 2',
  'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE b.s + 1 > 0 } RETURN a.n AS x ORDER BY x DESC LIMIT 2',
  // Item 3313's shape: a FAR-end fault on a start the start-keyed page prunes.
  'MATCH (a:Q)-[:E]->(b) WHERE b.s + 1 > 0 RETURN a.n AS x ORDER BY x DESC LIMIT 2',
  'MATCH (a:Q)-[:E]->(b) WHERE b.s + 1 > 0 RETURN a.n AS x, b.n AS y ORDER BY x DESC, y LIMIT 2',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE b.s + 1 > 0 RETURN a.n AS x ORDER BY x DESC LIMIT 2',
  'MATCH (a:Q)-[:E]->(b) WHERE b.s + 1 > 0 RETURN a.n AS x, b.n AS y ORDER BY y DESC LIMIT 2',
  'MATCH (a:Q)-[r:E]->(b) WHERE r.ws + 1 > 0 RETURN a.n AS x ORDER BY x DESC LIMIT 2',
  'MATCH (a:Q)-[:E]->(b) WHERE a.s + 1 > 0 RETURN a.n AS x, count(*) AS c ORDER BY x DESC LIMIT 2',
  'MATCH (a:Q)-[:E]->(b) WHERE b.s + 1 > 0 RETURN DISTINCT a.n AS x ORDER BY x DESC LIMIT 2',
  'MATCH (a:Q)-[:E]->{1,2}(b) WHERE a.s + 1 > 0 RETURN a.n AS x ORDER BY x DESC LIMIT 2',
  // A grouped page whose AGGREGATE raises in a group the page discards (item 3313's J8 refutation).
  'MATCH (a:Q)-[:E]->(b) RETURN a.n AS x, sum(b.s) AS t ORDER BY x DESC LIMIT 2',
];

const unpaged = (q: string): string => q.replace(/ (OFFSET \d+ )?LIMIT \d+/, '');

describe('a filter that raises on a row the page discards still raises (item 3314)', () => {
  for (const indexed of [false, true]) {
    const g = build(indexed);

    for (const q of RAISING) {
      test(`${indexed ? 'indexed: ' : ''}${q}`, () => {
        expect(() => query(g, unpaged(q))).toThrow();
        expect(() => query(g, q)).toThrow();
      });
    }

    test(`${indexed ? 'indexed: ' : ''}item 610's half: a faulting PROJECTED item under a window answers`, () => {
      for (const q of [
        'MATCH (a:Q) RETURN a.n AS x, a.s + 1 AS y ORDER BY x DESC LIMIT 2',
        'MATCH (a:Q)-[:E]->(b) RETURN a.n AS x, b.s + 1 AS y ORDER BY x DESC LIMIT 2',
      ]) {
        expect(() => query(g, unpaged(q))).toThrow();
        expect(query(g, q)).toHaveLength(2);
      }
    });
  }
});
