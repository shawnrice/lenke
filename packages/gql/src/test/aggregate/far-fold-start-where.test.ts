/**
 * Item 2936 — the far-variable level folds take a `WHERE` conjunct on the START node: a start it drops seeds 0 in
 * `levelWalk`, so none of its walks count. Covered: the ungrouped fold (`chainFoldLevels`, one hop and three),
 * the far-keyed grouped fold (`chainGroupedFoldLevels`) and the ordered level page (`chainOrderedProjection`,
 * item 2920), alone and beside a far conjunct.
 *
 * ORACLE: the general path, forced by `(a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)`: TRUE for every row, and it
 * reads TWO variables, which every level rung declines (and works at one hop, where there is no middle node).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const g = new Graph();
const M = 46;

for (let i = 0; i < M; i += 1) {
  const properties: Record<string, unknown> = { n: (i * 13) % 31 };

  if (i % 5 !== 4) {
    properties.k = i % 6;
  }

  g.addVertex({ id: `v${i}`, labels: ['P'], properties });
}

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 5 + d * 11) % M}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const H1 = 'MATCH (a:P)-[:E]->(z:P) ';
const H3 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ';
const GENERAL = '(a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)';

type Row = Record<string, unknown>;

const run = (text: string): Row[] => query(g as never, text);
const bag = (rows: readonly Row[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();
const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

// [rung, match, WHERE, RETURN, positional?]
const CASES: [string, string, string, string, boolean][] = [
  ['chainFoldLevels', H3, 'a.n > 12', 'sum(z.n) AS s', false],
  ['chainFoldLevels', H3, 'a.n > 12 AND z.n < 20', 'max(z.n) AS m', false],
  ['chainFoldLevels', H3, 'a.k <> 1', 'count(DISTINCT z.k) AS d', false],
  ['chainFoldLevels', H3, 'a.k >= 3', 'avg(z.n) AS v', false],
  ['chainFoldLevels', H1, 'a.n > 12', 'sum(z.n) AS s', false],
  // An UNLABELLED far node with every vertex labelled P: `levelWalk`'s one-level shortcut (in-degree, no start
  // test) is exactly what a start gate must switch off. A mutant leaving the shortcut on SURVIVED without this case.
  ['chainFoldLevels', 'MATCH (a:P)-[:E]->(z) ', 'a.n > 12', 'sum(z.n) AS s', false],
  ['chainGroupedFoldLevels', H3, 'a.n > 12', 'z.k AS g, sum(z.n) AS s, count(*) AS c', false],
  ['chainGroupedFoldLevels', H3, 'a.k = 2 AND z.n > 4', 'z.k AS g, min(z.n) AS lo', false],
  ['chainOrderedProjection', H3, 'a.n > 12', 'z.n AS n ORDER BY n DESC LIMIT 7', true],
];

describe('far-variable level folds take a WHERE on the start (item 2936)', () => {
  for (const [rung, match, where, ret, positional] of CASES) {
    const text = `${match}WHERE ${where} RETURN ${ret}`;
    const general = `${match}WHERE ${where} AND ${GENERAL} RETURN ${ret}`;

    test(`${rung}: ${text.slice(match.length)}: takes the rung, the general path's answer`, () => {
      expect(routes(text)).toContain(rung);

      if (positional) {
        expect(run(text)).toStrictEqual(run(general));
      } else {
        expect(bag(run(text))).toStrictEqual(bag(run(general)));
      }
    });
  }

  test('not vacuous: the start gate really changes the answer, and can empty it', () => {
    const [all] = run(`${H3}RETURN sum(z.n) AS s, count(*) AS c`);
    const [some] = run(`${H3}WHERE a.n > 12 RETURN sum(z.n) AS s, count(*) AS c`);
    const [none] = run(`${H3}WHERE a.n > 1000 RETURN sum(z.n) AS s, max(z.n) AS m`);

    expect(some.c).toBeLessThan(all.c as number);
    expect(some.c).toBeGreaterThan(0);
    expect(none).toStrictEqual({ s: 0, m: null });
  });

  // A conjunct on ONE middle node is admitted since item 3000 (it gates its level; `chain-middle-gate.test.ts` pins
  // the answers). What must still decline is a conjunct reading two nodes, middle or end.
  test('declines: a conjunct on two nodes (a middle and the far node, or the two ends)', () => {
    for (const where of ['b.n > z.n', 'a.n < z.n']) {
      expect(routes(`${H3}WHERE ${where} RETURN sum(z.n) AS s`)).not.toContain('chainFoldLevels');
    }
  });
});
