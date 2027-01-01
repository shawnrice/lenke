/**
 * Item 3390: `liftStartWhere` — the START node's element `WHERE` becomes (the head of) the clause `WHERE` of a
 * non-optional single-pattern MATCH, so the chain rungs (which read `plainNode(pattern.start)` and take a start filter
 * only as a clause `WHERE`, item 2936) take the inline spelling too. The answer tests compare the spellings; the unit
 * tests pin what the pass lifts and refuses, because a refused lift is answer-equivalent and no answer test sees it.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { liftStartWhere, REWRITE_PASS_NAMES } from '../../executor/rewrites.js';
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
      to: g.getVertexById(`v${d === 2 && i % 4 === 0 ? i : (i * 7 + d * 11) % N}`)!,
      labels: [d === 3 ? 'F' : 'E'],
      properties: {},
    });
  }
}

type Row = Record<string, unknown>;

const canon = (rows: readonly Row[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();

/** `{S}` is the start node's pattern part, `{W}` the clause WHERE (empty or `WHERE …`). */
const SHAPES = [
  'MATCH {S}-[:E]->(b)-[:E]->(c) {W} RETURN max(c.n) AS m',
  'MATCH {S}-[:E]->(b)-[:E]->(c) {W} RETURN count(*) AS c',
  'MATCH {S}-[:E]->(b) {W} RETURN sum(b.n) AS s',
  'MATCH {S}-[:E]->(b) {W} RETURN count(DISTINCT b) AS c',
  'MATCH {S}-[:E]->(b) {W} RETURN b.k AS k, count(*) AS c',
  'MATCH {S}-[:E]->(b) {W} RETURN b.n AS x',
  'MATCH {S}-[:E]->(b)-[:F]->(c) {W} RETURN min(c.n) AS m, count(*) AS c',
  'MATCH {S}-[:E]->(b)-[:E]->(a) {W} RETURN count(*) AS c',
];

const spell = (shape: string, start: string, where: string): string =>
  shape.replace('{S}', start).replace('{W}', where);

describe('a start node element WHERE lifts into the clause WHERE (item 3390)', () => {
  for (const shape of SHAPES) {
    test(`${shape}: element WHERE and clause WHERE agree, alone and with a far filter`, () => {
      expect(canon(query(g, spell(shape, '(a:Q WHERE a.k < 2)', '')))).toEqual(
        canon(query(g, spell(shape, '(a:Q)', 'WHERE a.k < 2'))),
      );
      expect(canon(query(g, spell(shape, '(a WHERE a.k IS NULL)', '')))).toEqual(
        canon(query(g, spell(shape, '(a)', 'WHERE a.k IS NULL'))),
      );
      // With a clause WHERE already present: the two are conjoined.
      expect(canon(query(g, spell(shape, '(a:Q WHERE a.k < 2)', 'WHERE b.n > 10')))).toEqual(
        canon(query(g, spell(shape, '(a:Q)', 'WHERE a.k < 2 AND b.n > 10'))),
      );
    });
  }

  test('not vacuous: the start filter really filters', () => {
    const [{ c: all }] = query(g, 'MATCH (a:Q)-[:E]->(b) RETURN count(*) AS c');
    const [{ c: some }] = query(g, 'MATCH (a:Q WHERE a.k < 2)-[:E]->(b) RETURN count(*) AS c');

    expect((some as number) > 0 && (some as number) < (all as number)).toBe(true);
  });

  test('the pass lifts the start node, keeps an existing clause WHERE, and refuses OPTIONAL, a quantifier, a path variable', () => {
    const clausesOf = (q: string) =>
      (parse(q) as never as { parts: readonly { clauses: readonly unknown[] }[] }).parts[0].clauses;
    const lifted = (q: string) => {
      const before = clausesOf(q) as never;
      const after = liftStartWhere(before);

      return after === before ? undefined : (after as readonly { where?: unknown }[]);
    };

    expect(lifted('MATCH (a WHERE a.n > 1)-[:E]->(b) RETURN count(*) AS c')).toBeDefined();

    const both = lifted('MATCH (a WHERE a.n > 1)-[:E]->(b) WHERE b.n > 2 RETURN count(*) AS c');

    const where = both?.[0].where as { kind: string; items: unknown[] } | undefined;

    expect(where?.kind).toBe('and');
    expect(where?.items).toHaveLength(2);

    for (const q of [
      'MATCH (x) OPTIONAL MATCH (a WHERE a.n > 1)-[:E]->(b) RETURN count(b) AS c',
      'MATCH (a WHERE a.n > 1)-[:E]->{1,2}(b) RETURN count(*) AS c',
      'MATCH p = (a WHERE a.n > 1)-[:E]->(b) RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b) RETURN count(*) AS c',
      'MATCH (a WHERE a.n > 1)-[:E]->(b), (c) RETURN count(*) AS c',
      // A predicate that CAN RAISE stays inline: inline it runs on every start, as a clause only on starts with a path.
      'MATCH (a WHERE CAST(a.n AS INTEGER) > 1)-[:E]->(b) RETURN count(*) AS c',
      'MATCH (a WHERE a.n + 1 > 1)-[:E]->(b) RETURN count(*) AS c',
      'MATCH (a WHERE COUNT { (a)-[:E]->(x) } > 0)-[:E]->(b) RETURN count(*) AS c',
      // A predicate reading ANOTHER variable stays inline: a later node is unbound there, bound in a clause.
      'MATCH (a WHERE a.n >= b.n)-[:E]->(b) RETURN count(*) AS c',
      // A user parameter could be anything; only a synthetic auto-parameter is a safe leaf.
      'MATCH (a WHERE a.n > $p)-[:E]->(b) RETURN count(*) AS c',
    ]) {
      expect(`${q} ${lifted(q) !== undefined}`).toBe(`${q} false`);
    }
  });

  test('the refusals keep their answers: a raising predicate still raises, a forward reference answers as its WHERE spelling', () => {
    const f = new Graph();
    const x = f.addVertex({ id: 'x', labels: ['P'], properties: { st: '1' } });
    const y = f.addVertex({ id: 'y', labels: ['P'], properties: { st: '2' } });

    f.addVertex({ id: 'z', labels: ['P'], properties: { st: 'zzz' } });
    f.addEdge({ from: x, to: y, labels: ['E'], properties: {} });

    expect(() =>
      query(f, 'MATCH (p:P WHERE CAST(p.st AS INTEGER) >= 1)-[:E]->(q) RETURN q.st AS n'),
    ).toThrow();

    // It read 0 until item 3778.
    const [{ c }] = query(g, 'MATCH (a:Q)-[:E]->(b) WHERE a.n >= b.n RETURN count(*) AS c');
    expect(c).toBeGreaterThan(0);
    expect(query(g, 'MATCH (a:Q WHERE a.n >= b.n)-[:E]->(b) RETURN count(*) AS c')).toEqual([
      { c },
    ]);
  });

  test('it is wired after liftFarFilters', () => {
    expect(REWRITE_PASS_NAMES.indexOf('liftStartWhere')).toBeGreaterThan(
      REWRITE_PASS_NAMES.indexOf('liftFarFilters'),
    );
  });
});
