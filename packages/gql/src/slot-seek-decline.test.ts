import { describe, expect, test } from 'bun:test';

/**
 * Item 3415: the `chainFoldLevels` slot DECLINES at run time when the pattern's start is gated and an INDEX can seek
 * that gate (`seekDeclining` in `rewrites.ts`), so the general path's seek answers instead of a whole-level walk.
 * Answers are unaffected (a decline falls through to the general path); the route is pinned at the slot.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from './executor/rewrites.js';
import { query } from './index.js';
import { parse } from './parser.js';

const slot = (text: string) => {
  const [part] = (parse(text) as never as { parts: readonly never[] }).parts;

  return compileLinear(part).chainFoldLevels;
};

const build = (indexed: boolean): Graph => {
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
        labels: ['E'],
        properties: { w: e % 5 },
      });
    }
  }

  if (indexed) {
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['n'] });
  }

  return g;
};

const plain = build(false);
const indexed = build(true);
const oracleOf = (text: string): string =>
  text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' AND path_length(p) > 0 RETURN');

const GATED = [
  'MATCH (a:Q)-[:E]->(b)-[e:E]->(c) WHERE a.n = 12 AND e.w < 3 RETURN count(*) AS c',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.n = 12 RETURN sum(c.n) AS s',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.n = 12 RETURN count(DISTINCT c) AS c',
  'MATCH (a:Q)-[:E]->(b) WHERE a.n = 12 RETURN sum(b.n) AS s',
];

describe('the chainFoldLevels slot declines to an index seek on a gated start (item 3415)', () => {
  for (const text of GATED) {
    test(text, () => {
      const fn = slot(text);

      expect(fn).not.toBeNull();
      expect(fn!(plain, {})).not.toBeNull();
      expect(fn!(indexed, {})).toBeNull();
      expect(query(indexed, text)).toEqual(query(indexed, oracleOf(text)));
      expect(query(indexed, text)).toEqual(query(plain, text));
    });
  }

  test('an UNGATED start, or a gate the index cannot serve, is not declined', () => {
    expect(
      slot('MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(c.n) AS s')!(indexed, {}),
    ).not.toBeNull();
    expect(
      slot('MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.k < 3 RETURN sum(c.n) AS s')!(indexed, {}),
    ).not.toBeNull();
  });
});
