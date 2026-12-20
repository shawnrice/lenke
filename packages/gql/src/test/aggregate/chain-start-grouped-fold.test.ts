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

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const KEYS: unknown[] = [0, 5, '5', [1, 2], '[n1,n2,]', null, true];
const g = new Graph();
const M = 42;

for (let i = 0; i < M; i += 1) {
  // `w`: a stored NaN on some vertices and a stored -0 on others (GQL cannot compute either: `0.0 / 0.0`
  // raises and `toFloat('NaN')` is null), so an extremum meets values that never compare or compare equal.
  let w: number = (i * 13) % 17;

  if (i % 11 === 4) {
    w = Number.NaN;
  } else if (i % 11 === 7) {
    w = -0;
  }

  const properties: Record<string, unknown> = { n: (i * 13) % 17, w };

  if (i % 5 !== 4) {
    const k = KEYS[i % KEYS.length];

    properties.k = Array.isArray(k) ? [...k] : k;
  }

  if (i % 6 === 0) {
    properties.n = null;
  }

  // A second label on a third of the vertices, so the LABELLED chains below have masks that bite.
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'R'] : ['P'], properties });
}

// Unreachable (no in-edge) far-eligible vertex: `z.s * 2` raises on it, and on no reached vertex.
g.addVertex({ id: 'lonely', labels: ['P'], properties: { n: 1, s: 'not a number' } });

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      // `5i`, coprime with M = 42. It was `7i`: 7 divides 42, so `7i mod 42` took SIX values, only 12 vertices had
      // an in-edge, every extremum collapsed, and a mutant dropping a middle label mask SURVIVED (item 2929).
      to: g.getVertexById(`v${(i * 5 + d * 11) % M}`)!,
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
  ['labelled start', 'MATCH (a:R)-[:E]->(b:P)-[:E]->(z:P) '],
  ['labelled middle', 'MATCH (a:P)-[:E]->(b:R)-[:E]->(c:P)-[:E]->(z:P) '],
  // TWO hops through a labelled middle: each start has only a few valid walks, so the middle's label mask decides
  // an extremum (at three hops every start's minimum converged on the global one, and a mutant dropping the
  // mask SURVIVED).
  ['labelled middle, 2 hops', 'MATCH (a:P)-[:E]->(b:R)-[:E]->(z:P) '],
  ['labelled far', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:R) '],
];
const GENERAL = 'WHERE (a.n IS NULL OR a.n IS NOT NULL) ';

type Row = Record<string, unknown>;

