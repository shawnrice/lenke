/**
 * Item 2920 — a literal `ORDER BY … LIMIT` page over a FAR-ONLY projection of a chain comes from the
 * level walk: one row per far vertex, sorted, each repeated up to its path multiplicity.
 *
 * ORACLE: the general path, forced by appending `AND (a.n IS NULL OR a.n IS NOT NULL)` to the `WHERE`
 * (TRUE for every `a`, but it makes the gate read `a`).
 *
 * WHICH vertices fill a page whose cut falls inside a group of EQUAL keys is unspecified, so two correct
 * answers can differ there. These cases make the page a function of the key alone: the sort is on `n`,
 * unique per vertex (repeats of one vertex are identical rows), or the projection is only the sort key.
 * Then the comparison is POSITIONAL. Covered: nulls (1 in 7 vertices lacks `n`), a page larger than the
 * result, `LIMIT 0`, a page spanning several copies of one vertex's row, and rows that are fresh objects.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from './index.js';

const g = new Graph();
const M = 50;

for (let i = 0; i < M; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: ['P'],
    properties: i % 7 === 0 ? { k: i % 5 } : { k: i % 5, n: i * 3 },
  });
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
const GENERAL = '(a.n IS NULL OR a.n IS NOT NULL)';

const run = (text: string): unknown[] => query(g as never, text);

/** `[fused, general]` for `RETURN … ORDER BY …` with an optional far `WHERE`. */
const pair = (ret: string, where?: string): [unknown[], unknown[]] => [
  run(`${MATCH3}${where === undefined ? '' : `WHERE ${where} `}RETURN ${ret}`),
  run(`${MATCH3}WHERE ${where === undefined ? '' : `(${where}) AND `}${GENERAL} RETURN ${ret}`),
];

describe('a far-only ordered page from the level walk (item 2920)', () => {
  const CASES: [string, string | undefined][] = [
    ['z.n AS n ORDER BY n DESC LIMIT 5', undefined],
    ['z.n AS n ORDER BY n ASC LIMIT 12', undefined],
    ['z.n AS n ORDER BY n ASC SKIP 3 LIMIT 4', undefined],
    ['z.n AS n ORDER BY n DESC SKIP 7 LIMIT 9', undefined],
    ['z.k AS k ORDER BY k LIMIT 10', undefined],
    ['z.k AS k ORDER BY k DESC LIMIT 25', undefined],
    ['z.n AS n ORDER BY n LIMIT 0', undefined],
    ['z.n AS n ORDER BY n LIMIT 100000', undefined],
    ['z.n AS n ORDER BY n DESC LIMIT 6', 'z.k > 2'],
    // GATES THAT REJECT THE VERTICES WHICH WOULD OTHERWISE TOP THE PAGE. `k = i % 5` and `n = 3i`, so the
    // largest `n` (i = 49) has k = 4 and the smallest (i = 1) has k = 1: `z.k = 1` DESC and `z.k <> 1` ASC
    // must each skip the page's natural leader. A mutant ignoring the gate SURVIVED two earlier gated cases
    // whose leaders happened to pass their gates; the not-vacuous test below asserts the leaders differ.
    ['z.n AS n ORDER BY n DESC LIMIT 8', 'z.k = 1'],
    ['z.n AS n ORDER BY n ASC LIMIT 10', 'z.k <> 1'],
    ['z.n * 2 AS x ORDER BY x LIMIT 8', 'z.n IS NOT NULL'],
  ];

  for (const [ret, where] of CASES) {
    test(`${where === undefined ? '' : `WHERE ${where} `}RETURN ${ret}: positionally the general path`, () => {
      const [fused, general] = pair(ret, where);

      expect(fused).toStrictEqual(general);
    });
  }

  test('not vacuous: a page spans several copies of one vertex, and nulls are in play', () => {
    const [top] = pair('z.n AS n ORDER BY n DESC LIMIT 20');
    const values = top.map((r) => (r as { n: unknown }).n);

    expect(new Set(values).size).toBeLessThan(values.length);

    const [all] = pair('z.n AS n ORDER BY n LIMIT 100000');

    expect(all.some((r) => (r as { n: unknown }).n === null)).toBe(true);
  });

  test('not vacuous: each selective gate changes its page against the ungated one', () => {
    const [gatedDesc] = pair('z.n AS n ORDER BY n DESC LIMIT 8', 'z.k = 1');
    const [ungatedDesc] = pair('z.n AS n ORDER BY n DESC LIMIT 8');
    const [gatedAsc] = pair('z.n AS n ORDER BY n ASC LIMIT 10', 'z.k <> 1');
    const [ungatedAsc] = pair('z.n AS n ORDER BY n ASC LIMIT 10');

    expect(gatedDesc).not.toStrictEqual(ungatedDesc);
    expect(gatedAsc).not.toStrictEqual(ungatedAsc);
  });

  test('repeated rows are FRESH objects', () => {
    const [rows] = pair('z.n AS n ORDER BY n DESC LIMIT 20');

    expect(new Set(rows).size).toBe(rows.length);
  });
});
