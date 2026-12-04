/**
 * Item 2918 — `MATCH (a)-…->(z) WHERE <reads only z> RETURN agg(z.…)` rides the level-walk fold: the
 * `WHERE` is a per-far-vertex gate (a vertex it rejects contributes none of its `u_v` paths).
 *
 * THE ORACLE IS THE GENERAL PATH, forced without changing the question: appending
 * `AND (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)` — TRUE for every `a`, present, null or absent — makes the
 * `WHERE` read `a`, which the rung declines. Integer values, so `sum` / `avg` are exact either way.
 *
 * The fixture makes the gate's three-valued logic observable: numbers, strings (a cross-type `>` is
 * UNKNOWN here, not an error), a stored `null`, absent keys, and a boolean flag for a bare-property
 * predicate.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from './index.js';

const g = new Graph();
const M = 60;

const propsOf = (i: number): Record<string, unknown> => {
  const p: Record<string, unknown> = { n: i, f: i % 3 === 0 };

  switch (i % 5) {
    case 0:
      p.k = i % 17;
      break;
    case 1:
      p.k = `s${i % 4}`;
      break;
    case 2:
      p.k = null;
      break;
    case 3:
      break;
    default:
      p.k = 40 + (i % 30);
  }

  return p;
};

for (let i = 0; i < M; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: propsOf(i) });
}

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + d * 11) % M}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const MATCH3 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ';
const MATCH2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
const GENERAL = ' AND (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)';

const run = (text: string, params: Record<string, unknown> = {}): unknown =>
  query(g as never, text, params as never);

const GATES = [
  'z.k > 50',
  'z.k = 3',
  'z.k IS NOT NULL',
  'z.k IS NULL',
  'z.f',
  'NOT z.f',
  'z.k > 45 AND z.n < 40',
  'z.k IN [3, 41, 50]',
  'z.k > $lo',
];
const AGGS = ['sum(z.n)', 'avg(z.n)', 'max(z.n)', 'min(z.n)', 'count(z.n)', 'count(DISTINCT z.k)'];

describe('a far-only WHERE as a per-vertex gate in the level fold (item 2918)', () => {
  for (const match of [MATCH2, MATCH3]) {
    for (const gate of GATES) {
      test(`${match.includes('(c:P)') ? 3 : 2} hops, WHERE ${gate}: every aggregate equals the general path`, () => {
        for (const agg of AGGS) {
          const params = { lo: 48 };
          const fused = run(`${match}WHERE ${gate} RETURN ${agg}`, params);
          const general = run(`${match}WHERE (${gate})${GENERAL} RETURN ${agg}`, params);

          expect(fused).toStrictEqual(general);
        }
      });
    }
  }

  test('not vacuous: the gates keep some paths and drop others', () => {
    const [all] = run(`${MATCH3}RETURN count(*)`) as [{ expr: number }];
    const [kept] = run(`${MATCH3}WHERE z.k > 50 RETURN count(z.n)`) as [{ expr: number }];

    expect(kept.expr).toBeGreaterThan(0);
    expect(kept.expr).toBeLessThan(all.expr);
  });

  test('a WHERE reading another variable still answers (the general path)', () => {
    const fused = run(`${MATCH3}WHERE a.k > 50 AND z.k > 50 RETURN sum(z.n)`);
    const general = run(`${MATCH3}WHERE a.k > 50 AND z.k > 50${GENERAL} RETURN sum(z.n)`);

    expect(fused).toStrictEqual(general);
  });
});
