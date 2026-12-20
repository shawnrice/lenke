/**
 * Item 3366: `liftFarFilters` — the far node's inline map and element `WHERE` become the clause `WHERE` of a
 * non-optional single-pattern MATCH, so the far-filtered rungs (which gate on a clause `WHERE`) take every spelling.
 * The answer tests compare the three spellings; the unit tests pin what the pass refuses, because a refused lift is
 * answer-equivalent and no answer test can see it.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { liftFarFilters } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();
const N = 60;

for (let i = 0; i < N; i += 1) {
  const r = i % 5;
  const properties: Record<string, unknown> = { n: i };

  if (r === 1) {
    properties.k = null;
  } else if (r !== 2) {
    properties.k = i % 4;
  }

  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let i = 0; i < N; i += 1) {
  for (const d of [1, 2, 3]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + d * 11) % N}`)!,
      labels: [d === 3 ? 'F' : 'E'],
      properties: {},
    });
  }
}

type Row = Record<string, unknown>;

const canon = (rows: readonly Row[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();

/** `{P}` is the far node's pattern part, `{W}` the clause WHERE (empty or `WHERE …`). */
const SHAPES = [
  'MATCH (a:Q)-[:E]->{P} {W} RETURN count(*) AS c',
  'MATCH (a:Q)-[:E]->{P} {W} RETURN b.n AS x',
  'MATCH (a:Q)-[:E]->{P} {W} RETURN a.n % 3 AS g, count(*) AS c',
  'MATCH (a)-[:E]->(m)-[:F]->{P} {W} RETURN count(*) AS c',
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->{P} {W} RETURN count(b) AS c',
  'MATCH (a:Q)-[:E]->{P} {W} RETURN sum(b.n) AS s',
];

const spell = (shape: string, part: string, where: string): string =>
  shape.replace('{P}', part).replace('{W}', where);

describe('far-node filters lift into the clause WHERE (item 3366)', () => {
  for (const shape of SHAPES) {
    test(`${shape}: inline, element WHERE, clause WHERE and a two-key inline map agree`, () => {
      const clause = canon(query(g, spell(shape, '(b)', 'WHERE b.k = 3')));

      expect(canon(query(g, spell(shape, '(b {k: 3})', '')))).toEqual(clause);
      expect(canon(query(g, spell(shape, '(b WHERE b.k = 3)', '')))).toEqual(clause);
      expect(canon(query(g, spell(shape, '(b:P {k: 3})', '')))).toEqual(
        canon(query(g, spell(shape, '(b:P)', 'WHERE b.k = 3'))),
      );
      expect(canon(query(g, spell(shape, '(b {k: 0, n: 22} WHERE b.n > 5)', '')))).toEqual(
        canon(query(g, spell(shape, '(b)', 'WHERE b.k = 0 AND b.n = 22 AND b.n > 5'))),
      );
    });
  }

  test('not vacuous: the filter really filters, and {k: null} matches nothing (it stays inline)', () => {
    const [{ c: all }] = query(g, 'MATCH (a:Q)-[:E]->(b) RETURN count(*) AS c');
    const [{ c: three }] = query(g, 'MATCH (a:Q)-[:E]->(b {k: 3}) RETURN count(*) AS c');
    const [{ c: nulls }] = query(g, 'MATCH (a:Q)-[:E]->(b {k: null}) RETURN count(*) AS c');
    const [{ c: isNull }] = query(
      g,
      'MATCH (a:Q)-[:E]->(b) WHERE b.k IS NULL RETURN count(*) AS c',
    );

    expect((three as number) > 0 && (three as number) < (all as number)).toBe(true);
    // owner ruling Q7, item 3711: an inline null matches nothing, while IS NULL finds rows.
    expect(nulls).toBe(0);
    expect((isNull as number) > 0).toBe(true);
    expect(query(g, 'MATCH (a:Q)-[:E]->(b {k: $p}) RETURN count(*) AS c', { p: null })).toEqual([
      { c: 0 },
    ]);
  });

  test('the pass lifts the far node and refuses an OPTIONAL clause, a clause WHERE, a user param, null, a quantifier, a path variable', () => {
    const clausesOf = (q: string) =>
      (parse(q) as never as { parts: readonly { clauses: readonly unknown[] }[] }).parts[0].clauses;
    const lifts = (q: string): boolean => {
      const before = clausesOf(q) as never;

      return liftFarFilters(before) !== before;
    };

    expect(lifts('MATCH (a)-[:E]->(b WHERE b.n > 1) RETURN count(*) AS c')).toBe(true);
    expect(lifts('MATCH (a)-[:E]->(b {k: 3}) RETURN count(*) AS c')).toBe(true);

    for (const q of [
      'MATCH (a) OPTIONAL MATCH (a)-[:E]->(b WHERE b.n > 1) RETURN count(b) AS c',
      'MATCH (a)-[:E]->(b WHERE b.n > 1) WHERE a.n > 1 RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b {k: $p}) RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b {k: null}) RETURN count(*) AS c',
      'MATCH (a)-[:E]->{1,2}(b WHERE b.n > 1) RETURN count(*) AS c',
      'MATCH p = (a)-[:E]->(b WHERE b.n > 1) RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b) RETURN count(*) AS c',
    ]) {
      expect(`${q} ${lifts(q)}`).toBe(`${q} false`);
    }
  });
});
