import { describe, expect, test } from 'bun:test';

/**
 * Item 3007: a chain count GROUPED BY a start key AND a far key, from per-pair walk multiplicities. Compared as a
 * MULTISET (group order is unspecified) against ONE conjunct reading both ends, vacuous under nulls, which the rung
 * refuses (it admits no WHERE) — item 3005's lesson: single-end conjuncts can ride a gate split.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const c = compileLinear(
    (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear,
  ) as unknown as Record<string, unknown>;

  return Object.keys(c).filter(
    (k) => !['clauses', 'writes', 'withPrefix'].includes(k) && c[k] !== null,
  );
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { k: i % 4 };

    if (i % 11 !== 4) {
      properties.n = i % 9 === 2 ? null : (i * 7) % 5;
    }

    if (i % 13 === 6) {
      properties.n = '1';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const bag = (rows: readonly unknown[]): string[] =>
  rows
    .map((r) =>
      JSON.stringify(r, (_k, v: unknown) =>
        typeof v === 'object' && v !== null && 'id' in v ? (v as { id: string }).id : v,
      ),
    )
    .toSorted();

const outcome = (run: () => string[]): string[] | string => {
  try {
    return run();
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('a chain count grouped by a start key and a far key (item 3007)', () => {
  const g = build();
  const chains = [
    'MATCH (a:P)-[:E]->(z:P)',
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)<-[:E]-(b)-[:F]->(z)',
    // Item 3022: a MIDDLE label (every vertex is `P`, so only `Q` filters the middle).
    'MATCH (a:P)-[:E]->(b:Q)-[:E]->(z)',
    'MATCH (a)-[:E]->(b:P)-[:E]->(c)-[:E]->(z:Q)',
  ];
  const rets = [
    'a.k AS x, z.k AS y, count(*) AS c',
    'z.n AS y, count(*) AS c, a.n AS x',
    'count(*) AS c, a AS x, z.k % 2 AS y',
    'a.n + 1 AS x, z AS y, count(*) AS c',
  ];

  for (const chain of chains) {
    for (const ret of rets) {
      const text = `${chain} RETURN ${ret}`;

      test(text, () => {
        const oracle = `${chain} WHERE a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL RETURN ${ret}`;

        // An OUTCOME, not just rows: `a.n + 1` over the fixture's string `'1'` RAISES, and must raise on both sides.
        expect(outcome(() => bag([...query(g, text)]))).toEqual(
          outcome(() => bag([...query(g, oracle)])),
        );
      });
    }
  }

  test('ordered and paged through the sort wrapper', () => {
    const text =
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN a.k AS x, z.k AS y, count(*) AS c ORDER BY c DESC, x, y LIMIT 4';

    expect([...query(g, text)]).toEqual([
      ...query(
        g,
        text.replace(' RETURN', ' WHERE a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL RETURN'),
      ),
    ]);
  });

  test('not vacuous: several groups, counts above one, a null key', () => {
    const rows = [
      ...query(g, 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN a.k AS x, z.n AS y, count(*) AS c'),
    ] as {
      y: unknown;
      c: number;
    }[];

    expect(rows.length).toBeGreaterThan(4);
    expect(rows.some((r) => r.c > 1)).toBe(true);
    expect(rows.some((r) => r.y === null)).toBe(true);
  });

  test('the route: two end keys take chainGroupedFoldLevels; a middle key does not', () => {
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN a.k AS x, z.k AS y, count(*) AS c'),
    ).toContain('chainGroupedFoldLevels');
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN a.k AS x, b.k AS y, count(*) AS c'),
    ).not.toContain('chainGroupedFoldLevels');
  });

  // Item 3022: two hops run per MIDDLE with a dense K x K accumulator, or a Map past K^2 = 2^22. Element keys over
  // 2,200 vertices put K^2 near 4.8M, so this case takes the SPARSE branch the small fixture never reaches.
  test('a large key space (element keys, 2,200 vertices) takes the sparse accumulator and agrees', () => {
    const big = new Graph();
    const N = 2200;

    for (let i = 0; i < N; i += 1) {
      big.addVertex({
        id: `w${i}`,
        labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
        properties: { n: i % 7 },
      });
    }

    for (let i = 0; i < N; i += 1) {
      for (const [j, to] of [(i * 7 + 3) % N, (i * 13 + 5) % N, i].entries()) {
        big.addEdge({
          id: `f${i}-${j}`,
          from: big.getVertexById(`w${i}`)!,
          to: big.getVertexById(`w${to}`)!,
          labels: ['E'],
          properties: {},
        });
      }
    }

    const text = 'MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN a AS x, z AS y, count(*) AS c';
    const rows = bag([...query(big, text)]);

    expect(rows.length).toBeGreaterThan(2048);
    expect(rows).toEqual(
      bag([
        ...query(
          big,
          text.replace(' RETURN', ' WHERE a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL RETURN'),
        ),
      ]),
    );
  });
});
