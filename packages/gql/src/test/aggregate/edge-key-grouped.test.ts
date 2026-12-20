import { describe, expect, test } from 'bun:test';

/**
 * Item 2992: `MATCH (a)-[r:T]->(b) RETURN <key on r>, count(*)` from one pass over the type's edge bucket. Each shape
 * must equal the general path as a MULTISET (group order is unspecified, 2026-11-22), reached by a vacuous two-end
 * `WHERE`, which the rung refuses.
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

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      // Weights with repeats, a stored null and some absent.
      properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : e % 4 },
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 7 + 3) % 20, ['E']);
    edge(i, (i * i + 5) % 20, i % 3 === 0 ? ['F'] : ['E']);
  }

  // A self-loop, a parallel pair, and TWO-TYPE edges (one a self-loop): each is one E edge, met once.
  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 12, ['E', 'F']);
  edge(13, 13, ['E', 'F']);

  return g;
};

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();
const VACUOUS = '(a.n IS NULL OR b.n IS NOT NULL OR a.n = b.n)';

describe('a one-hop count grouped by the relationship (item 2992)', () => {
  const g = build();
  const patterns = [
    '(a)-[r:E]->(b)',
    '(a:Q)-[r:E]->(b)',
    '(a)-[r:E]->(b:Q)',
    '(a:Q)<-[r:E]-(b:P)',
    '(a)-[r:F]->(b)',
  ];
  const rets = ['r.w AS w, count(*) AS c', 'count(*) AS c, r.w % 2 AS w', 'r AS w, count(*) AS c'];

  for (const pattern of patterns) {
    for (const ret of rets) {
      const text = `MATCH ${pattern} RETURN ${ret}`;

      test(text, () => {
        expect(bag([...query(g, text)])).toEqual(
          bag([...query(g, `MATCH ${pattern} WHERE ${VACUOUS} RETURN ${ret}`)]),
        );
      });
    }
  }

  // Item 488's collision: a relationship named like an end matches nothing.
  test('item 3524: a labelled start reads ITS type bucket, not its first one', () => {
    // Every start's FIRST adjacency bucket is F (inserted before its E edges), so reading the first bucket answers F.
    const h = new Graph();

    for (let i = 0; i < 6; i += 1) {
      h.addVertex({ id: `s${i}`, labels: i % 2 === 0 ? ['Q'] : ['P'], properties: { n: i } });
    }

    for (let i = 0; i < 6; i += 1) {
      const from = h.getVertexById(`s${i}`)!;

      h.addEdge({ id: `f${i}`, from, to: from, labels: ['F'], properties: { w: 100 + i } });

      for (let j = 0; j < 2; j += 1) {
        h.addEdge({
          id: `e${i}-${j}`,
          from,
          to: h.getVertexById(`s${(i + j + 1) % 6}`)!,
          labels: ['E'],
          properties: { w: (i + j) % 3 },
        });
      }
    }

    for (const text of [
      'MATCH (a:Q)-[r:E]->(b) RETURN r.w AS w, count(*) AS c',
      'MATCH (a:Q)<-[r:E]-(b) RETURN r.w AS w, count(*) AS c',
    ]) {
      expect(bag([...query(h, text)])).toEqual(
        bag([...query(h, text.replace(' RETURN', ` WHERE ${VACUOUS} RETURN`))]),
      );
    }
  });

  test('a relationship named like an end matches nothing', () => {
    expect([...query(g, 'MATCH (:P)-[y:E]->(y) RETURN y.w AS w, count(*) AS c')]).toEqual([]);
    expect([...query(g, 'MATCH (x:P)-[x:E]->(b) RETURN x.w AS w, count(*) AS c')]).toEqual([]);
  });

  test('ordered and paged', () => {
    const text = 'MATCH (a)-[r:E]->(b) RETURN r.w AS w, count(*) AS c ORDER BY c DESC, w LIMIT 3';

    expect([...query(g, text)]).toEqual([
      ...query(g, text.replace(' RETURN', ` WHERE ${VACUOUS} RETURN`)),
    ]);
  });

  test('not vacuous: several groups, a null key among them, and the counts differ', () => {
    const rows = [...query(g, 'MATCH (a)-[r:E]->(b) RETURN r.w AS w, count(*) AS c')] as {
      w: unknown;
      c: number;
    }[];

    expect(rows.length).toBeGreaterThan(2);
    expect(rows.some((r) => r.w === null)).toBe(true);
    expect(new Set(rows.map((r) => r.c)).size).toBeGreaterThan(1);
  });

  test('the route: taken for a relationship key; declined alternation, or an end key', () => {
    expect(
      routes('MATCH (a)-[r:E]->(b) RETURN r.w AS w, count(*) AS c').chainGroupedFoldLevels,
    ).not.toBeNull();

    // Item 3576: an UNDIRECTED hop between unlabelled ends is now TAKEN (each edge twice, a self-loop once); its answers
    // are pinned in `edge-key-undirected.test.ts`.
    expect(
      routes('MATCH (a)-[r:E]-(b) RETURN r.w AS w, count(*) AS c').chainGroupedFoldLevels,
    ).not.toBeNull();

    for (const text of [
      'MATCH (a)-[r:E|F]->(b) RETURN r.w AS w, count(*) AS c',
      'MATCH (a)-[r:E]->(b) RETURN b.n + r.w AS w, count(*) AS c',
    ]) {
      expect(`${text} ${routes(text).chainGroupedFoldLevels === null}`).toBe(`${text} true`);
    }

    // Item 3136: an END aggregate grouped by the relationship is now TAKEN by the same slot, through item 3014's
    // rung (its mirror shape). It was declined here only because nothing took it; its answers are pinned in
    // `rel-keyed-end-aggregate.test.ts`.
    expect(
      routes('MATCH (a)-[r:E]->(b) RETURN r.w AS w, sum(b.n) AS c').chainGroupedFoldLevels,
    ).not.toBeNull();
  });
});
