/**
 * Item 2925 — `chainGroupedFoldLevels`: a grouped aggregate keyed and folded on the FAR node of a 3+-segment
 * chain, from the level walk (each far vertex's path count `u_v`, partitioned by key, folded per group).
 *
 * ORACLE: the general path, forced by `(a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)` in the `WHERE`, TRUE for every `a`
 * but reading `a`, which every level rung refuses. Groups compare as a MULTISET (group order and a merged
 * group's representative, `-0` against `0`, are walk order, unspecified since 2026-11-22). The fixture holds
 * every value the key or a fold might treat differently: a stored null, an absent key, a stored `undefined`,
 * item 2790's look-alike keys (`[1, 2]` against `'[n1,n2,]'`, `5` against `'5'`), strings for min / max.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const KEYS: unknown[] = [null, undefined, 5, '5', [1, 2], '[n1,n2,]', 'n5', true, 0, -0, 'x'];
const ABSENT = Symbol('absent');

const g = new Graph();
const M = 44;

for (let i = 0; i < M; i += 1) {
  const k = i % 4 === 3 ? ABSENT : KEYS[i % KEYS.length];
  const properties: Record<string, unknown> = { n: (i * 37) % 23, s: `s${i % 6}` };

  // A FRESH copy per vertex: one shared `[1, 2]` instance would let a key-by-IDENTITY mutant group the
  // lists correctly by accident, and it SURVIVED that way (item 2925).
  if (k !== ABSENT) {
    properties.k = Array.isArray(k) ? [...k] : k;
  }

  if (i % 9 === 0) {
    properties.n = null;
  }

  g.addVertex({ id: `v${i}`, labels: ['P'], properties });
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

const H3 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ';
const H4 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(d:P)-[:E]->(z:P) ';
const GENERAL = '(a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)';

type Row = Record<string, unknown>;

const run = (text: string): Row[] => query(g as never, text);
const bag = (rows: readonly Row[]): string[] =>
  rows
    .map((r) =>
      JSON.stringify(
        Object.entries(r).sort(([a], [b]) => a.localeCompare(b)),
        (_k, v: unknown) => {
          if (v === undefined) {
            return 'UNDEFINED';
          }

          if (typeof v === 'number' && Number.isNaN(v)) {
            return 'NaN';
          }

          return Object.is(v, -0) ? 0 : v;
        },
      ),
    )
    .sort();

const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

/** `[fused, general]` for one `RETURN` under an optional far `WHERE`. */
const pair = (match: string, ret: string, where?: string): [string, Row[], Row[]] => {
  const fused = `${match}${where === undefined ? '' : `WHERE ${where} `}RETURN ${ret}`;
  const general = `${match}WHERE ${where === undefined ? '' : `(${where}) AND `}${GENERAL} RETURN ${ret}`;

  return [fused, run(fused), run(general)];
};

const RETURNS = [
  'z.k AS g, count(*) AS c',
  'z.k AS g, count(z.n) AS c',
  'z.k AS g, count(DISTINCT z.s) AS c',
  'z.k AS g, sum(z.n) AS s',
  'z.k AS g, avg(z.n) AS m',
  'z.k AS g, min(z.n) AS lo, max(z.s) AS hi',
  'count(*) AS c, sum(z.n) AS s, z.n % 4 AS g',
  'z.s AS g, count(z.k) AS c, avg(z.n) AS m',
  'size(z.s) AS g, min(z.s) AS lo',
  'z.n AS g, count(*) AS c',
];

