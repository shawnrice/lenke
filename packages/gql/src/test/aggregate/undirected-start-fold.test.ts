/**
 * Item 3272: a ONE-hop UNDIRECTED start-keyed grouped fold (`MATCH (a)-[:E]-(b) RETURN a.k, sum(b.n)`) through the
 * chain fold's undirected level, where item 3096's tally declines. ORACLE: the same query with an extra `collect(b.n)`
 * column, which the fold refuses, answered by the general path; the column is dropped before comparing. The ROUTE
 * slot's own rows are compared too, as multisets. The fixture has self-loops (ONE undirected match each, `expand`'s
 * once-only rule), a parallel pair, an `F` edge (another type), null and missing values, and a far label.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const props: Record<string, unknown> = { k: i % 5 };

    if (i % 8 === 3) {
      props.n = null;
    } else if (i % 7 !== 2) {
      props.n = i;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  let e = 0;
  const edge = (a: number, b: number, label = 'E'): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels: [label],
      properties: {},
    });
  };

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      edge(i, (i * 7 + j * 11 + 1) % 40);
    }
  }

  edge(3, 3);
  edge(6, 6);
  edge(5, 9);
  edge(5, 9);
  edge(9, 12, 'F');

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
  ['sum', 'MATCH (a:Q)-[:E]-(b)', 'a.k AS k, sum(b.n) AS s'],
  ['avg + count(b.n)', 'MATCH (a)-[:E]-(b)', 'a.k AS k, avg(b.n) AS m, count(b.n) AS c'],
  ['max with a far label', 'MATCH (a)-[:E]-(b:Q)', 'a.k AS k, max(b.n) AS m'],
];

describe('a one-hop undirected start-keyed grouped fold (item 3272)', () => {
  const g = build();

  for (const [name, head, ret] of SHAPES) {
    test(name, () => {
      const src = `${head} RETURN ${ret}`;
      const want = canon(without(query(g, `${head} RETURN ${ret}, collect(b.n) AS zz`), 'zz'));
      const route = slot(g, src);

      expect(route).not.toBeNull();
      expect(canon(route!)).toEqual(want);
      expect(canon(query(g, src))).toEqual(want);
    });
  }

  test('not vacuous: the fixture self-loops are matched', () => {
    const loops = query(g, 'MATCH (a)-[:E]-(b) WHERE a = b RETURN count(*) AS c');

    // The two added loops at least (the generated edges add more); a lone self-loop is ONE undirected match (probed).
    expect(loops[0].c as number).toBeGreaterThanOrEqual(2);
  });

  test('the grouped COUNT keeps its own one-hop rung (item 3096): the fold slot declines it', () => {
    expect(slot(g, 'MATCH (a:Q)-[:E]-(b) RETURN a.k AS k, count(*) AS c')).toBeNull();
  });
});
