/**
 * Item 2928 — `chainStartGroupedFold`: a group keyed on the START of a 2+-segment chain, with `count` / `sum` /
 * `avg` of the FAR node, from seeded backward walk recurrences (no path materialized).
 *
 * ORACLE: the general path, forced by `WHERE (a.n IS NULL OR a.n IS NOT NULL)` (TRUE for every `a`; this rung
 * refuses any WHERE). Groups compare as a MULTISET. Values are small integers, so float re-association cannot
 * move a bit. The fixture holds stored nulls, absent keys, item 2790's look-alike start keys, and a far vertex
 * NO walk reaches whose `x` would raise: evaluating it would be an error the general path never raises.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from './executor/rewrites.ts';
import { query } from './index.ts';
import { parse } from './parser.ts';

const KEYS: unknown[] = [0, 5, '5', [1, 2], '[n1,n2,]', null, true];
const g = new Graph();
const M = 42;

for (let i = 0; i < M; i += 1) {
  const properties: Record<string, unknown> = { n: (i * 13) % 17 };

  if (i % 5 !== 4) {
    const k = KEYS[i % KEYS.length];

    properties.k = Array.isArray(k) ? [...k] : k;
  }

  if (i % 6 === 0) {
    properties.n = null;
  }

  g.addVertex({ id: `v${i}`, labels: ['P'], properties });
}

// Unreachable (no in-edge) far-eligible vertex: `z.s * 2` raises on it, and on no reached vertex.
g.addVertex({ id: 'lonely', labels: ['P'], properties: { n: 1, s: 'not a number' } });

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

// AN ISOLATED CHAIN whose every walk ends on a NULL `n`: the group keyed 'iso' has walks but no value, so its
// `sum` is 0 and its `avg` is NULL (a mutant answering 0 survived without it). And a DEAD-END start keyed
// 'dead-end' with no out-edge: it has no walk, so it must form NO group (a mutant admitting it survived too).
for (const id of ['s0', 'm0', 'm1', 'f0']) {
  g.addVertex({ id, labels: ['P'], properties: { n: null, k: id === 's0' ? 'iso' : 'iso-inner' } });
}

for (const [from, to] of [
  ['s0', 'm0'],
  ['m0', 'm1'],
  ['m1', 'f0'],
]) {
  g.addEdge({
    id: `${from}-${to}`,
    from: g.getVertexById(from)!,
    to: g.getVertexById(to)!,
    labels: ['E'],
    properties: {},
  });
}

g.addVertex({ id: 'dead', labels: ['P'], properties: { n: 3, k: 'dead-end' } });

const CHAINS: [string, string][] = [
  ['2 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) '],
  ['3 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) '],
];
const GENERAL = 'WHERE (a.n IS NULL OR a.n IS NOT NULL) ';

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

const RETURNS = [
  'a.k AS g, sum(z.n) AS s',
  'a.k AS g, count(z.n) AS c',
  'a.k AS g, avg(z.n) AS m',
  'a.k AS g, count(*) AS c, sum(z.n) AS s, avg(z.n) AS m, count(z.k) AS ck',
  'sum(z.n * 2) AS s, a.n % 3 AS g',
  'a.n > 8 AS g, avg(z.n + 1) AS m',
  'coalesce(a.k, -1) AS g, sum(z.n) AS s',
];

describe('a start-keyed grouped fold from seeded recurrences (item 2928)', () => {
  for (const [label, chain] of CHAINS) {
    for (const ret of RETURNS) {
      test(`${label}: RETURN ${ret}: takes the rung, multiset of the general path`, () => {
        const text = `${chain}RETURN ${ret}`;

        expect(routes(text)).toContain('chainStartGroupedFold');
        expect(bag(run(text))).toStrictEqual(bag(run(`${chain}${GENERAL}RETURN ${ret}`)));
      });
    }
  }

  test('not vacuous: look-alike start keys stay apart; a group with only null values sums 0 and averages null', () => {
    const rows = run(`${CHAINS[0][1]}RETURN a.k AS g, sum(z.n) AS s, count(*) AS c`);

    expect(rows.filter((r) => r.g === '[n1,n2,]')).toHaveLength(1);
    expect(rows.filter((r) => Array.isArray(r.g))).toHaveLength(1);
    expect(rows.filter((r) => r.g === 5)).toHaveLength(1);
    expect(rows.filter((r) => r.g === '5')).toHaveLength(1);
    expect(rows.some((r) => (r.c as number) > 1)).toBe(true);
  });

  test("not vacuous: the 'iso' group sums 0 and averages null; the dead-end start forms no group", () => {
    for (const [, chain] of CHAINS) {
      const rows = run(`${chain}RETURN a.k AS g, sum(z.n) AS s, avg(z.n) AS m, count(*) AS c`);
      const iso = rows.find((r) => r.g === 'iso');

      expect(iso).toStrictEqual({ g: 'iso', s: 0, m: null, c: 1 });
      expect(rows.some((r) => r.g === 'dead-end')).toBe(false);
    }
  });

  test('an UNREACHED far vertex is never evaluated: its raising argument raises on neither path', () => {
    // Only `lonely` has an `s`, a STRING, and no edge reaches it. `z.s * 2` would raise on it; on every reached
    // vertex `z.s` is null, so the general path answers (every group's sum is 0) without raising.
    const tail = 'RETURN a.k AS g, sum(z.s * 2) AS s';
    const fused = run(`${CHAINS[0][1]}${tail}`);

    expect(routes(`${CHAINS[0][1]}${tail}`)).toContain('chainStartGroupedFold');
    expect(bag(fused)).toStrictEqual(bag(run(`${CHAINS[0][1]}${GENERAL}${tail}`)));
    expect(fused.every((r) => r.s === 0)).toBe(true);
    // ...and the argument really does raise on `lonely`.
    expect(() => run('MATCH (z:P) WHERE z.s IS NOT NULL RETURN sum(z.s * 2) AS s')).toThrow();
  });

  test("a non-number reaching sum hands the query back and raises the general path's own error", () => {
    const text = `${CHAINS[0][1]}RETURN a.k AS g, sum(toString(z.n)) AS s`;
    let fused = '';
    let general = '';

    expect(routes(text)).toContain('chainStartGroupedFold');

    try {
      run(text);
    } catch (error) {
      fused = String(error);
    }

    try {
      run(`${CHAINS[0][1]}${GENERAL}RETURN a.k AS g, sum(toString(z.n)) AS s`);
    } catch (error) {
      general = String(error);
    }

    expect(general).not.toBe('');
    expect(fused).toBe(general);
  });

  test('declines: min / max / DISTINCT, a far key, a middle key, ORDER BY, a WHERE, count(*) alone', () => {
    const [[, chain]] = CHAINS;

    for (const ret of [
      'a.k AS g, min(z.n) AS x',
      'a.k AS g, count(DISTINCT z.n) AS x',
      'z.k AS g, sum(z.n) AS s',
      'b.k AS g, sum(z.n) AS s',
      'a.k AS g, sum(z.n) AS s ORDER BY s',
      'a.k AS g, sum(a.n) AS s',
    ]) {
      expect(routes(`${chain}RETURN ${ret}`)).not.toContain('chainStartGroupedFold');
    }

    expect(routes(`${chain}WHERE z.n > 1 RETURN a.k AS g, sum(z.n) AS s`)).not.toContain(
      'chainStartGroupedFold',
    );
    expect(routes(`${chain}RETURN a.k AS g, count(*) AS c`)).toContain('chainGroupedLevels');
  });
});
