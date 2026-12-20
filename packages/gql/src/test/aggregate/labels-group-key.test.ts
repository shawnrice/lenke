import { describe, expect, test } from 'bun:test';

/**
 * Item 3658: a `labels(<var>)` GROUP KEY interns its lists per run (`groupKeyFactory` / `labelSetInterner`), on the
 * grouped chain fold (`RETURN labels(b) AS l, count(*)` over a hop) and on the node scan (item 3592's route, now sharing
 * the interner). Two labels are looked up by the ordered pair, with no sorted copy. ORACLE: `WITH …, abs(1) AS one`
 * before the RETURN, which the rungs refuse, so the general path groups by `labels()`' own fresh sorted list. The
 * fixture gives vertices 0, 1, 2 and 3 labels, ADDED IN REVERSE order, so the list must come back sorted.
 */
import { Graph } from '@lenke/core';

import { labelsGroupRunsForTest } from '../../executor/node-scan.js';
import { query } from '../../index.js';

const LABEL_SETS: readonly (readonly string[])[] = [
  ['P'],
  ['Q', 'P'],
  ['P', 'Q'],
  ['R', 'Q', 'P'],
  [],
  ['Q'],
  ['S', 'A'],
];

const g = new Graph();

for (let i = 0; i < 70; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: [...LABEL_SETS[i % LABEL_SETS.length]],
    properties: { n: i, k: i % 3 },
  });
}

for (let e = 0; e < 200; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 70}`)!,
    to: g.getVertexById(`v${(e * 11 + Math.floor(e / 70) * 3 + 1) % 70}`)!,
    labels: ['E'],
    properties: {},
  });
}

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a labels(<var>) group key (item 3658)', () => {
  for (const [text, oracle] of [
    [
      'MATCH (a)-[:E]->(b) RETURN labels(b) AS l, count(*) AS c',
      'MATCH (a)-[:E]->(b) WITH a, b, abs(1) AS one RETURN labels(b) AS l, count(*) AS c',
    ],
    [
      'MATCH (a:P)-[:E]->(b) RETURN labels(b) AS l, sum(b.n) AS s, min(b.k) AS m',
      'MATCH (a:P)-[:E]->(b) WITH a, b, abs(1) AS one RETURN labels(b) AS l, sum(b.n) AS s, min(b.k) AS m',
    ],
    [
      'MATCH (n) RETURN labels(n) AS l, count(*) AS c',
      'MATCH (n) WITH n, abs(1) AS one RETURN labels(n) AS l, count(*) AS c',
    ],
  ] as const) {
    test(text, () => {
      expect(bag(query(g, text))).toEqual(bag(query(g, oracle)));
    });
  }

  // Item 3659: a DISTINCT labels() argument on the ungrouped chain fold.
  for (const [text, oracle] of [
    [
      'MATCH (a)-[:E]->(b) RETURN count(DISTINCT labels(b)) AS c',
      'MATCH (a)-[:E]->(b) WITH a, b, abs(1) AS one RETURN count(DISTINCT labels(b)) AS c',
    ],
    [
      'MATCH (a:Q)<-[:E]-(b) RETURN count(DISTINCT labels(b)) AS c',
      'MATCH (a:Q)<-[:E]-(b) WITH a, b, abs(1) AS one RETURN count(DISTINCT labels(b)) AS c',
    ],
    [
      'MATCH (a)-[:E]->(b) RETURN count(labels(b)) AS c',
      'MATCH (a)-[:E]->(b) WITH a, b, abs(1) AS one RETURN count(labels(b)) AS c',
    ],
  ] as const) {
    test(text, () => {
      expect(query(g, text)).toEqual(query(g, oracle));
    });
  }

  test('not vacuous: the DISTINCT count sees every label combination, and [P, Q] in both orders once', () => {
    // 0, 1 (P), 1 (Q), 2 (P,Q), 2 (A,S), 3 (P,Q,R): six combinations, if every vertex is reached.
    const all = query(g, 'MATCH (a)-[:E]->(b) RETURN count(DISTINCT labels(b)) AS c')[0].c;

    expect(all).toBe(6);
  });

  test('the node scan takes the interned route', () => {
    const before = labelsGroupRunsForTest();

    query(g, 'MATCH (n) RETURN labels(n) AS l, count(*) AS c');
    expect(labelsGroupRunsForTest()).toBeGreaterThan(before);
  });

  test('not vacuous: groups of 0, 1, 2 and 3 labels, each list sorted', () => {
    const lists = query(g, 'MATCH (a)-[:E]->(b) RETURN labels(b) AS l, count(*) AS c').map(
      (r) => r.l as string[],
    );
    const sizes = new Set(lists.map((l) => l.length));

    expect([...sizes].toSorted()).toEqual([0, 1, 2, 3]);
    expect(lists.some((l) => JSON.stringify(l) === '["P","Q"]')).toBe(true);
    expect(lists.some((l) => JSON.stringify(l) === '["A","S"]')).toBe(true);
    expect(lists.every((l) => JSON.stringify(l) === JSON.stringify(l.toSorted()))).toBe(true);
    // ["P","Q"] arrives from both insertion orders; it must be ONE group.
    expect(lists.filter((l) => JSON.stringify(l) === '["P","Q"]').length).toBe(1);
  });

  test('a returned list is not shared with the next run', () => {
    const text = 'MATCH (a)-[:E]->(b) RETURN labels(b) AS l, count(*) AS c';
    const first = query(g, text);
    const want = bag(query(g, text));

    for (const r of first) {
      (r.l as string[]).push('MUTATED');
    }

    expect(bag(query(g, text))).toEqual(want);
  });
});
