import { describe, expect, test } from 'bun:test';

/**
 * Item 3431: `MATCH (a[:L])-[r]->(b) RETURN type(r), count(*)` from each start's per-type bucket sizes
 * (`detectTypeGroupCount`), declining when an edge sits in more or fewer than one type bucket. ORACLE: the general path
 * through a READ path variable. Groups are compared as multisets.
 */
import { Graph } from '@lenke/core';

import { compileClause } from './executor/rewrites.js';
import { detectTypeGroupCount } from './executor/type-group-count.js';
import { query } from './index.js';
import { parse } from './parser.js';

const detect = (text: string) => {
  const [{ clauses }] = (
    parse(text) as never as { parts: readonly { clauses: readonly never[] }[] }
  ).parts;

  return detectTypeGroupCount(clauses, clauses.map(compileClause));
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  let e = 0;

  for (let i = 0; i < 30; i += 1) {
    for (const to of [(i * 3 + 1) % 30, (i * 7 + 2) % 30, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [['E', 'F', 'G'][e % 3]],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();
const sorted = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();
const oracleOf = (text: string): string =>
  text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' WHERE path_length(p) > 0 RETURN');

const CASES = [
  'MATCH (a:Q)-[r]->(b) RETURN type(r) AS t, count(*) AS c',
  'MATCH (a:Q)<-[r]-(b) RETURN count(*) AS c, type(r) AS t',
  'MATCH (a)-[r]->(b) RETURN type(r) AS t, count(*) AS c',
];

describe('type(r) grouping from per-type bucket sizes (item 3431)', () => {
  for (const text of CASES) {
    test(text, () => {
      const fn = detect(text);

      expect(fn).not.toBeNull();
      expect(sorted(fn!(g, {})!)).toEqual(sorted(query(g, oracleOf(text))));
      expect(sorted(query(g, text))).toEqual(sorted(query(g, oracleOf(text))));
    });
  }

  test('a TWO-label edge (filed under both buckets) declines, and the query still counts it once', () => {
    const multi = build();

    multi.addEdge({
      id: 'two',
      from: multi.getVertexById('v0')!,
      to: multi.getVertexById('v1')!,
      labels: ['E', 'F'],
      properties: {},
    });

    const [text] = CASES;

    expect(detect(text)!(multi, {})).toBeUndefined();
    expect(sorted(query(multi, text))).toEqual(sorted(query(multi, oracleOf(text))));
  });

  test('declines a typed relationship, a far label, a WHERE, a third item and a window', () => {
    for (const text of [
      'MATCH (a:Q)-[r:E]->(b) RETURN type(r) AS t, count(*) AS c',
      'MATCH (a:Q)-[r]->(b:Q) RETURN type(r) AS t, count(*) AS c',
      'MATCH (a:Q)-[r]->(b) WHERE a.n > 3 RETURN type(r) AS t, count(*) AS c',
      'MATCH (a:Q)-[r]->(b) RETURN type(r) AS t, count(*) AS c, max(b.n) AS m',
      'MATCH (a:Q)-[r]->(b) RETURN type(r) AS t, count(*) AS c ORDER BY c LIMIT 1',
    ]) {
      expect(detect(text)).toBeNull();
    }
  });
});
