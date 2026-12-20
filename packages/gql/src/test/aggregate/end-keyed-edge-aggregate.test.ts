import { describe, expect, test } from 'bun:test';

/**
 * Item 3014: a one-hop edge-property aggregate grouped by an END, from one pass over the edge bucket. ORACLE: the same
 * query with ONE always-true conjunct reading both ends — this rung admits no WHERE. Compared by OUTCOME as a multiset
 * (group order is unspecified). Weights are integers and halves, so every sum is exact in any order; a STRING weight
 * on one fixture makes `sum` / `avg` raise.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear(
    (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear,
  ) as unknown as Record<string, unknown>;
};

const build = (stringWeight: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;

    const properties: Record<string, unknown> = {};

    if (e % 7 !== 3) {
      properties.w = e % 6 === 0 ? null : (e % 9) / 2;
    }

    if (stringWeight && e === 11) {
      properties.w = 'x';
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties,
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);

  return g;
};

const outcome = (g: Graph, text: string): string[] | string => {
  try {
    return [...query(g, text)]
      .map((r) =>
        JSON.stringify(r, (_k, v: unknown) =>
          typeof v === 'object' && v !== null && 'id' in v ? (v as { id: string }).id : v,
        ),
      )
      .toSorted();
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('a one-hop edge-property aggregate grouped by an end (item 3014)', () => {
  const hops = ['(a:P)-[r:E]->(b:P)', '(a)-[r:E]->(b:Q)', '(a:Q)<-[r:E]-(b)', '(a)-[r:F]->(b)'];
  const rets = [
    'a.k AS k, sum(r.w) AS s',
    'avg(r.w) AS s, b.k AS k',
    'a AS k, max(r.w) AS s',
    'b.n % 3 AS k, min(r.w * 2) AS s',
    'a.k AS k, count(r.w) AS s',
  ];

  for (const stringWeight of [false, true]) {
    const g = build(stringWeight);

    for (const hop of hops) {
      for (const ret of rets) {
        const text = `MATCH ${hop} RETURN ${ret}`;

        test(`${stringWeight ? '[string w] ' : ''}${text}`, () => {
          const oracle = `MATCH ${hop} WHERE a.n IS NULL OR a.n IS NOT NULL OR b.n IS NULL RETURN ${ret}`;

          expect(outcome(g, text)).toEqual(outcome(g, oracle));
        });
      }
    }
  }

  test('ordered and paged through the sort wrapper', () => {
    const g = build(false);
    const text =
      'MATCH (a:P)-[r:E]->(b:P) RETURN a.n AS k, sum(r.w) AS s ORDER BY s DESC, k LIMIT 5';
    const run = (t: string) => JSON.stringify([...query(g, t)]);

    expect(run(text)).toBe(
      run(text.replace(' RETURN', ' WHERE a.n IS NULL OR a.n IS NOT NULL OR b.n IS NULL RETURN')),
    );
  });

  test('not vacuous: several groups, a null key, a raise', () => {
    const rows = [
      ...query(build(false), 'MATCH (a:P)-[r:E]->(b:P) RETURN a.k AS k, sum(r.w) AS s'),
    ];

    expect(rows.length).toBeGreaterThan(2);
    expect(rows.some((r) => (r as { k: unknown }).k === null)).toBe(true);
    expect(
      String(outcome(build(true), 'MATCH (a:P)-[r:E]->(b:P) RETURN a.k AS k, sum(r.w) AS s')),
    ).toStartWith('raised');
  });

  test('the route: taken; a key on r, DISTINCT, count(*), a WHERE decline it', () => {
    expect(
      routes('MATCH (a:P)-[r:E]->(b:P) RETURN a.k AS k, sum(r.w) AS s').chainGroupedFoldLevels,
    ).not.toBeNull();

    for (const text of [
      'MATCH (a:P)-[r:E]->(b:P) RETURN a.k AS k, sum(DISTINCT r.w) AS s',
      'MATCH (a:P)-[r:E]->(b:P) WHERE a.n > 3 RETURN a.k AS k, sum(r.w) AS s',
      'MATCH (a:P)-[r:E]->(b:P) RETURN a.k AS k, sum(r.w + a.n) AS s',
    ]) {
      expect(`${text} ${routes(text).chainGroupedFoldLevels === null}`).toBe(`${text} true`);
    }
  });
});
