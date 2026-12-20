import { describe, expect, test } from 'bun:test';

/**
 * Item 2979: `MATCH (a) OPTIONAL MATCH (a)-…->(z) RETURN <key on a>, count(z)` from the start-side walk recurrence.
 * Each shape must equal the general path as a MULTISET (group order is unspecified, 2026-11-22), reached by a
 * vacuous `WHERE` on the OPTIONAL clause, which the rung refuses.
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

  // v30..v33 have no edges at all: their optional match is null-padded.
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

  // Uneven: i*i+5 is not a permutation of 30, and every fifth vertex has no out-edge of type E.
  for (let i = 0; i < 30; i += 1) {
    if (i % 5 !== 0) {
      edge(i, (i * 7 + 3) % 30, ['E']);
    }

    edge(i, (i * i + 5) % 30, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  // An edge carrying BOTH types: an `[:E]` segment must see it once.
  edge(10, 11, ['E', 'F']);

  return g;
};

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('an OPTIONAL chain grouped by the start (item 2979)', () => {
  const g = build();
  const chains: [string, string][] = [
    ['(a)-[:E]->(b:P)-[:E]->(z:P)', 'z'],
    ['(a)-[:E]->(b)-[:E]->(z:Q)', 'z'],
    ['(a)<-[:E]-(b:P)-[:F]->(z)', 'z'],
    ['(a)-[:E]->(b:Q)-[:E]->(c:P)<-[:E]-(z:P)', 'z'],
    ['(a)-[:E]->(b:P)-[:E]->(z:Q)', 'b'],
  ];
  const starts = ['(a:P)', '(a:Q)', '(a)'];
  const keys = ['a.k AS k', 'a.n % 4 AS k', 'a AS k'];

  for (const [chain, counted] of chains) {
    for (const start of starts) {
      for (const key of keys) {
        for (const count of [`count(${counted}) AS c`, 'count(*) AS c']) {
          const ret = key.startsWith('a.n') ? `${count}, ${key}` : `${key}, ${count}`;
          const text = `MATCH ${start} OPTIONAL MATCH ${chain} RETURN ${ret}`;

          test(text, () => {
            const oracle = `MATCH ${start} OPTIONAL MATCH ${chain} WHERE z.n IS NULL OR z.n IS NOT NULL RETURN ${ret}`;

            expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
          });
        }
      }
    }
  }

  // `count(a)` counts the START, which the null-padded row still binds: not the walk count. It reaches the rung as
  // `count(*)` (an upstream pass rewrites a count of a non-optional binding), so this pins that answer.
  test('count of the start itself equals the general path', () => {
    const tail = 'RETURN a.k AS k, count(a) AS c';
    const chain = 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:P)-[:E]->(z:Q)';

    expect(bag([...query(g, `${chain} ${tail}`)])).toEqual(
      bag([...query(g, `${chain} WHERE z.n IS NULL OR z.n IS NOT NULL ${tail}`)]),
    );
  });

  test('not vacuous: some starts have no walk (count 0), and count(*) differs from count(z)', () => {
    const chain = 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:P)-[:E]->(z:Q)';
    const byNode = (ret: string) =>
      [...query(g, `${chain} RETURN a.n AS n, ${ret} AS c`)] as { n: number; c: number }[];
    const walks = byNode('count(z)');
    const rows = byNode('count(*)');

    expect(walks.some((r) => r.c === 0)).toBe(true);
    expect(walks.some((r) => r.c > 1)).toBe(true);
    expect(bag(walks)).not.toEqual(bag(rows));
  });

  test('the route: taken for the plain shape; declined for one hop, a WHERE, DISTINCT, another aggregate', () => {
    expect(
      routes('MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(z) RETURN a.k AS k, count(z) AS c')
        .chainStartGroupedFold,
    ).not.toBeNull();

    for (const text of [
      'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(z) RETURN a.k AS k, count(z) AS c',
      'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(z) WHERE z.n > 3 RETURN a.k AS k, count(z) AS c',
      'MATCH (a:P) WHERE a.n > 3 OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(z) RETURN a.k AS k, count(z) AS c',
      'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(z) RETURN a.k AS k, count(DISTINCT z) AS c',
      // (`sum(z.n)` left this list at item 3269: the same slot now takes it through `detectOptionalStartGroupedFold`.)
      'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b)-[:E]->(z) RETURN z.k AS k, count(z) AS c',
      'MATCH (a:P) OPTIONAL MATCH (a:Q)-[:E]->(b)-[:E]->(z) RETURN a.k AS k, count(z) AS c',
    ]) {
      expect(`${text} ${routes(text).chainStartGroupedFold === null}`).toBe(`${text} true`);
    }
  });
});
