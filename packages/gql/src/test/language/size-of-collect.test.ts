/**
 * Item 2923 — `size(collect([DISTINCT] x))` / `cardinality(...)` is `count([DISTINCT] x)` (`normalizeSizeOfCollect`).
 *
 * ORACLE: the same aggregate NESTED one level (`size(collect(x)) + 0`). The pass rewrites only a top-level
 * item, so the oracle builds the real list on the general path, and both answers are numbers to compare.
 * The fixture carries every value `collect` and `count` might treat differently: a stored null, an ABSENT
 * key, a stored `undefined` (item 2916's open question), duplicates (for DISTINCT), lists and strings.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeSizeOfCollect } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();
const M = 60;

for (let i = 0; i < M; i += 1) {
  const r = i % 6;
  let properties: Record<string, unknown>;

  if (r === 0) {
    properties = { n: i };
  } else if (r === 1) {
    properties = { n: i, k: null };
  } else if (r === 2) {
    properties = { n: i, k: undefined };
  } else if (r === 3) {
    properties = { n: i, k: [i % 4, 1] };
  } else if (r === 4) {
    properties = { n: i, k: `s${i % 5}` };
  } else {
    properties = { n: i, k: i % 7 };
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

type Row = Record<string, unknown>;

const run = (text: string): Row[] => query(g as never, text);
const canon = (rows: readonly Row[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();

/** `[rewritten, oracle]`: `{F}` in `text` is replaced by the aggregate, and by the aggregate `+ 0`. */
const both = (text: string, agg: string): [Row[], Row[]] => [
  run(text.replaceAll('{F}', agg)),
  run(text.replaceAll('{F}', `${agg} + 0`)),
];

const AGGS = [
  'size(collect(z.k))',
  'size(collect(DISTINCT z.k))',
  'cardinality(collect(z.k))',
  'size(collect_list(z.k))',
  'cardinality(collect_list(DISTINCT z.k))',
  'size(collect(z))',
  'size(collect(z.n % 5))',
];

const SHAPES = [
  'MATCH (z:P) RETURN {F} AS c',
  'MATCH (a:P)-[:E]->(z:P) RETURN {F} AS c',
  'MATCH (a:P)-[:E]->(b:P)-[:E]->(c2:P)-[:E]->(z:P) RETURN {F} AS c',
  'MATCH (a:P)-[:E]->(z:P) RETURN a.n % 3 AS g, {F} AS c',
  'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN z.n % 4 AS g, {F} AS c',
  'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P {n: 7}) RETURN {F} AS c',
  'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P {n: 7}) RETURN a.n AS g, {F} AS c',
  'MATCH (a:P)-[:E]->(z:P) WITH a, {F} AS c RETURN sum(c) AS s',
  'MATCH (z:P) WHERE z.n > 1000 RETURN {F} AS c',
  // Item 3365: the WITH-grouped form the EARLY pass now hands to `boundVarCountAsStar`, and its OPTIONAL twin, where
  // `count(z)` of a null-padded `z` must NOT become `count(*)`.
  'MATCH (a:P)-[:E]->(z:P) WITH a, {F} AS d RETURN max(d) AS m',
  'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z:P {n: 7}) WITH a, {F} AS d RETURN sum(d) AS s, count(*) AS r',
];

describe('size(collect(x)) is count(x) (item 2923)', () => {
  for (const shape of SHAPES) {
    for (const agg of AGGS) {
      test(`${shape.replace('{F}', agg)}: as a multiset, the list path`, () => {
        const [fused, oracle] = both(shape, agg);

        expect(fused.length).toBeGreaterThan(0);
        expect(canon(fused)).toStrictEqual(canon(oracle));
      });
    }
  }

  test('an ORDER BY repeating the item expression still sorts by it, positionally', () => {
    const text = 'MATCH (a:P)-[:E]->(z:P) RETURN a.n AS g, {F} AS c ORDER BY {F} DESC, g LIMIT 20';
    const [fused, oracle] = both(text, 'size(collect(DISTINCT z.k))');

    expect(fused).toStrictEqual(oracle);
  });

  test('not vacuous: nulls, absent and undefined keys are really skipped, and DISTINCT really collapses', () => {
    const [[all], [distinct], [rows]] = [
      run('MATCH (z:P) RETURN size(collect(z.k)) AS c'),
      run('MATCH (z:P) RETURN size(collect(DISTINCT z.k)) AS c'),
      run('MATCH (z:P) RETURN count(*) AS c'),
    ];

    expect(all.c).toBeLessThan(rows.c as number);
    expect(distinct.c).toBeLessThan(all.c as number);
  });

  test('the pass rewrites exactly the top-level shape, in RETURN, WITH and ORDER BY', () => {
    const clausesOf = (q: string) =>
      (parse(q) as never as { parts: readonly { clauses: readonly unknown[] }[] }).parts[0].clauses;
    const json = (q: string) => JSON.stringify(normalizeSizeOfCollect(clausesOf(q) as never));
    const rewritten = json(
      'MATCH (a)-[:E]->(z) WITH a, size(collect(DISTINCT z.k)) AS c RETURN cardinality(collect_list(c)) AS d ORDER BY cardinality(collect_list(c))',
    );

    expect(rewritten).not.toContain('"collect');
    expect(rewritten).not.toContain('"size"');
    expect(rewritten).not.toContain('"cardinality"');
    expect(rewritten.match(/"name":"count"/g)?.length).toBe(3);

    // Nested, or anything else, is left alone (the same clause array comes back).
    for (const q of [
      'MATCH (z) RETURN size(collect(z.k)) + 0 AS c',
      'MATCH (z) RETURN size(z.k) AS c',
      'MATCH (z) RETURN size(reverse(collect(z.k))) AS c',
    ]) {
      const clauses = clausesOf(q);

      expect(normalizeSizeOfCollect(clauses as never)).toBe(clauses as never);
    }
  });
});
