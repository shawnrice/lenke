/**
 * Item 2934 — `sum` / `avg` DISTINCT (and `min` / `max` DISTINCT, which are `min` / `max`) on the level folds:
 * ungrouped (`chainFoldLevels`), far-keyed (`chainGroupedFoldLevels`) and start / middle-keyed
 * (`chainStartGroupedFold`). Each distinct value counts ONCE and unweighted, deduped by `valueKey` as the general
 * path's `distinctByValueKey` does.
 *
 * ORACLE: the general path, forced by an always-true conjunct on `c` (no key here reads `c`, and a conjunct on a
 * node that is neither the key's nor the far one declines every level rung). Values repeat across vertices so
 * DISTINCT matters; integers keep float re-association out of the comparison. A stored `-0` (one key with `0`, so
 * the general path keeps whichever it meets first) and strings must answer exactly as the general path does.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const g = new Graph();
const M = 46;

for (let i = 0; i < M; i += 1) {
  const properties: Record<string, unknown> = { n: (i * 13) % 7, s: `s${i % 3}`, k: i % 4 };

  if (i % 9 === 0) {
    properties.n = null;
  }

  properties.w = i % 11 === 5 ? -0 : i % 5;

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

const H3 = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ';
const GENERAL = '(c.n IS NULL OR c.n IS NOT NULL)';

type Row = Record<string, unknown>;

const run = (text: string): Row[] => query(g as never, text);
const bag = (rows: readonly Row[]): string[] =>
  rows
    .map((r) =>
      JSON.stringify(
        Object.entries(r).sort(([a], [b]) => a.localeCompare(b)),
        (_k, v: unknown) => (Object.is(v, -0) ? '-0' : v),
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

const outcome = (text: string): string => {
  try {
    return JSON.stringify(bag(run(text)));
  } catch (error) {
    return `RAISES ${String(error)}`;
  }
};

// [rung, WHERE (or ''), RETURN]
const CASES: [string, string, string][] = [
  ['chainFoldLevels', '', 'sum(DISTINCT z.n) AS s'],
  ['chainFoldLevels', '', 'avg(DISTINCT z.n) AS m'],
  ['chainFoldLevels', 'z.k > 0', 'sum(DISTINCT z.n) AS s'],
  ['chainGroupedFoldLevels', '', 'z.k AS g, sum(DISTINCT z.n) AS s, avg(DISTINCT z.n) AS m'],
  ['chainGroupedFoldLevels', 'z.n > 1', 'z.k AS g, sum(DISTINCT z.n) AS s'],
  ['chainStartGroupedFold', '', 'a.k AS g, sum(DISTINCT z.n) AS s, avg(DISTINCT z.n) AS m'],
  ['chainStartGroupedFold', '', 'b.k AS g, sum(DISTINCT z.n) AS s, count(DISTINCT z.n) AS d'],
  ['chainStartGroupedFold', 'a.k <> 2', 'a.k AS g, avg(DISTINCT z.n) AS m, sum(z.n) AS t'],
  ['chainStartGroupedFold', '', 'a.k AS g, min(DISTINCT z.n) AS lo, max(DISTINCT z.n) AS hi'],
];

describe('sum / avg DISTINCT on the level folds (item 2934)', () => {
  for (const [rung, where, ret] of CASES) {
    const text = `${H3}${where === '' ? '' : `WHERE ${where} `}RETURN ${ret}`;
    const general = `${H3}WHERE ${where === '' ? '' : `${where} AND `}${GENERAL} RETURN ${ret}`;

    test(`${rung}: ${text.slice(H3.length)}: takes the rung, multiset of the general path`, () => {
      expect(routes(text)).toContain(rung);
      expect(bag(run(text))).toStrictEqual(bag(run(general)));
    });
  }

  test('not vacuous: DISTINCT really changes the sum', () => {
    const [plain] = run(`${H3}RETURN sum(z.n) AS s`);
    const [distinct] = run(`${H3}RETURN sum(DISTINCT z.n) AS s`);

    expect(distinct.s).toBeLessThan(plain.s as number);
    expect(distinct.s).toBeGreaterThan(0);
  });

  test('a stored -0 and a string answer exactly as the general path does (hand-back or raise)', () => {
    for (const ret of [
      'sum(DISTINCT z.w) AS s',
      'z.k AS g, sum(DISTINCT z.w) AS s',
      'a.k AS g, avg(DISTINCT z.w) AS m',
      'sum(DISTINCT z.s) AS s',
      'a.k AS g, sum(DISTINCT z.s) AS s',
    ]) {
      expect(outcome(`${H3}RETURN ${ret}`)).toBe(outcome(`${H3}WHERE ${GENERAL} RETURN ${ret}`));
    }
  });

  /*
   * A ZERO-CLASS-ONLY GROUP ANSWERS +0 ON BOTH PATHS. `0` and `-0` share a `valueKey`, so DISTINCT keeps whichever
   * it meets first, and the two paths meet them in different orders here (`z1 {w: 0}` is inserted first; the
   * first start's walk reaches `z2 {w: -0}`). It cannot show: both sums fold from an initial `0`, and `0 + -0` is
   * `0`. That is why item 2934 carries no `-0` hand-back (its mutant was EQUIVALENT); this pins the reason.
   */
  test('a group whose only distinct value is the zero class answers +0 on both paths', () => {
    const t = new Graph();

    for (const [id, label, properties] of [
      ['s0', 'S', {}],
      ['s1', 'S', {}],
      ['m0', 'M', {}],
      ['m1', 'M', {}],
      ['z1', 'Z', { k: 1, w: 0 }],
      ['z2', 'Z', { k: 1, w: -0 }],
    ] as const) {
      t.addVertex({ id, labels: [label], properties });
    }

    for (const [from, to] of [
      ['s0', 'm0'],
      ['m0', 'z2'],
      ['s1', 'm1'],
      ['m1', 'z1'],
    ]) {
      t.addEdge({
        id: `${from}-${to}`,
        from: t.getVertexById(from)!,
        to: t.getVertexById(to)!,
        labels: ['E'],
        properties: {},
      });
    }

    const chain = 'MATCH (a:S)-[:E]->(b:M)-[:E]->(z:Z) ';

    for (const ret of ['sum(DISTINCT z.w) AS s', 'z.k AS g, sum(DISTINCT z.w) AS s']) {
      const [fused] = query(t as never, `${chain}RETURN ${ret}`) as Row[];
      const [general] = query(
        t as never,
        `${chain}WHERE (b.n IS NULL OR b.n IS NOT NULL) RETURN ${ret}`,
      ) as Row[];

      expect(Object.is(general.s, 0)).toBe(true);
      expect(Object.is(fused.s, 0)).toBe(true);
    }
  });
});
