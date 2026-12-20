import { describe, expect, test } from 'bun:test';

/**
 * Item 3294: a start-keyed `{m,n}` (n <= 2) quantified one-type hop count, per start with a self-loop TRAIL term. Each
 * shape's ROUTE value and full answer must equal, as a multiset keeping column order, the general path through
 * `WITH a, b, abs(1) AS one` (the rung refuses three clauses; a bare `WITH a, b` is dropped as a pass-through and would
 * reach the rung itself — its first oracle, which every mutant survived). The fixture has self-loops (the trail term), a vertex with TWO
 * self-loops, parallel edges, two-cycles (legal trails: different edges), a second edge type, null and absent keys, and
 * two labels for the far test.
 */
import { Graph } from '@lenke/core';

import { detectStartGroupedVarLengthCount } from '../../executor/paths/start-grouped-var-length.js';
import type { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const clausesOf = (text: string): Linear['clauses'] => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return ((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear).clauses;
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, label = 'E'): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [label],
      properties: {},
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 7 + 3) % 20);

    if (i % 3 === 0) {
      edge(i, (i * 5 + 1) % 20, i % 2 === 0 ? 'F' : 'E');
    }
  }

  edge(4, 4);
  edge(9, 9);
  edge(9, 9);
  edge(6, 11);
  edge(6, 11);
  edge(11, 6);
  edge(12, 15);
  edge(15, 12);

  return g;
};

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a start-keyed quantified hop count of depth <= 2 (item 3294)', () => {
  const g = build();
  const heads = ['MATCH', 'MATCH WALK', 'MATCH TRAIL'];
  const hops = [
    '(a:P)-[:E]->{1,2}(b)',
    '(a:Q)-[:E]->{0,2}(b:Q)',
    '(a)<-[:E]-{2,2}(b)',
    '(a:P)-[:E]->{0,1}(b:Q)',
    '(a)-[:F]->{1,2}(b)',
    // v4 is P but not Q and carries a self-loop: the trail term must NOT fire for a start failing the far label.
    '(a:P)-[:E]->{1,2}(b:Q)',
  ];
  const rets = ['a.k AS k, count(*) AS c', 'count(b) AS c, a.k AS k'];

  for (const head of heads) {
    for (const hop of hops) {
      for (const ret of rets) {
        const text = `${head} ${hop} RETURN ${ret}`;

        test(text, () => {
          // `abs(1) AS one` keeps the WITH: a bare `WITH a, b` is dropped by `dropPassThroughWith` and reaches this rung.
          const want = bag(query(g, `${head} ${hop} WITH a, b, abs(1) AS one RETURN ${ret}`));
          const route = detectStartGroupedVarLengthCount(clausesOf(text));

          expect(route).not.toBeNull();
          expect(bag(route!(g, {}))).toEqual(want);
          expect(bag(query(g, text))).toEqual(want);
        });
      }
    }
  }

  test('not vacuous: TRAIL and WALK differ on this fixture (the self-loop term bites)', () => {
    const c = (head: string): number =>
      query(g, `${head} (a)-[:E]->{2,2}(b) RETURN count(*) AS c`)[0].c as number;

    expect(c('MATCH WALK')).toBeGreaterThan(c('MATCH TRAIL'));
  });

  test('declines: depth 3, undirected, a far key, a WHERE, ACYCLIC, two types', () => {
    for (const text of [
      'MATCH (a:P)-[:E]->{1,3}(b) RETURN a.k AS k, count(*) AS c',
      'MATCH (a:P)-[:E]-{1,2}(b) RETURN a.k AS k, count(*) AS c',
      'MATCH (a:P)-[:E]->{1,2}(b) RETURN b.k AS k, count(*) AS c',
      'MATCH (a:P)-[:E]->{1,2}(b) WHERE b.n > 3 RETURN a.k AS k, count(*) AS c',
      'MATCH ACYCLIC (a:P)-[:E]->{1,2}(b) RETURN a.k AS k, count(*) AS c',
      'MATCH (a:P)-[:E|F]->{1,2}(b) RETURN a.k AS k, count(*) AS c',
    ]) {
      expect(detectStartGroupedVarLengthCount(clausesOf(text))).toBeNull();
    }
  });
});
