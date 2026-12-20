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

import { orderedLevelRowsRunsForTest } from '../../executor/aggregate/chain-fold-levels.js';
import { compileLinear } from '../../executor/rewrites.ts';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';
import { parse } from '../../parser.ts';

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
// Item 3094: a MIDDLE-node conjunct, which `orderedLevelRows` refuses (its gates read only the start and the far node).
const MIDDLE = '(b.n IS NULL OR b.n IS NOT NULL)';

const run = (text: string): unknown[] => query(g as never, text);

/** `[fused, general]` for `RETURN … ORDER BY …` with an optional far `WHERE`. */
const pair = (ret: string, where?: string, match = MATCH3): [unknown[], unknown[]] => [
  run(`${match}${where === undefined ? '' : `WHERE ${where} `}RETURN ${ret}`),
  // Item 3094: the MIDDLE-node oracle. `GENERAL` reads only the start, which the level walk admits as a start gate,
  // so this pair compared the rung with itself until item 3094 (a multiplicity mutant then survived every case).
  run(`${match}WHERE ${where === undefined ? '' : `(${where}) AND `}${MIDDLE} RETURN ${ret}`),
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
 * THE 2-HOP WIRING, which no answer can show: the level walk and the path sweep return the same page under the same
 * route name. Evidence that the level walk RAN is `orderedLevelRowsRunsForTest`, which moves once per level-walk page
 * (item 2945). This was a WALL-CLOCK budget on a dense fixture at item 2922; a sibling budget in the Gremlin suite
 * failed CI twice on the shared runners, so the route is now read without a clock.
 */
describe('a 2-hop far-only ordered page runs the level walk (items 2922, 2945)', () => {
  test('the level-walk counter moves for a 2-hop page, and not for a page reading the start', () => {
    const hop2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
    const before = orderedLevelRowsRunsForTest();

    run(`${hop2}RETURN z.n AS n ORDER BY n DESC LIMIT 3`);

    const afterFarOnly = orderedLevelRowsRunsForTest();

    run(`${hop2}RETURN a.n AS an, z.n AS n ORDER BY n DESC, an LIMIT 3`);

    expect(afterFarOnly).toBe(before + 1);
    expect(orderedLevelRowsRunsForTest()).toBe(afterFarOnly);
  });
});

describe('item 3093: a NON-key output column rides the page (item 3410: ties answered under the ordering contract)', () => {
  // Item 3410: each page is checked as a VALID answer under the ordering contract (`fixtures/validPage.ts`).
  const CASES = [
    // Unique `n` in the page: the rung answers.
    'z, z.n AS n ORDER BY n DESC LIMIT 5',
    'z.k AS k, z.n AS n ORDER BY n LIMIT 7',
    'z, z.n AS n ORDER BY n DESC SKIP 2 LIMIT 6',
    // Ties on `k` (and on null `n` at the far end of an ASC page): item 3093 declined; item 3410 answers a valid page.
    'z, z.k AS k ORDER BY k LIMIT 6',
    'z.n AS n, z.k AS k ORDER BY k DESC LIMIT 9',
    'z, z.n AS n ORDER BY n ASC LIMIT 100',
    // Item 3094: a HIDDEN key, a property of the element column, which is no output column at all. A leaked hidden
    // column would show in the positional entries.
    'z ORDER BY z.n DESC LIMIT 5',
    'z ORDER BY z.n SKIP 2 LIMIT 4',
    'z ORDER BY z.k LIMIT 6',
    'z, z.k AS k ORDER BY z.n DESC LIMIT 7',
    'z ORDER BY z.n ASC LIMIT 100',
    'z ORDER BY z.k DESC, z.n LIMIT 8',
  ];

  for (const [mn, match] of MATCHES) {
    for (const ret of CASES) {
      test(`${mn}: RETURN ${ret}`, () => {
        // ORACLE ON THE MIDDLE NODE: `GENERAL` reads only the start, which the level walk ADMITS as a start gate, so it
        // rides this very rung and cannot discriminate (found at item 3094: every mutant survived it).
        // Item 3410: a VALID page under the ordering contract (ties are a multiset; which tied rows a LIMIT keeps is
        // the walk's). Without ties this is exactly the positional comparison it replaced.
        expect(
          validPage(run as never, `${match}RETURN ${ret}`, `${match}WHERE ${MIDDLE} RETURN ${ret}`),
        ).toBe('ok');
      });
    }
  }

  // Both arrangements: each tied vertex is first in VERTEX order in one and first in WALK order in the other. Item 3093
  // declined here; item 3410 lets the rung answer (the ordering contract leaves the tied member free), so each
  // arrangement must give a VALID page, whichever tied vertex it keeps.
  for (const flip of [false, true]) {
    test(`a tie ONLY at the cut gives a valid page (${flip ? 'z3' : 'z4'} created first)`, () => {
      const t = new Graph();
      const tied = flip ? (['z3', 'z4'] as const) : (['z4', 'z3'] as const);

      for (const [id, n] of [
        ['s', 0],
        ['m', 1],
        ['z1', 1],
        ['z2', 2],
        [tied[0], 3],
        [tied[1], 3],
      ] as const) {
        t.addVertex({ id, labels: ['P'], properties: { n } });
      }

      let e = 0;

      for (const [from, to] of [
        ['s', 'm'],
        ['m', 'z1'],
        ['m', 'z2'],
        ['m', tied[1]],
        ['m', tied[0]],
      ] as const) {
        e += 1;
        t.addEdge({
          id: `t${e}`,
          from: t.getVertexById(from)!,
          to: t.getVertexById(to)!,
          labels: ['E'],
          properties: {},
        });
      }

      // No inline `{n: 0}`: `chainShapeOf` refuses inline properties, which would keep the rung off entirely.
      const head = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE a.n = 0 ';
      expect(
        validPage(
          (q) => query(t as never, q) as never,
          `${head}RETURN z, z.n AS n ORDER BY n LIMIT 3`,
          `${head}AND ${MIDDLE} RETURN z, z.n AS n ORDER BY n LIMIT 3`,
        ),
      ).toBe('ok');
    });
  }

  // Item 3094: the fixture above gives every seventh vertex a NULL `n`, and those nulls TIE at the head of a page,
  // so every hidden-key page there declines at run time and could prove nothing about the hidden path. Here every
  // `n` is present and unique (`k` still ties), so the hidden path ANSWERS.
  const u = new Graph();

  for (let i = 0; i < M; i += 1) {
    u.addVertex({ id: `u${i}`, labels: ['P'], properties: { k: i % 5, n: (i * 17) % 101 } });
  }

  for (let i = 0; i < M; i += 1) {
    for (const d of [1, 2]) {
      u.addEdge({
        id: `f${i}-${d}`,
        from: u.getVertexById(`u${i}`)!,
        to: u.getVertexById(`u${(i * 7 + d * 11) % M}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  for (const [mn, match] of MATCHES) {
    for (const ret of [
      'z ORDER BY z.n DESC LIMIT 5',
      'z ORDER BY z.n SKIP 2 LIMIT 4',
      'z, z.k AS k ORDER BY z.n DESC LIMIT 7',
      'z ORDER BY z.n LIMIT 12',
      'z ORDER BY z.k DESC, z.n LIMIT 8',
    ]) {
      test(`[unique n] ${mn}: RETURN ${ret}`, () => {
        expect(
          validPage(
            (q) => query(u as never, q) as never,
            `${match}RETURN ${ret}`,
            `${match}WHERE ${MIDDLE} RETURN ${ret}`,
          ),
        ).toBe('ok');
      });
    }
  }
});
