/**
 * Item 2932 — the grouped fold rungs (`chainGroupedFoldLevels`, items 2925 / 2927; `chainStartGroupedFold`,
 * items 2928-2931) take an `ORDER BY` and a window: the groups are built unsorted, then ranked and paged by the
 * output columns (`sortedRows`).
 *
 * ORACLE: the general path, forced by `WHERE (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)` (TRUE for every `a`; these rungs
 * refuse a WHERE that reads `a`). Every sort ends on the GROUP KEY, unique per group, so the order is total and
 * the comparison is POSITIONAL. Also pinned: a window without `ORDER BY` and `LIMIT 0` decline, and an aggregate
 * that faults only in a group the window DISCARDS still raises, as on the general path (which evaluates every
 * group before ranking: why item 610's fault rule is lifted for these rungs).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const g = new Graph();
const M = 44;

for (let i = 0; i < M; i += 1) {
  const properties: Record<string, unknown> = { n: (i * 13) % 17 };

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

const H2 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
const H3 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ';
const GENERAL = 'WHERE (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) ';

type Row = Record<string, unknown>;

const run = (text: string, params?: Record<string, unknown>): Row[] =>
  query(g as never, text, params);
const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

const CASES: [rung: string, match: string, ret: string, params?: Record<string, unknown>][] = [
  ['chainGroupedFoldLevels', H3, 'z.k AS g, sum(z.n) AS s ORDER BY s DESC, g LIMIT 3'],
  ['chainGroupedFoldLevels', H2, 'z.n % 5 AS g, count(z.k) AS c ORDER BY g DESC'],
  [
    'chainGroupedFoldLevels',
    H3,
    'z.k AS g, max(z.n) AS m, avg(z.n) AS v ORDER BY m, g SKIP 1 LIMIT 3',
  ],
  [
    'chainGroupedFoldLevels',
    H3,
    'z.k AS g, sum(z.n) AS s ORDER BY g OFFSET $o LIMIT $l',
    { o: 2, l: 2 },
  ],
  ['chainStartGroupedFold', H3, 'a.k AS g, sum(z.n) AS s ORDER BY s DESC, g LIMIT 4'],
  ['chainStartGroupedFold', H2, 'a.n % 4 AS g, count(DISTINCT z.n) AS d ORDER BY d, g'],
  [
    'chainStartGroupedFold',
    H3,
    'b.k AS g, min(z.n) AS lo, sum(z.n) AS s ORDER BY lo DESC, g SKIP 2',
  ],
  ['chainStartGroupedFold', H2, 'a.k AS g, avg(z.n) AS v ORDER BY g OFFSET $o', { o: 3 }],
];

describe('grouped fold rungs take ORDER BY and a window (item 2932)', () => {
  for (const [rung, match, ret, params] of CASES) {
    test(`${rung}: RETURN ${ret}: takes the rung, positionally the general path`, () => {
      const text = `${match}RETURN ${ret}`;

      expect(routes(text)).toContain(rung);
      expect(run(text, params)).toStrictEqual(run(`${match}${GENERAL}RETURN ${ret}`, params));
    });
  }

  test('not vacuous: an ordered page really differs from the unordered rows, and pages really cut', () => {
    const all = run(`${H3}RETURN z.k AS g, sum(z.n) AS s ORDER BY s DESC, g`);
    const page = run(`${H3}RETURN z.k AS g, sum(z.n) AS s ORDER BY s DESC, g SKIP 1 LIMIT 2`);

    expect(all.length).toBeGreaterThan(3);
    expect(page).toStrictEqual(all.slice(1, 3));
    expect(all.map((r) => r.s)).toStrictEqual(
      all.map((r) => r.s).toSorted((x, y) => (y as number) - (x as number)),
    );
  });

  test('declines: a window without ORDER BY, LIMIT 0, a sort key that is not an output column', () => {
    for (const ret of [
      'z.k AS g, sum(z.n) AS s LIMIT 2',
      'a.k AS g, sum(z.n) AS s SKIP 1',
      'z.k AS g, sum(z.n) AS s ORDER BY s LIMIT 0',
      'a.k AS g, sum(z.n) AS s ORDER BY count(*)',
    ]) {
      const routed = routes(`${H3}RETURN ${ret}`);

      expect(routed).not.toContain('chainGroupedFoldLevels');
      expect(routed).not.toContain('chainStartGroupedFold');
    }
  });

  test('an aggregate faulting only in a DISCARDED group raises, as on the general path', () => {
    // Far-only, so the START fold takes it, meets the string, and must hand the query back.
    const ret = "a.k AS g, sum(CASE WHEN z.n = 3 THEN 'x' ELSE z.n END) AS s ORDER BY g LIMIT 1";

    expect(routes(`${H2}RETURN ${ret}`)).toContain('chainStartGroupedFold');

    let fused = '';
    let general = '';

    try {
      run(`${H2}RETURN ${ret}`);
    } catch (error) {
      fused = String(error);
    }

    try {
      run(`${H2}${GENERAL}RETURN ${ret}`);
    } catch (error) {
      general = String(error);
    }

    expect(general).not.toBe('');
    expect(fused).toBe(general);
  });
});
