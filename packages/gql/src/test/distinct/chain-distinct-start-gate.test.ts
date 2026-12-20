import { describe, expect, test } from 'bun:test';

/**
 * Item 3413: item 2119 / 2423's `RETURN DISTINCT <far key>` level pass (`detectChainDistinctLevels`) takes a WHERE reading
 * only the START, as a per-start keep on the level walk, and DECLINES at run time when an index can seek that gate.
 * ORACLE: the general path through a READ path variable (item 3398). DISTINCT rows are compared as multisets.
 */
import { Graph } from '@lenke/core';

import { detectChainDistinctLevels } from '../../executor/aggregate/chain-fold-levels.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const rung = (text: string) => {
  const [{ clauses }] = (
    parse(text) as never as { parts: readonly { clauses: readonly never[] }[] }
  ).parts;

  return detectChainDistinctLevels(clauses, clauses.map(compileClause));
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { n: i, k: i % 6 },
    });
  }

  let e = 0;

  for (let i = 0; i < 40; i += 1) {
    for (const to of [(i * 3 + 1) % 40, (i * 7 + 2) % 40, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 4 === 0 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();
const sorted = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();
const oracleOf = (text: string): string => {
  const [head, tail] = text.split(' RETURN ');
  const where = head.includes(') WHERE ') ? ' AND path_length(p) > 0' : ' WHERE path_length(p) > 0';

  return `${head.replace('MATCH ', 'MATCH p = ')}${where} RETURN ${tail}`;
};

const CASES = [
  'MATCH (a:Q)-[:E]->(b) WHERE a.k < 3 RETURN DISTINCT b.k AS k',
  'MATCH (a)-[:E]->(b) WHERE a.k IS NULL RETURN DISTINCT b.n AS n',
  'MATCH (a:Q)-[:E]->(m)-[:F]->(b) WHERE a.n > 10 AND a.k <> 2 RETURN DISTINCT b.k AS k',
  'MATCH (a:P)<-[:E]-(b:Q) WHERE a.n < 15 RETURN DISTINCT b.k AS k',
];

describe('the DISTINCT far-key level pass takes a start-only WHERE (item 3413)', () => {
  for (const text of CASES) {
    test(text, () => {
      const fn = rung(text);

      expect(fn).not.toBeNull();
      expect(sorted(fn!(g, {})!)).toEqual(sorted(query(g, oracleOf(text))));
      expect(sorted(query(g, text))).toEqual(sorted(query(g, oracleOf(text))));
    });
  }

  test('declines at run time when an INDEX can seek the start gate, and the query still answers', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['n'] });

    const text = 'MATCH (a:Q)-[:E]->(b) WHERE a.n = 12 RETURN DISTINCT b.k AS k';

    expect(rung(text)!(indexed, {})).toBeNull();
    expect(rung(text)!(g, {})).not.toBeNull();
    expect(sorted(query(indexed, text))).toEqual(sorted(query(indexed, oracleOf(text))));
    expect(query(indexed, text).length).toBeGreaterThan(0);
  });

  test('declines a WHERE reading the far node, or one that can raise', () => {
    expect(rung('MATCH (a:Q)-[:E]->(b) WHERE b.k < 3 RETURN DISTINCT b.k AS k')).toBeNull();
    expect(
      rung('MATCH (a:Q)-[:E]->(b) WHERE CAST(a.n AS STRING) = "3" RETURN DISTINCT b.k AS k'),
    ).toBeNull();
  });

  test('not vacuous: the gate changes the far keys', () => {
    expect(sorted(query(g, CASES[0]))).not.toEqual(
      sorted(query(g, 'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.k AS k')),
    );
  });
});
