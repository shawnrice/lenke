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

import { compileLinear } from './executor/rewrites.ts';
import { query } from './index.js';
import { parse } from './parser.ts';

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

// Two hops (item 2922, through `hop2OrderedProjection`) and three (item 2920, `chainOrderedProjection`).
const MATCHES: [string, string][] = [
  ['2 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) '],
  ['3 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) '],
];
const [, [, MATCH3]] = MATCHES;
const GENERAL = '(a.n IS NULL OR a.n IS NOT NULL)';

const run = (text: string): unknown[] => query(g as never, text);

/** `[fused, general]` for `RETURN … ORDER BY …` with an optional far `WHERE`. */
const pair = (ret: string, where?: string, match = MATCH3): [unknown[], unknown[]] => [
  run(`${match}${where === undefined ? '' : `WHERE ${where} `}RETURN ${ret}`),
  run(`${match}WHERE ${where === undefined ? '' : `(${where}) AND `}${GENERAL} RETURN ${ret}`),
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

  for (const [label, match] of MATCHES) {
    for (const [ret, where] of CASES) {
      test(`${label}: ${where === undefined ? '' : `WHERE ${where} `}RETURN ${ret}: positionally the general path`, () => {
        const [fused, general] = pair(ret, where, match);

        expect(fused).toStrictEqual(general);
      });
    }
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

  // (`OFFSET`, the ISO spelling: `SKIP` is literal-only by ruling, items 1817 / 2279.)
  // A PARAMETERIZED window defers its skip to `page` and leaves `plan.skip` at 0, so a level walk capped at
  // `plan.skip + plan.limit` would hold too few rows and the deferred skip would cut the page short. The rung
  // must decline it; a mutant admitting it SURVIVED until these cases existed (item 2922).
  for (const [label, match] of MATCHES) {
    for (const [text, params] of [
      ['RETURN z.n AS n ORDER BY n DESC OFFSET $s LIMIT 6', { s: 7 }],
      ['RETURN z.n AS n ORDER BY n OFFSET $s LIMIT $l', { s: 9, l: 4 }],
      ['RETURN z.n ORDER BY z.n DESC OFFSET $s LIMIT 5', { s: 30 }],
    ] as const) {
      test(`${label}: ${text} ${JSON.stringify(params)}: positionally the general path`, () => {
        const fused = query(g as never, `${match}${text}`, params);
        const general = query(g as never, `${match}WHERE ${GENERAL} ${text}`, params);

        expect(fused.length).toBeGreaterThan(0);
        expect(fused).toStrictEqual(general);
      });
    }
  }

  // THE PRECEDENCE, which answers cannot show: each chain length is built by exactly one ordered rung.
  test('two hops build hop2OrderedProjection only; three build chainOrderedProjection only', () => {
    const routes = (src: string): string[] => {
      const q = parse(src) as never as { parts: readonly never[] };
      const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

      return Object.entries(cl)
        .filter(([, v]) => typeof v === 'function')
        .map(([k]) => k)
        .sort();
    };
    const tail = 'RETURN z.n AS n ORDER BY n DESC LIMIT 5';

    expect(routes(`${MATCHES[0][1]}${tail}`)).toStrictEqual(['hop2OrderedProjection']);
    expect(routes(`${MATCHES[1][1]}${tail}`)).toStrictEqual(['chainOrderedProjection']);
  });

  test('repeated rows are FRESH objects', () => {
    const [rows] = pair('z.n AS n ORDER BY n DESC LIMIT 20');

    expect(new Set(rows).size).toBe(rows.length);
  });
});

/**
 * THE 2-HOP WIRING, which no answer can show: the level walk and the path sweep return the same page, under the
 * same route name. So this measures COST on a dense 3-layer fixture, 350 x 350 x 350 complete: 42,875,000
 * two-hop paths but only 245,000 edges. The sweep visits every path (measured at item 2922: 768 ms for 250 per
 * layer, so ~2.1 s here); the level walk visits every edge once (11 ms at 250). A first version of this test at 250
 * per layer with a 1500 ms budget PASSED with the wiring removed, so the budget below is 500 ms: ~4x under the
 * sweep and ~20x over the walk.
 */
describe('a 2-hop far-only ordered page does not sweep the paths (item 2922)', () => {
  const dense = new Graph();
  const W = 350;

  for (const layer of ['a', 'b', 'z']) {
    for (let i = 0; i < W; i += 1) {
      dense.addVertex({ id: `${layer}${i}`, labels: ['P'], properties: { n: i } });
    }
  }

  for (const [from, to] of [
    ['a', 'b'],
    ['b', 'z'],
  ]) {
    for (let i = 0; i < W; i += 1) {
      for (let j = 0; j < W; j += 1) {
        dense.addEdge({
          id: `${from}${i}-${to}${j}`,
          from: dense.getVertexById(`${from}${i}`)!,
          to: dense.getVertexById(`${to}${j}`)!,
          labels: ['E'],
          properties: {},
        });
      }
    }
  }

  test('RETURN z.n ORDER BY z.n DESC LIMIT 3 over 42.9M paths', () => {
    const rows = query(
      dense as never,
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN z.n ORDER BY z.n DESC LIMIT 3',
    );

    // Each z in the last layer ends W * W paths, so the top of the page is z349's row, repeated.
    expect(rows).toStrictEqual([{ 'z.n': 349 }, { 'z.n': 349 }, { 'z.n': 349 }]);
  }, 500);
});