const run = (text: string): Row[] => query(g as never, text);
/** A multiset of rows; NaN and -0 spelled out, which plain JSON writes as `null` and `0`. */
const bag = (rows: readonly Row[]): string[] =>
  rows
    .map((r) =>
      JSON.stringify(
        Object.entries(r).sort(([a], [b]) => a.localeCompare(b)),
        (_k, v: unknown) => {
          if (typeof v === 'number' && Number.isNaN(v)) {
            return 'NaN';
          }

          return Object.is(v, -0) ? '-0' : v;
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

const RETURNS = [
  'a.k AS g, sum(z.n) AS s',
  'a.k AS g, count(z.n) AS c',
  'a.k AS g, avg(z.n) AS m',
  'a.k AS g, count(*) AS c, sum(z.n) AS s, avg(z.n) AS m, count(z.k) AS ck',
  'sum(z.n * 2) AS s, a.n % 3 AS g',
  'a.n > 8 AS g, avg(z.n + 1) AS m',
  'coalesce(a.k, -1) AS g, sum(z.n) AS s',
  // Item 2929: extrema, alone and beside sums.
  'a.k AS g, min(z.n) AS lo',
  'a.k AS g, max(z.n) AS hi',
  'a.n % 3 AS g, min(z.n + 1) AS lo, max(z.n * 2) AS hi, sum(z.n) AS s, count(*) AS c',
  // Item 2930: DISTINCT counts, over numbers and over `k` (lists, look-alike strings, nulls), beside other folds.
  'a.k AS g, count(DISTINCT z.n) AS d',
  'a.n % 4 AS g, count(DISTINCT z.k) AS d, count(z.k) AS c, sum(z.n) AS s',
  'a.k AS g, count(DISTINCT z.n % 3) AS d3, count(DISTINCT z.w) AS dw',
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

  test('the fixture branches: most vertices have an in-edge', () => {
    const [{ t }] = run('MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT z) AS t');

    expect(t).toBeGreaterThan(30);
  });

  test('not vacuous: look-alike start keys stay apart; a group with only null values sums 0 and averages null', () => {
    const rows = run(`${CHAINS[0][1]}RETURN a.k AS g, sum(z.n) AS s, count(*) AS c`);

    expect(rows.filter((r) => r.g === '[n1,n2,]')).toHaveLength(1);
    expect(rows.filter((r) => Array.isArray(r.g))).toHaveLength(1);
    expect(rows.filter((r) => r.g === 5)).toHaveLength(1);
    expect(rows.filter((r) => r.g === '5')).toHaveLength(1);
    expect(rows.some((r) => (r.c as number) > 1)).toBe(true);
  });

  // Item 2931: a MIDDLE-node key, through `prefix(m) * suffix(m)`. Every chain here has a `b`; the 3-hop ones a `c`.
  const MIDDLE = [
    'sum(z.n) AS s',
    'count(z.n) AS c, avg(z.n) AS m',
    'min(z.n) AS lo, max(z.n) AS hi',
    'count(DISTINCT z.n) AS d, count(*) AS c',
    'count(*) AS c, sum(z.n * 2) AS s, max(z.w) AS hw',
  ];

  for (const [label, chain] of CHAINS) {
    for (const key of chain.includes('(c:') ? ['b.k', 'c.n % 3'] : ['b.k', 'b.n % 4']) {
      for (const aggs of MIDDLE) {
        const ret = `${key} AS g, ${aggs}`;

        test(`${label}: middle key RETURN ${ret}: takes the rung, multiset of the general path`, () => {
          const text = `${chain}RETURN ${ret}`;

          expect(routes(text)).toContain('chainStartGroupedFold');
          expect(bag(run(text))).toStrictEqual(bag(run(`${chain}${GENERAL}RETURN ${ret}`)));
        });
      }
    }
  }

  test('not vacuous: a DISTINCT count is really smaller than the plain count for some group', () => {
    const rows = run(`${CHAINS[1][1]}RETURN a.k AS g, count(DISTINCT z.n) AS d, count(z.n) AS c`);

    expect(rows.some((r) => (r.d as number) < (r.c as number) && (r.d as number) > 1)).toBe(true);
  });

  test("not vacuous: the 'iso' group sums 0 and averages null; the dead-end start forms no group", () => {
    // The two UNLABELLED chains: the isolated chain carries only `P`, so no labelled chain contains it.
    for (const [, chain] of CHAINS.slice(0, 2)) {
      const rows = run(`${chain}RETURN a.k AS g, sum(z.n) AS s, avg(z.n) AS m, count(*) AS c`);
      const iso = rows.find((r) => r.g === 'iso');

      expect(iso).toStrictEqual({ g: 'iso', s: 0, m: null, c: 1 });
      // ...and an extremum over no value is null too (item 2929).
      expect(
        run(`${chain}RETURN a.k AS g, min(z.n) AS lo`).find((r) => r.g === 'iso')?.lo,
      ).toBeNull();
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

  // Item 2929: an extremum that meets a STRING, a NaN or a -0 hands the query back (the general fold's own
  // comparison rules, and its first-seen choice among values that never compare or compare equal).
  test('min / max over a string, a NaN or a -0 answers exactly as the general path does', () => {
    const [[, chain]] = CHAINS;

    for (const ret of [
      'a.k AS g, min(toString(z.n)) AS lo',
      'a.k AS g, max(z.w) AS hi',
      'a.k AS g, min(z.w) AS lo',
    ]) {
      const fused = run(`${chain}RETURN ${ret}`);
      const general = run(`${chain}${GENERAL}RETURN ${ret}`);

      expect(routes(`${chain}RETURN ${ret}`)).toContain('chainStartGroupedFold');
      expect(bag(fused)).toStrictEqual(bag(general));
    }

    // not vacuous: the general path really does answer a NaN for some group, and a -0 for another
    const hi = run(`${chain}${GENERAL}RETURN a.k AS g, max(z.w) AS hi`);
    const lo = run(`${chain}${GENERAL}RETURN a.k AS g, min(z.w) AS lo`);

    expect(hi.some((r) => Number.isNaN(r.hi))).toBe(true);
    expect([...hi, ...lo].some((r) => Object.is(r.hi, -0) || Object.is(r.lo, -0))).toBe(true);
  });

  test('declines: collect(DISTINCT), a far key, a WHERE, count(*) alone', () => {
    const [[, chain]] = CHAINS;

    for (const ret of [
      'a.k AS g, collect(DISTINCT z.n) AS x',
      'z.k AS g, sum(z.n) AS s',
      // (`a.k AS g, sum(a.n)` — a START key over START values — rides the slot since item 3001: the reversed chain's
      // far-keyed fold. Its answers are pinned in `chain-middle-gate.test.ts`.)
    ]) {
      expect(routes(`${chain}RETURN ${ret}`)).not.toContain('chainStartGroupedFold');
    }

    // A WHERE on the key's or the far node is taken since item 2933; one on ANOTHER node is not.
    expect(routes(`${chain}WHERE b.n > 1 RETURN a.k AS g, sum(z.n) AS s`)).not.toContain(
      'chainStartGroupedFold',
    );
    expect(routes(`${chain}RETURN a.k AS g, count(*) AS c`)).toContain('chainGroupedLevels');
  });

  // Item 3034: up to 256 groups share ONE reachability sweep for `count(DISTINCT …)`; MORE take the per-group sweep.
  // Element keys over 300 starts put this past the cap, so the per-group branch keeps a test.
  test('more groups than the shared sweep takes (element keys, 300 starts) agree with the general path', () => {
    const big = new Graph();

    for (let i = 0; i < 300; i += 1) {
      big.addVertex({ id: `w${i}`, labels: ['P'], properties: { n: i, k: i % 7 } });
    }

    for (let i = 0; i < 300; i += 1) {
      for (const [j, to] of [(i * 7 + 3) % 300, (i * 13 + 5) % 300].entries()) {
        big.addEdge({
          id: `f${i}-${j}`,
          from: big.getVertexById(`w${i}`)!,
          to: big.getVertexById(`w${to}`)!,
          labels: ['E'],
          properties: {},
        });
      }
    }

    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
    const ret = 'RETURN a AS g, count(DISTINCT z.k) AS d, count(DISTINCT z) AS e';
    const rows = bag([...query(big, `${chain}${ret}`)] as Row[]);

    expect(rows.length).toBe(300);
    expect(rows).toEqual(
      bag([
        ...query(big, `${chain}WHERE a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL ${ret}`),
      ] as Row[]),
    );
  });

  // Item 3038: DISTINCT keys intern to integers on TWO tables — `String(id)` for anything `valueKey` writes as `@<id>`,
  // and `valueKey` for the rest. A vertex whose id IS another value's `valueKey` (`bT` is `valueKey(true)`) must stay a
  // different key: the general path sees `@bT` and `bT`.
  test("an element whose id spells another value's key stays a distinct key", () => {
    const t = new Graph();

    for (const id of ['bT', 'x1', 'x2', 'x3']) {
      t.addVertex({ id, labels: ['P'], properties: { n: id === 'bT' ? 0 : 1, k: 1 } });
    }

    for (const [from, to] of [
      ['x1', 'x2'],
      ['x2', 'bT'],
      ['x2', 'x3'],
      ['x3', 'x1'],
    ]) {
      t.addEdge({
        id: `${from}-${to}`,
        from: t.getVertexById(from)!,
        to: t.getVertexById(to)!,
        labels: ['E'],
        properties: {},
      });
    }

    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ';
    const ret = 'RETURN a.k AS g, count(DISTINCT CASE WHEN z.n = 0 THEN z ELSE true END) AS d';
    const rows = bag([...query(t, `${chain}${ret}`)] as Row[]);

    expect(rows).toEqual(
      bag([
        ...query(t, `${chain}WHERE a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL ${ret}`),
      ] as Row[]),
    );
    // `bag` writes each row as key / value pairs: the one group's DISTINCT count is 2 (the vertex and `true`).
    expect(rows.some((row) => row.includes('["d",2]'))).toBe(true);
  });
});
