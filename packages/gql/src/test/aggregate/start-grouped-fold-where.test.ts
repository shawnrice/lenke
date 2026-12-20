/**
 * Item 2933 — `chainStartGroupedFold` takes a `WHERE` whose conjuncts each read the KEY's node or the FAR node:
 * the key conjuncts drop a key vertex (and every walk through it), the far ones drop a far vertex (and every walk
 * ending there: they seed the walk count, so `count(*)` and group membership count only passing walks).
 *
 * ORACLE: the general path, forced by an always-true conjunct on a node that is neither the key's nor the far one
 * (`b` when the key is on `a`, else `a`): a conjunct on any other node declines this rung. Groups compare as a
 * MULTISET. The filters include UNKNOWN (a comparison with a null), which must drop like FALSE.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const g = new Graph();
const M = 46;

for (let i = 0; i < M; i += 1) {
  const properties: Record<string, unknown> = { n: (i * 13) % 19 };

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

// [match, key node, WHERE, aggregates]
const CASES: [string, string, string, string][] = [
  [H2, 'a', 'z.n > 6', 'sum(z.n) AS s, count(*) AS c'],
  [H3, 'a', 'z.k = 2', 'count(*) AS c'],
  [H3, 'a', 'a.n < 10', 'sum(z.n) AS s, max(z.n) AS m'],
  [H3, 'a', 'a.n < 10 AND z.n > 4', 'avg(z.n) AS v, count(z.k) AS ck'],
  [H2, 'a', 'z.k > 2', 'count(DISTINCT z.n) AS d, min(z.n) AS lo'],
  [H3, 'b', 'b.k = 1', 'sum(z.n) AS s'],
  [H3, 'b', 'z.n > 9 AND b.n <> 3', 'count(*) AS c, count(DISTINCT z.k) AS d'],
  [H3, 'c', 'c.k IS NOT NULL AND z.k < 4', 'max(z.n) AS m, sum(z.n) AS s'],
  // UNKNOWN: `k` is absent on 1 in 5, so these comparisons are null there and must drop the row.
  [H2, 'a', 'z.k >= 3', 'sum(z.n) AS s'],
  [H3, 'b', 'b.k < 3', 'count(*) AS c'],
];

describe('the start / middle-keyed fold takes a WHERE on the key or far node (item 2933)', () => {
  for (const [match, key, where, aggs] of CASES) {
    const other = key === 'a' ? 'b' : 'a';
    const ret = `RETURN ${key}.k AS g, ${aggs}`;
    const text = `${match}WHERE ${where} ${ret}`;

    test(`${text.slice(6)}: takes the rung, multiset of the general path`, () => {
      expect(routes(text)).toContain('chainStartGroupedFold');
      expect(bag(run(text))).toStrictEqual(
        bag(
          run(`${match}WHERE ${where} AND (${other}.n IS NULL OR ${other}.n IS NOT NULL) ${ret}`),
        ),
      );
    });
  }

  test('an ordered window over a filtered group, positionally', () => {
    const tail = 'RETURN a.k AS g, sum(z.n) AS s ORDER BY s DESC, g LIMIT 3';
    const text = `${H3}WHERE z.n > 5 ${tail}`;

    expect(routes(text)).toContain('chainStartGroupedFold');
    expect(run(text)).toStrictEqual(
      run(`${H3}WHERE z.n > 5 AND (b.n IS NULL OR b.n IS NOT NULL) ${tail}`),
    );
  });

  test('not vacuous: each gate changes the answer, and a gate can empty a group', () => {
    const plain = run(`${H3}RETURN a.k AS g, count(*) AS c`);
    const far = run(`${H3}WHERE z.n > 6 RETURN a.k AS g, count(*) AS c`);
    const key = run(`${H3}WHERE a.k = 2 RETURN a.k AS g, count(*) AS c`);

    expect(bag(far)).not.toStrictEqual(bag(plain));
    expect(key).toHaveLength(1);
  });

  test('declines: a conjunct on another node, on two nodes, or on none', () => {
    for (const where of ['b.n > 3', 'a.n < z.n', '$p = 1', 'a.n < 10 OR z.n > 4']) {
      expect(routes(`${H3}WHERE ${where} RETURN a.k AS g, sum(z.n) AS s`)).not.toContain(
        'chainStartGroupedFold',
      );
    }
  });
});
