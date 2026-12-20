import { describe, expect, test } from 'bun:test';

/**
 * Item 3448: a WITH `collect` / `count` that nothing later reads becomes `count(*)` (`unreadWithAggregateAsCount`).
 * ANSWERS against an oracle that READS the alias vacuously (`size([alias]) >= 0`), which blocks the rewrite; the PASS is
 * pinned directly: rewritten when unread, untouched when any later part reads the alias, and never for an aggregate
 * that can raise (`sum`).
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { unreadWithAggregateAsCount } from '../../executor/aggregate/unread-with-aggregate.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 0 ? { k: i % 4 } : { k: i % 4, n: i },
    });
  }

  let e = 0;

  for (let i = 0; i < 24; i += 1) {
    for (const to of [(i * 7 + 3) % 30, (i * i + 5) % 30]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();
const sorted = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

/** [query, the alias the oracle reads] */
const CASES: [string, string][] = [
  ['MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs RETURN count(*) AS c', 'bs'],
  ['MATCH (a:P)-[:E]->(b) WITH a.k AS k, collect(DISTINCT b.n) AS xs RETURN count(*) AS c', 'xs'],
  ['MATCH (a:P)-[:E]->(b)-[:E]->(c) WITH b, count(c.n) AS m RETURN count(*) AS c', 'm'],
  ['MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) WITH a, collect(b) AS bs RETURN count(*) AS c', 'bs'],
  ['MATCH (a:P)-[:E]->(b) WITH collect(b.n) AS xs RETURN count(*) AS c', 'xs'],
  ['MATCH (a:P)-[:E]->(b) WITH a, collect(b) AS bs, count(*) AS d RETURN sum(d) AS c', 'bs'],
];

const withOf = (text: string) => {
  const [{ clauses }] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;
  const out = unreadWithAggregateAsCount(clauses);
  const w = out.find((c) => c.kind === 'with') as Extract<Clause, { kind: 'with' }>;

  return w.projection.items.map((it) =>
    it.expr.kind === 'func' ? `${it.alias}:${it.expr.name}${it.expr.star ? '*' : ''}` : it.alias,
  );
};

describe('an unread WITH collect / count as count(*) (item 3448)', () => {
  for (const [text, alias] of CASES) {
    test(text, () => {
      const oracle = text.replace(' RETURN', ` WHERE size([${alias}]) >= 0 RETURN`);
      const want = sorted(query(g, oracle));

      expect(want.length).toBeGreaterThan(0);
      expect(sorted(query(g, text))).toEqual(want);
    });
  }

  test('the pass: rewritten when unread; untouched when read anywhere after, or when it can raise', () => {
    expect(withOf('MATCH (a)-[:E]->(b) WITH a, collect(b) AS bs RETURN count(*) AS c')).toEqual([
      undefined,
      'bs:count*',
    ]);
    expect(withOf('MATCH (a)-[:E]->(b) WITH a, collect(b) AS bs RETURN size(bs) AS c')).toEqual([
      undefined,
      'bs:collect',
    ]);
    expect(
      withOf(
        'MATCH (a)-[:E]->(b) WITH a, collect(b) AS bs WHERE size(bs) > 1 RETURN count(*) AS c',
      ),
    ).toEqual([undefined, 'bs:collect']);
    expect(
      withOf('MATCH (a)-[:E]->(b) WITH a, count(b) AS d ORDER BY d LIMIT 3 RETURN count(*) AS c'),
    ).toEqual([undefined, 'd:count']);
    expect(withOf('MATCH (a)-[:E]->(b) WITH a, sum(b.n) AS s RETURN count(*) AS c')).toEqual([
      undefined,
      's:sum',
    ]);
  });
});
