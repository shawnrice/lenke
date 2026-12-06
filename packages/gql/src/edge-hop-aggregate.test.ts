import { describe, expect, test } from 'bun:test';

/**
 * Item 3418: an ungrouped WHERE-less one-hop aggregate over bare relationship / end properties folds in its walk
 * (`detectEdgeHopAggregate`). ORACLE: the general path through a READ path variable (item 3398), which the rung
 * declines. Float aggregates here sum small integers, so they are exact on both paths.
 */
import { Graph } from '@lenke/core';

import { detectEdgeHopAggregate } from './executor/edge-hop-aggregate.js';
import { compileClause } from './executor/rewrites.js';
import { query } from './index.js';
import { parse } from './parser.js';

const detect = (text: string) => {
  const [{ clauses }] = (
    parse(text) as never as { parts: readonly { clauses: readonly never[] }[] }
  ).parts;

  return detectEdgeHopAggregate(clauses, clauses.map(compileClause));
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { n: i, k: i % 4 },
    });
  }

  let e = 0;

  for (let i = 0; i < 30; i += 1) {
    for (const to of [(i * 3 + 1) % 30, (i * 7 + 2) % 30, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 4 === 0 ? 'F' : 'E'],
        // A missing `w` on some edges, a null on others: both skipped by the aggregates.
        properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : e % 5 },
      });
    }
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' WHERE path_length(p) > 0 RETURN');

const CASES = [
  // The single-aggregate inline path.
  'MATCH (a:Q)-[e:E]->(b) RETURN sum(e.w) AS s',
  'MATCH (a:P)-[e:E]->(b) RETURN max(e.w) AS m',
  'MATCH (a)-[e:F]->(b) RETURN count(e.w) AS c',
  'MATCH (a:Q)<-[e:E]-(b:Q) RETURN avg(e.w) AS m',
  'MATCH (a:P)-[e:E]->(b:Q) RETURN min(b.k) AS m',
  'MATCH (a:Q)-[e:E]->(b) RETURN sum(a.n) AS s',
  // A count(*) beside ONE aggregate still takes the inline path, whose edge tally answers it.
  'MATCH (a:Q)-[e:E]->(b:P) RETURN count(*) AS c, max(e.w) AS m',
  // The generic path: several aggregates, a count(*) beside them.
  'MATCH (a:Q)-[e:E]->(b) RETURN sum(e.w) AS s, min(b.n) AS lo, count(*) AS c, max(a.k) AS hi',
];

describe('an ungrouped WHERE-less one-hop aggregate folds in its walk (item 3418)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(detect(text)).not.toBeNull();
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    });
  }

  test('an empty input answers ONE row of empty aggregates, as the general path does', () => {
    const text = 'MATCH (a:Q)-[e:NONE]->(b) RETURN sum(e.w) AS s, max(e.w) AS m, count(*) AS c';

    expect(detect(text)).not.toBeNull();
    expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    expect(query(g, text)).toHaveLength(1);
  });

  test('declines a WHERE, a computed argument, collect, an undirected hop and a grouping key', () => {
    for (const text of [
      'MATCH (a:Q)-[e:E]->(b) WHERE e.w > 1 RETURN sum(e.w) AS s',
      'MATCH (a:Q)-[e:E]->(b) RETURN sum(e.w + 1) AS s',
      'MATCH (a:Q)-[e:E]->(b) RETURN collect(e.w) AS xs',
      'MATCH (a:Q)-[e:E]-(b) RETURN sum(e.w) AS s',
      'MATCH (a:Q)-[e:E]->(b) RETURN a.k AS k, sum(e.w) AS s',
    ]) {
      expect(detect(text)).toBeNull();
    }
  });

  test('not vacuous: the relationship type changes the sum', () => {
    expect(query(g, CASES[0])).not.toEqual(query(g, 'MATCH (a:Q)-[e:F]->(b) RETURN sum(e.w) AS s'));
  });
});
