/**
 * Item 3271: a grouped STRING `min` / `max` of the far node through the start-keyed chain fold, by rank. ORACLE: the
 * same query with an extra `collect(b.s)` column, which the fold refuses (the general path answers); the column is
 * dropped before comparing. The ROUTE slot's own rows are compared too, as multisets. The fixture has repeated
 * strings, an empty string, null and missing values, a group whose far values are all null, and a key mixing
 * strings with numbers (which must DECLINE, the general path answering).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const WORDS = ['pear', 'apple', '', 'Zebra', 'apple', 'éclair', 'banana', 'pear10', 'pear9'];

const build = (mixed: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const props: Record<string, unknown> = { k: i % 5 };

    if (i % 8 === 3) {
      props.s = null;
    } else if (i % 7 !== 2) {
      props.s = mixed && i % 6 === 0 ? i : WORDS[i % WORDS.length];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  // A start group (k = 9) whose only neighbour has a NULL `s`.
  g.addVertex({ id: 'lone', labels: ['P', 'Q'], properties: { k: 9 } });
  g.addEdge({
    id: 'lone-e',
    from: g.getVertexById('lone')!,
    to: g.getVertexById('v3')!,
    labels: ['E'],
    properties: {},
  });

  let e = 0;

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 1) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();

const without = (
  rows: readonly Record<string, unknown>[],
  col: string,
): Record<string, unknown>[] =>
  rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== col)));

const slot = (g: Graph, src: string): Record<string, unknown>[] | null => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as {
    chainStartGroupedFold:
      | ((graph: Graph, params: object) => Record<string, unknown>[] | null)
      | null;
  };

  return cl.chainStartGroupedFold === null ? null : cl.chainStartGroupedFold(g, {});
};

const SHAPES: [string, string, string][] = [
  ['one hop min', 'MATCH (a:Q)-[:E]->(b)', 'a.k AS k, min(b.s) AS m'],
  ['one hop max', 'MATCH (a:Q)-[:E]->(b)', 'a.k AS k, max(b.s) AS m'],
  [
    'two hops min + max + count',
    'MATCH (a)-[:E]->()-[:E]->(b)',
    'a.k AS k, min(b.s) AS lo, max(b.s) AS hi, count(b.s) AS c',
  ],
  [
    'OPTIONAL one hop min (item 3268)',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b)',
    'a.k AS k, min(b.s) AS m',
  ],
];

describe('a grouped string extremum through the chain fold, by rank (item 3271)', () => {
  const g = build(false);

  for (const [name, head, ret] of SHAPES) {
    test(name, () => {
      const src = `${head} RETURN ${ret}`;
      const want = canon(without(query(g, `${head} RETURN ${ret}, collect(b.s) AS zz`), 'zz'));
      const route = slot(g, src);

      expect(route).not.toBeNull();
      expect(canon(route!)).toEqual(want);
      expect(canon(query(g, src))).toEqual(want);
    });
  }

  test('not vacuous: groups really differ, and the all-null group answers null', () => {
    const rows = query(g, 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, min(b.s) AS m, max(b.s) AS x');

    expect(new Set(rows.map((r) => r.m)).size).toBeGreaterThan(1);
    expect(rows.find((r) => r.k === 9)).toEqual({ k: 9, m: null, x: null });
  });

  test('strings mixed with numbers DECLINE, and the general answer stands', () => {
    const mixed = build(true);
    const src = 'MATCH (a)-[:E]->(b) RETURN a.k AS k, min(b.s) AS m';

    expect(slot(mixed, src)).toBeNull();
    expect(canon(query(mixed, src))).toEqual(
      canon(
        without(
          query(mixed, `MATCH (a)-[:E]->(b) RETURN a.k AS k, min(b.s) AS m, collect(b.s) AS zz`),
          'zz',
        ),
      ),
    );
  });
});