describe('a far-keyed grouped aggregate from the level walk (item 2925)', () => {
  for (const [label, match] of [
    ['2 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) '],
    ['3 hops', H3],
    ['4 hops', H4],
  ] as const) {
    for (const ret of RETURNS) {
      for (const where of [undefined, 'z.n > 5', 'z.k IS NOT NULL']) {
        test(`${label}: ${where === undefined ? '' : `WHERE ${where} `}RETURN ${ret}: takes the rung, multiset of the general path`, () => {
          const [text, fused, general] = pair(match, ret, where);

          // A PROPERTY key with only `count(*)` and no gate is `chainGroupedLevels`' shape, which keeps it
          // (`compileLinear` builds this rung only when that one declines); every other case is this rung's.
          const levels = where === undefined && /^z\.\w+ AS g, count\(\*\) AS c$/.test(ret);

          expect(routes(text)).toContain(levels ? 'chainGroupedLevels' : 'chainGroupedFoldLevels');
          expect(fused.length).toBeGreaterThan(0);
          expect(bag(fused)).toStrictEqual(bag(general));
        });
      }
    }
  }

  test('not vacuous: look-alike keys stay apart, and the groups carry real multiplicities', () => {
    const [, rows] = pair(H3, 'z.k AS g, count(*) AS c');

    expect(rows.filter((r) => r.g === '[n1,n2,]')).toHaveLength(1);
    expect(rows.filter((r) => Array.isArray(r.g))).toHaveLength(1);
    // ...and the fixture really holds SEVERAL distinct list objects, so that one group is a merge by value.
    const lists = [...g.vertices].map((v) => v.properties.k).filter((k) => Array.isArray(k));

    expect(new Set(lists).size).toBeGreaterThan(1);
    expect(rows.filter((r) => r.g === 5)).toHaveLength(1);
    expect(rows.filter((r) => r.g === '5')).toHaveLength(1);
    expect(rows.some((r) => (r.c as number) > 2)).toBe(true);
  });

  test('a sum over a non-number hands the query back, and raises exactly as the general path does', () => {
    const text = `${H3}RETURN z.k AS g, sum(z.s) AS s`;

    expect(routes(text)).toContain('chainGroupedFoldLevels');

    let fusedError = '';
    let generalError = '';

    try {
      run(text);
    } catch (error) {
      fusedError = String(error);
    }

    try {
      run(`${H3}WHERE ${GENERAL} RETURN z.k AS g, sum(z.s) AS s`);
    } catch (error) {
      generalError = String(error);
    }

    expect(generalError).not.toBe('');
    expect(fusedError).toBe(generalError);
  });

  test('declines: a start-side key or aggregate, two keys, a wrapped aggregate, a two-node WHERE', () => {
    for (const text of [
      `${H3}RETURN a.k AS g, sum(z.n) AS s`,
      `${H3}RETURN z.k AS g, sum(a.n) AS s`,
      `${H3}RETURN z.k AS g, z.s AS h, count(*) AS c`,
      `${H3}RETURN z.k AS g, sum(z.n) + 1 AS s`,
      // A start-only WHERE is admitted since item 2936, and one on a MIDDLE node since item 2999 (it gates its level;
      // `chain-middle-gate.test.ts` pins the answers). A conjunct reading a middle node AND another is not.
      `${H3}WHERE b.n > z.n RETURN z.k AS g, sum(z.n) AS s`,
      // (ONE hop is no longer a decline: item 3045 gives the fold every one-hop far-keyed group it admits.)
    ]) {
      expect(routes(text)).not.toContain('chainGroupedFoldLevels');
    }
  });
});

/**
 * Item 2938: ONE HOP, but only where `groupedHopAggregate` declines. Its admission tests pin its exact routes, so a
 * one-hop group it answers keeps it; what it declines (a computed key, DISTINCT, a start WHERE, ORDER BY) took no
 * rung at all, and the level fold takes it now. Compared against the general path (a conjunct reading BOTH ends).
 */
describe('one hop, where groupedHopAggregate declines (item 2938)', () => {
  const H1 = 'MATCH (a:P)-[:E]->(z:P) ';

  for (const [where, ret] of [
    [undefined, 'z.n % 4 AS g, sum(z.n) AS s'],
    [undefined, 'z.k AS g, count(DISTINCT z.n) AS d'],
    [undefined, 'z.k AS g, sum(DISTINCT z.n) AS d'],
    ['a.n > 6', 'z.k AS g, sum(z.n) AS s'],
    [undefined, 'z.k AS g, sum(z.n) AS s ORDER BY s DESC, g LIMIT 3'],
  ] as const) {
    const text = `${H1}${where === undefined ? '' : `WHERE ${where} `}RETURN ${ret}`;
    const general = `${H1}WHERE ${where === undefined ? '' : `${where} AND `}(a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) RETURN ${ret}`;

    test(`${text.slice(H1.length)}: takes the level fold, the general path's answer`, () => {
      expect(routes(text)).toEqual(['chainGroupedFoldLevels']);

      if (ret.includes('ORDER BY')) {
        // Positional, with a `-0` group key read as `0`: `-0` and `0` are one group, and which member REPRESENTS
        // it is first-seen, which is walk order (unspecified, 2026-11-22).
        const line = (rows: readonly Row[]): string[] =>
          rows.map((r) => JSON.stringify(r, (_k, v: unknown) => (Object.is(v, -0) ? 0 : v)));

        expect(line(run(text))).toStrictEqual(line(run(general)));
      } else {
        expect(bag(run(text))).toStrictEqual(bag(run(general)));
      }
    });
  }

  // Item 3045 REVERSES this row: a one-hop group `groupedHopAggregate` answers now takes the level fold too (it reads
  // each far vertex once instead of buffering a value per edge: `sum(z.n)` 514 -> 46 ms at 200,000 nodes), and must
  // give the general path's answer.
  test('a one-hop group groupedHopAggregate WOULD answer takes the level fold (item 3045)', () => {
    for (const ret of ['z.k AS g, sum(z.n) AS s', 'z.k AS g, avg(z.n) AS m, max(z.n) AS x']) {
      const text = `${H1}RETURN ${ret}`;

      expect(routes(text)).toEqual(['chainGroupedFoldLevels']);
      expect(bag(run(text))).toStrictEqual(
        bag(run(`${H1}WHERE (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) RETURN ${ret}`)),
      );
    }
  });
});
