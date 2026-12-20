import { describe, expect, test } from 'bun:test';

/**
 * Item 3418: an ungrouped WHERE-less one-hop aggregate over bare relationship / end properties folds in its walk
 * (`detectEdgeHopAggregate`). ORACLE: the general path through a READ path variable (item 3398), which the rung
 * declines. Float aggregates here sum small integers, so they are exact on both paths.
 */
import { Graph } from '@lenke/core';

import { detectEdgeHopAggregate } from '../../executor/aggregate/edge-hop-aggregate.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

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

  // Item 3419: a WHERE of relationship-only and far-only conjuncts, through the lifted predicates.
  for (const text of [
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w > 1 RETURN sum(e.w) AS s',
    'MATCH (a:Q)-[e:E]->(b) WHERE b.k < 2 RETURN avg(e.w) AS m',
    'MATCH (a:P)-[e:F]->(b:Q) WHERE e.w IS NULL AND b.n > 3 RETURN count(*) AS c, max(b.n) AS m',
    'MATCH (a)<-[e:E]-(b) WHERE e.w <> 2 RETURN sum(e.w) AS s, min(b.k) AS lo',
  ]) {
    test(`filtered: ${text}`, () => {
      expect(detect(text)).not.toBeNull();
      expect(query(g, text)).toEqual(
        query(
          g,
          text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' AND path_length(p) > 0 RETURN'),
        ),
      );
    });
  }

  test('declines at run time when an INDEX can seek the edge filter or the far filter', () => {
    const edgeIndexed = build();
    const farIndexed = build();
    const plain = build();

    // A SELECTIVE value: `edgeSeek` seeds only when the index is narrow enough (`TALLY_SEEK_MARGIN`).
    for (const graph of [edgeIndexed, plain]) {
      graph.addEdge({
        id: 'rare',
        from: graph.getVertexById('v3')!,
        to: graph.getVertexById('v4')!,
        labels: ['E'],
        properties: { w: 99 },
      });
    }

    edgeIndexed.createIndex({ on: 'edge', kind: 'hash', keys: ['w'] });
    farIndexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['n'] });

    const onEdge = 'MATCH (a:Q)-[e:E]->(b) WHERE e.w = 99 RETURN sum(e.w) AS s';
    const onFar = 'MATCH (a:Q)-[e:E]->(b) WHERE b.n = 7 RETURN sum(e.w) AS s';

    expect(detect(onEdge)!(edgeIndexed, {})).toBeNull();
    expect(detect(onEdge)!(plain, {})).not.toBeNull();
    expect(detect(onFar)!(farIndexed, {})).toBeNull();
    expect(detect(onFar)!(g, {})).not.toBeNull();
    expect(query(edgeIndexed, onEdge)).toEqual(query(plain, onEdge));
    expect(query(farIndexed, onFar)).toEqual(query(g, onFar));
  });

  test('an empty input answers ONE row of empty aggregates, as the general path does', () => {
    const text = 'MATCH (a:Q)-[e:NONE]->(b) RETURN sum(e.w) AS s, max(e.w) AS m, count(*) AS c';

    expect(detect(text)).not.toBeNull();
    expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    expect(query(g, text)).toHaveLength(1);
  });

  test('declines a start / cross-variable / raising WHERE, a computed argument, collect, undirected, a key', () => {
    for (const text of [
      // Item 3419: a WHERE reading the START, two variables in one conjunct, or a conjunct that can raise.
      'MATCH (a:Q)-[e:E]->(b) WHERE a.k > 1 RETURN sum(e.w) AS s',
      'MATCH (a:Q)-[e:E]->(b) WHERE e.w < b.k RETURN sum(e.w) AS s',
      'MATCH (a:Q)-[e:E]->(b) WHERE CAST(b.n AS STRING) = "3" RETURN sum(e.w) AS s',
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
