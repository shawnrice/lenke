import { describe, expect, test } from 'bun:test';

/**
 * Item 2984: a quantified hop of depth <= 2 grouped by the far node, from per-length walk counts with the depth-2
 * self-loop correction under `trail`. Each shape must equal the general path as a MULTISET (group order is
 * unspecified, 2026-11-22), reached by a vacuous `WHERE` the rung refuses.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 34; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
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

  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 30, ['E']);
    edge(i, (i * i + 5) % 30, i % 4 === 0 ? ['F'] : ['E']);
  }

  // SELF-LOOPS — the depth-2 trail correction's whole subject: ONE at v4 (a P), TWO at v9 (a Q), one of type F at
  // v12, and one carrying BOTH types at v15. Plus a parallel pair and a two-type edge between distinct vertices.
  edge(4, 4, ['E']);
  edge(9, 9, ['E']);
  edge(9, 9, ['E']);
  edge(12, 12, ['F']);
  edge(15, 15, ['E', 'F']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 11, ['E', 'F']);
  // Item 3009: a 2-cycle with a PARALLEL reverse edge (the depth-3 `e0 == e2` term is COUNTED per reverse edge).
  edge(20, 21, ['E']);
  edge(21, 20, ['E']);
  edge(21, 20, ['E']);

  return g;
};

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a quantified hop grouped by the far node (item 2984)', () => {
  const g = build();
  const hops = [
    '(a)-[:E]->{1,2}(z)',
    '(a:Q)-[:E]->{1,2}(z:P)',
    '(a:P)<-[:E]-{1,2}(z:Q)',
    '(a)-[:E]->{2}(z)',
    '(a:Q)-[:F]->{0,2}(z)',
    '(a)-[:E]->{0,1}(z:Q)',
    '(a:P)-[:E]->{1}(z)',
    // Item 3009: depth 3.
    '(a)-[:E]->{1,3}(z)',
    '(a:Q)-[:E]->{3}(z:P)',
    '(a:P)<-[:E]-{2,3}(z)',
    '(a:Q)-[:F]->{0,3}(z)',
    '(a)-[:E]->{3}(z)',
  ];
  const rets = ['z.k AS g, count(*) AS c', 'count(*) AS c, z AS g', 'z.n % 4 AS g, count(*) AS c'];

  for (const mode of ['', 'WALK ', 'TRAIL ']) {
    for (const hop of hops) {
      for (const ret of rets) {
        const text = `MATCH ${mode}${hop} RETURN ${ret}`;

        test(text, () => {
          const oracle = `MATCH ${mode}${hop} WHERE z.n IS NULL OR z.n IS NOT NULL RETURN ${ret}`;

          expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
        });
      }
    }
  }

  test('not vacuous: trail and walk differ exactly where self-loops are', () => {
    const run = (mode: string) =>
      [...query(g, `MATCH ${mode}(a)-[:E]->{2}(z) RETURN z AS g, count(*) AS c`)] as {
        g: { id: string };
        c: number;
      }[];
    const byId = (rows: ReturnType<typeof run>) => new Map(rows.map((r) => [r.g.id, r.c]));
    const trail = byId(run(''));
    const walk = byId(run('WALK '));

    // v4 has one E self-loop, v9 two, v15 one (E|F): each loses exactly that many trails at itself.
    expect((walk.get('v4') ?? 0) - (trail.get('v4') ?? 0)).toBe(1);
    expect((walk.get('v9') ?? 0) - (trail.get('v9') ?? 0)).toBe(2);
    expect((walk.get('v15') ?? 0) - (trail.get('v15') ?? 0)).toBe(1);
  });

  // An UNREAD relationship variable reaches the rung (an upstream pass drops the unused name): same answer.
  test('an unread relationship variable', () => {
    const text = 'MATCH (a:Q)-[r:E]->{1,2}(z:P) RETURN z.k AS g, count(*) AS c';

    expect(bag([...query(g, text)])).toEqual(
      bag([...query(g, text.replace(' RETURN', ' WHERE z.n IS NULL OR z.n IS NOT NULL RETURN'))]),
    );
  });

  test('ordered and paged', () => {
    const text =
      'MATCH (a:Q)-[:E]->{1,2}(z:P) RETURN z.n AS g, count(*) AS c ORDER BY c DESC, g LIMIT 5';

    expect([...query(g, text)]).toEqual([
      ...query(g, text.replace(' RETURN', ' WHERE z.n IS NULL OR z.n IS NOT NULL RETURN')),
    ]);
  });

  test('not vacuous at depth 3: trail and walk differ, over self-loops and the parallel 2-cycle', () => {
    const run = (mode: string) =>
      new Map(
        (
          [...query(g, `MATCH ${mode}(a)-[:E]->{3}(z) RETURN z AS g, count(*) AS c`)] as {
            g: { id: string };
            c: number;
          }[]
        ).map((r) => [r.g.id, r.c]),
      );
    const trail = run('');
    const walk = run('WALK ');
    const lost = ['v20', 'v21', 'v4', 'v9'].map((id) => (walk.get(id) ?? 0) - (trail.get(id) ?? 0));

    expect(lost.every((d) => d > 0)).toBe(true);
  });

  test('the route: depth 3 is taken (item 3009)', () => {
    expect(
      routes('MATCH (a:Q)-[:E]->{1,3}(z:P) RETURN z.k AS g, count(*) AS c').chainGroupedFoldLevels,
    ).not.toBeNull();
  });

  test('the route: taken for depth <= 2; declined for depth 4, an undirected hop, a start key, ACYCLIC', () => {
    expect(
      routes('MATCH (a:Q)-[:E]->{1,2}(z:P) RETURN z.k AS g, count(*) AS c').chainGroupedFoldLevels,
    ).not.toBeNull();

    for (const text of [
      'MATCH (a:Q)-[:E]->{1,4}(z:P) RETURN z.k AS g, count(*) AS c',
      'MATCH (a:Q)-[:E]-{1,2}(z:P) RETURN z.k AS g, count(*) AS c',
      'MATCH (a:Q)-[:E]->{1,2}(z:P) RETURN a.k AS g, count(*) AS c',
      'MATCH ACYCLIC (a:Q)-[:E]->{1,2}(z:P) RETURN z.k AS g, count(*) AS c',
    ]) {
      expect(`${text} ${routes(text).chainGroupedFoldLevels === null}`).toBe(`${text} true`);
    }
  });
});
