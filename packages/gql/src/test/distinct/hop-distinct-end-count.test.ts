import { describe, expect, test } from 'bun:test';

/**
 * Item 3162: one hop, a key of one end, `count(DISTINCT <the other end>)`, from the CSR with a per-group stamp. ORACLE:
 * the same query with a vacuous `WHERE <end> IS NOT NULL`, which this rung refuses (another route answers). Rows are
 * compared as a sorted multiset (group order is the walk's). The fixture has PARALLEL edges, SELF loops, two edge
 * types, labelled and unlabelled ends, a MISSING key, a stored null, `-0` against `0`, and `'1'` against `1`.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectHopDistinctEndCount } from '../../executor/distinct/hop-distinct-end-count.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();
  const keys: unknown[] = [1, 2, '1', -0, 0, null, 'x', 2.5, 3];

  for (let i = 0; i < 60; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 10 !== 4) {
      properties.k = keys[i % keys.length];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const add = (from: number, to: number, label: string): void => {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [label],
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < 1 + (i % 4); j += 1) {
      add(i, (i * 13 + j * 7 + 5) % 60, j === 3 ? 'F' : 'E');
    }

    // A PARALLEL edge every 5th vertex, a SELF loop every 7th.
    if (i % 5 === 0) {
      add(i, (i * 13 + 5) % 60, 'E');
    }

    if (i % 7 === 0) {
      add(i, i, 'E');
    }
  }

  return g;
};

const rung = (text: string): ReturnType<typeof detectHopDistinctEndCount> => {
  const { parts } = parse(text) as unknown as { parts: { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parts;

  return detectHopDistinctEndCount(clauses, clauses.map(compileClause));
};

/*
 * `-0` and `0` are EQUAL, so they are one group, and the group is labelled with whichever the walk meets FIRST: the
 * general path showed `-0` for one shape where this rung showed `0`. Walk order is unspecified (`order-is-unspecified`),
 * so the representative is too, and the comparison folds `-0` to `0`. Everything else is compared exactly.
 */
const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows
    .map((r) => JSON.stringify(Object.entries(r).map(([k, v]) => [k, Object.is(v, -0) ? 0 : v])))
    .sort();

/** `[query, the distinct variable]`: the oracle adds `WHERE <it> IS NOT NULL`. */
const SHAPES: [string, string][] = [
  ['MATCH (a:P)-[:E]->(z:Q) RETURN z.k AS k, count(DISTINCT a) AS c', 'a'],
  ['MATCH (a:Q)-[:E]->(z:P) RETURN a.k AS k, count(DISTINCT z) AS c', 'z'],
  ['MATCH (a)-[:E]->(z) RETURN count(DISTINCT a) AS c, z.k AS k', 'a'],
  ['MATCH (a:Q)<-[:E]-(z) RETURN a.k AS k, count(DISTINCT z) AS c', 'z'],
  ['MATCH (a:P)<-[:E]-(z:Q) RETURN z.k AS k, count(DISTINCT a) AS c', 'a'],
  ['MATCH (a)-[]->(z:Q) RETURN z.k AS k, count(DISTINCT a) AS c', 'a'],
  ['MATCH (a)-[:E|F]->(z) RETURN z.n % 4 AS k, count(DISTINCT a) AS c', 'a'],
  ['MATCH (a:P)-[r:F]->(z) RETURN a.k AS k, count(DISTINCT z) AS c', 'z'],
  ['MATCH (a:None)-[:E]->(z) RETURN z.k AS k, count(DISTINCT a) AS c', 'a'],
];

describe('one hop, count(DISTINCT the other end) by an end key (item 3162)', () => {
  const g = build();

  for (const [text, d] of SHAPES) {
    test(text, () => {
      const oracle = text.replace(' RETURN ', ` WHERE ${d} IS NOT NULL RETURN `);

      expect(rung(text)).not.toBeNull();
      expect(rung(oracle)).toBeNull();
      expect(canon(query(g, text))).toEqual(canon(query(g, oracle)));
    });
  }

  test('declined: non-DISTINCT, a key over both ends, a read edge variable, an undirected hop, two hops', () => {
    for (const text of [
      'MATCH (a:P)-[:E]->(z) RETURN z.k AS k, count(a) AS c',
      'MATCH (a:P)-[:E]->(z) RETURN z.k + a.k AS k, count(DISTINCT a) AS c',
      'MATCH (a:P)-[r:E]->(z) RETURN r.w AS k, count(DISTINCT a) AS c',
      'MATCH (a:P)-[:E]-(z) RETURN z.k AS k, count(DISTINCT a) AS c',
      'MATCH (a:P)-[:E]->()-[:E]->(z) RETURN z.k AS k, count(DISTINCT a) AS c',
      'MATCH (a:P)-[:E]->(z) RETURN z.k AS k, count(DISTINCT z) AS c',
    ]) {
      expect(rung(text)).toBeNull();
    }
  });
});
