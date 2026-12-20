/**
 * Item 3277: a START-keyed grouped `count(*)` over a chain CLOSED on its start, through item 3137's opening and item
 * 2980's endpoint `eq` in the start-keyed fold. ORACLE: the same query with an always-true `WHERE a.k = a.k OR a.k IS
 * NULL` (a WHERE stops `openClosedChain`, so the general matcher answers). Compared as MULTISETS. The fixture is dense
 * with cycles: self-loops, a parallel pair, an `E`+`F` edge, a null key and a missing key.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const build = (): Graph => {
  const g = new Graph();
  const N = 18;

  for (let i = 0; i < N; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 7 === 3) {
      props.k = null;
    } else if (i % 7 !== 5) {
      props.k = i % 4;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  let e = 0;
  let s = 9;
  const edge = (a: number, b: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: {},
    });
  };

  for (let k = 0; k < N * 6; k += 1) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const a = s % N;

    s = (s * 1103515245 + 12345) % 2147483648;
    edge(a, s % N, [k % 3 === 0 ? 'F' : 'E']);
  }

  edge(2, 2, ['E']);
  edge(3, 3, ['F']);
  edge(4, 5, ['E']);
  edge(4, 5, ['E']);
  edge(6, 7, ['E', 'F']);

  return g;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();

const TRUE = 'WHERE a.k = a.k OR a.k IS NULL';

const CASES: [string, string, string][] = [
  ['triangle', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a)', 'a.k AS k, count(*) AS c'],
  ['triangle, count first', 'MATCH (a)-[:E]->(b)-[:E]->(c)-[:E]->(a)', 'count(*) AS c, a.k AS k'],
  ['2-cycle', 'MATCH (a)-[:E]->(b)-[:F]->(a)', 'a.k AS k, count(*) AS c'],
  ['square', 'MATCH (a:Q)-[:E]->(b)-[:E]->(c)-[:E]->(d)-[:F]->(a)', 'a.k AS k, count(*) AS c'],
  [
    'comma spelling (items 3273 / 3274 splice it)',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c)',
    'a.k AS k, count(*) AS c',
  ],
  [
    'a MIDDLE key (declines to the general path)',
    'MATCH (a)-[:E]->(b)-[:E]->(c)-[:E]->(a)',
    'b.k AS k, count(*) AS c',
  ],
];

describe('a start-keyed grouped count over a closed chain (item 3277)', () => {
  const g = build();

  for (const [name, match, ret] of CASES) {
    test(name, () => {
      const want = canon(query(g, `${match} ${TRUE} RETURN ${ret}`));

      expect(want.length).toBeGreaterThan(1);
      expect(canon(query(g, `${match} RETURN ${ret}`))).toEqual(want);
    });
  }

  test('the ROUTE fires and its own rows match (an answer-equivalent route needs its own check)', () => {
    for (const [match, ret] of [
      ['MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a)', 'a.k AS k, count(*) AS c'],
      ['MATCH (a:Q)-[:E]->(b)-[:E]->(c)-[:E]->(d)-[:F]->(a)', 'a.k AS k, count(*) AS c'],
    ]) {
      const q = parse(`${match} RETURN ${ret}`) as never as { parts: readonly never[] };
      const cl = compileLinear(q.parts[0]) as unknown as {
        chainStartGroupedFold:
          | ((graph: Graph, params: object) => Record<string, unknown>[] | null)
          | null;
      };

      expect(cl.chainStartGroupedFold).not.toBeNull();
      expect(canon(cl.chainStartGroupedFold!(g, {})!)).toEqual(
        canon(query(g, `${match} ${TRUE} RETURN ${ret}`)),
      );
    }
  });

  test('not vacuous: closed walks are a strict subset of the open ones', () => {
    const closed = query(g, 'MATCH (a)-[:E]->(b)-[:E]->(c)-[:E]->(a) RETURN count(*) AS c');
    const open = query(g, 'MATCH (a)-[:E]->(b)-[:E]->(c)-[:E]->(z) RETURN count(*) AS c');

    expect((closed[0].c as number) > 0).toBe(true);
    expect((closed[0].c as number) < (open[0].c as number)).toBe(true);
  });
});
