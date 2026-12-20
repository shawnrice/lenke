import { describe, expect, test } from 'bun:test';

/**
 * Item 3407: item 2997's MIDDLE-node fold (`detectChainMiddleFold`) takes a WHERE reading only the START, as a
 * per-start keep on the prefix walk. ORACLE: the general path through a READ path variable (item 3398), which the
 * chain shape declines.
 */
import { Graph } from '@lenke/core';

import { detectChainMiddleFold } from '../../executor/aggregate/chain-fold-levels.js';
import { compileClause, compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const partOf = (text: string) => {
  const [part] = (parse(text) as never as { parts: readonly { clauses: readonly never[] }[] })
    .parts;

  return part;
};
const detect = (text: string) => {
  const { clauses } = partOf(text);

  return detectChainMiddleFold(clauses, clauses.map(compileClause));
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 36; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i, s: 'x' } : { n: i, k: i % 9, s: `${i}` },
    });
  }

  let e = 0;

  for (let i = 0; i < 36; i += 1) {
    for (const to of [(i * 5 + 1) % 36, (i * 11 + 4) % 36, i]) {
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
const oracleOf = (text: string): string => {
  const [head, tail] = text.split(' RETURN ');
  const where = head.includes(') WHERE ') ? ' AND path_length(p) > 0' : ' WHERE path_length(p) > 0';

  return `${head.replace('MATCH ', 'MATCH p = ')}${where} RETURN ${tail}`;
};

const CASES = [
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.k < 5 RETURN count(DISTINCT b) AS c',
  'MATCH (a)-[:E]->(b)-[:F]->(c) WHERE a.k IS NULL RETURN sum(b.n) AS s',
  'MATCH (a:P)-[:E]->(b:Q)-[:E]->(c) WHERE a.n > 10 AND a.k <> 3 RETURN min(b.k) AS m',
  // A three-hop chain, the middle at position 2.
  'MATCH (a:Q)-[:E]->(x)-[:E]->(b)-[:E]->(c) WHERE a.k >= 2 RETURN count(b) AS c',
];

describe('the middle-node fold takes a start-only WHERE (item 3407)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(detect(text)).not.toBeNull();
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    });
  }

  test('the INLINE start WHERE reaches the fold through item 3390s lift, in the chainFoldLevels slot', () => {
    const text = 'MATCH (a:Q WHERE a.k < 5)-[:E]->(b)-[:E]->(c) RETURN count(DISTINCT b) AS c';
    const slot = compileLinear(partOf(text)).chainFoldLevels;

    expect(slot?.(g, {})).toEqual(query(g, oracleOf(text)));
    expect(query(g, text)).toEqual(query(g, oracleOf(text)));
  });

  test('declines a WHERE reading another node, or one that can raise, and still answers', () => {
    for (const text of [
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE b.k < 5 RETURN count(DISTINCT b) AS c',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.k < c.k RETURN count(DISTINCT b) AS c',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE CAST(a.s AS INTEGER) > 3 RETURN count(DISTINCT b) AS c',
    ]) {
      expect(detect(text)).toBeNull();

      const run = (q: string): unknown => {
        try {
          return query(g, q);
        } catch (error) {
          return String(error);
        }
      };

      expect(run(text)).toEqual(run(oracleOf(text)));
    }
  });

  test('declines at run time when an INDEX can seek the start gate (item 3414), and still answers', () => {
    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['n'] });

    const text = 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.n = 12 RETURN count(DISTINCT b) AS c';

    expect(detect(text)!(indexed, {})).toBeNull();
    expect(detect(text)!(g, {})).not.toBeNull();
    expect(query(indexed, text)).toEqual(query(indexed, oracleOf(text)));
  });

  test('not vacuous: the start gate changes the count', () => {
    expect(query(g, CASES[0])).not.toEqual(
      query(g, 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(DISTINCT b) AS c'),
    );
  });
});
