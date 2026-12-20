import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

/*
 * Item 3051: a two-hop aggregate over the MIDDLE node grouped by a far key, weighted per middle by its qualifying
 * start in-edges (8.5 s -> see CLOSED.md at 200,000 nodes). The ORACLE is the same query with an always-true conjunct
 * over all three nodes, which this rung declines.
 *
 * Integer middle values keep every sum exact. The fixture has self-loops, parallel edges (so a weight above one), two
 * edge types, labels on a subset, middles with no value, and far keys that split `1` / `'1'` and `0` / `-0`.
 */
const fixture = (mid: (i: number) => unknown): Graph => {
  const g = new Graph();
  const keys: unknown[] = [1, '1', 1, 0, -0, 2, 3, undefined, 'x', 2, 1, 4, 0, 5];
  const n = keys.length;

  keys.forEach((k, i) => {
    const props: Record<string, unknown> = { n: i };
    const v = mid(i);

    if (k !== undefined) {
      props.k = k;
    }

    if (v !== undefined) {
      props.m = v;
    }

    g.addVertex({
      id: `v${String(i)}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: props,
    });
  });

  let e = 0;
  const edge = (from: number, to: number, type: string): void => {
    g.addEdge({
      id: `e${String(e)}`,
      from: g.getVertexById(`v${String(from)}`)!,
      to: g.getVertexById(`v${String(to)}`)!,
      labels: [type],
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < n; i += 1) {
    edge(i, (i * 5 + 1) % n, 'E');
    edge(i, (i * 3 + 2) % n, i % 2 === 0 ? 'E' : 'F');
  }

  edge(4, 4, 'E');
  edge(1, 2, 'E');
  edge(1, 2, 'E');
  edge(6, 1, 'E');

  return g;
};

const routes = (text: string): string[] => {
  const q = parse(text) as never as { parts: readonly never[] };

  return Object.entries(compileLinear(q.parts[0]) as unknown as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k);
};

const bag = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r, (_k, v: unknown) => (Number.isNaN(v) ? 'NaN' : v))).sort();

const ALWAYS = '(a.n IS NULL OR a.n IS NOT NULL OR b.n IS NULL OR z.n IS NULL)';

const outcome = (g: Graph, text: string): string => {
  try {
    return JSON.stringify(bag(query(g, text)));
  } catch (error) {
    return `RAISE ${String(error)}`;
  }
};

describe('a two-hop MIDDLE aggregate grouped by a far key (item 3051)', () => {
  const g = fixture((i) => (i % 4 === 2 ? undefined : i * 3 - 7));
  const heads = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)-[:E]->(b)-[:F]->(z)',
    'MATCH (a)<-[:E]-(b:Q)-[:E]->(z:P)',
    'MATCH (a)-[:E]->(b)<-[:E]-(z:Q)',
  ];

  for (const head of heads) {
    for (const agg of [
      'count(b.m)',
      'sum(b.m)',
      'avg(b.m)',
      'min(b.m)',
      'max(b.m)',
      'sum(b.m * 2 + b.n)',
    ]) {
      const ret = `RETURN z.k AS k, ${agg} AS v`;
      const text = `${head} ${ret}`;

      test(`${head} ${agg}`, () => {
        expect(routes(text)).toEqual(['chainGroupedFoldLevels']);
        expect(bag(query(g, text))).toStrictEqual(bag(query(g, `${head} WHERE ${ALWAYS} ${ret}`)));
      });
    }
  }

  test('the aggregate column may come first (column order kept), and a sorted page rides the same rung', () => {
    const [head] = heads;
    const first = `${head} RETURN sum(b.m) AS v, z.k AS k`;
    const paged = `${head} RETURN z.k AS k, max(b.m) AS v ORDER BY v DESC, k LIMIT 3`;

    for (const text of [first, paged]) {
      expect(routes(text)).toEqual(['chainGroupedFoldLevels']);
    }

    // `bag` serializes each row in its own key order, so a swapped column fails here.
    expect(bag(query(g, first))).toStrictEqual(
      bag(query(g, `${head} WHERE ${ALWAYS} RETURN sum(b.m) AS v, z.k AS k`)),
    );
    // A total order (value, then key), so positional; as JSON, because `0` and `-0` are ONE group key and which member
    // represents it is first-seen, which is walk order (unspecified, 2026-11-22).
    expect(JSON.stringify(query(g, paged))).toBe(
      JSON.stringify(
        query(
          g,
          `${head} WHERE ${ALWAYS} RETURN z.k AS k, max(b.m) AS v ORDER BY v DESC, k LIMIT 3`,
        ),
      ),
    );
  });

  test('a non-number, a NaN under max and a -0 under min DECLINE at run time: the general path answers or raises', () => {
    const [head] = heads;

    for (const [mid, agg] of [
      [(i: number) => (i === 5 ? 'str' : i), 'sum(b.m)'],
      [(i: number) => (i === 5 ? 'str' : i), 'max(b.m)'],
      [(i: number) => (i === 5 ? Number.NaN : i), 'max(b.m)'],
      [(i: number) => (i === 5 ? -0 : i + 1), 'min(b.m)'],
      [(i: number) => (i === 5 ? Number.NaN : i), 'sum(b.m)'],
    ] as const) {
      const h = fixture(mid);
      const ret = `RETURN z.k AS k, ${agg} AS v`;

      expect(outcome(h, `${head} ${ret}`)).toBe(outcome(h, `${head} WHERE ${ALWAYS} ${ret}`));
    }
  });

  test('declines: DISTINCT, a start key, two aggregates, an aggregate over an end, three hops', () => {
    for (const text of [
      `${heads[0]} RETURN z.k AS k, sum(DISTINCT b.m) AS v`,
      `${heads[0]} RETURN a.k AS k, sum(b.m) AS v`,
      `${heads[0]} RETURN z.k AS k, sum(b.m) AS v, max(b.m) AS w`,
      `${heads[0]} RETURN z.k AS k, sum(a.n) AS v`,
      'MATCH (a:P)-[:E]->(b)-[:E]->(c)-[:E]->(z:P) RETURN z.k AS k, sum(b.m) AS v',
    ]) {
      expect(routes(text)).not.toContain('chainGroupedFoldLevels');
    }
  });
});
