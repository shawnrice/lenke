import { describe, expect, test } from 'bun:test';

/**
 * Item 2982: `MATCH <chain> WITH DISTINCT <start>, <far> RETURN count(*)` — distinct (start, far) pairs joined by a
 * walk, from a per-start deduped frontier. Each shape must equal the general path, reached by a vacuous `WHERE` the
 * rung refuses (it admits no `WHERE`).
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
      properties: {},
    });
  };

  // Uneven (i*i+5 is not a permutation), with walks that reach one far vertex MORE THAN ONCE — the case DISTINCT
  // exists for — plus a self-loop, a parallel pair, a two-type edge, and edgeless v30..v33.
  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 30, ['E']);
    edge(i, (i * i + 5) % 30, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 11, ['E', 'F']);

  return g;
};

const VACUOUS = '(a.n IS NULL OR z.n IS NOT NULL OR a.n = z.n)';

describe('distinct (start, far) pairs of a chain (item 2982)', () => {
  const g = build();
  const chains = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(z:Q)',
    'MATCH (a)<-[:E]-(b:P)-[:F]->(z)',
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)<-[:E]-(z:P)',
    'MATCH (a)-[:E|F]->(b)-[:E]->(z)',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c)-[:E]->(d)-[:E]->(z:Q)',
    // Item 3434: ONE hop (the parallel pair v6->v9 is a pair DISTINCT must fold).
    'MATCH (a:P)-[:E]->(z)',
    'MATCH (a)<-[:E]-(z:Q)',
    'MATCH (a)-[:E|F]->(z)',
  ];

  for (const chain of chains) {
    for (const pair of ['a, z', 'z, a']) {
      const tail = `WITH DISTINCT ${pair} RETURN count(*) AS c`;
      const text = `${chain} ${tail}`;

      test(text, () => {
        expect([...query(g, text)]).toEqual([...query(g, `${chain} WHERE ${VACUOUS} ${tail}`)]);
      });
    }
  }

  test('not vacuous: distinct pairs are fewer than walks, and more than the starts', () => {
    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';
    const one = (text: string) => ([...query(g, text)][0] as { c: number }).c;
    const pairs = one(`${chain} WITH DISTINCT a, z RETURN count(*) AS c`);

    expect(pairs).toBeLessThan(one(`${chain} RETURN count(*) AS c`));
    expect(pairs).toBeGreaterThan(one(`${chain} WITH DISTINCT a RETURN count(*) AS c`));

    // Item 3434: one hop, where only a parallel edge can make a pair repeat.
    const hop = 'MATCH (a:P)-[:E]->(z)';

    expect(one(`${hop} WITH DISTINCT a, z RETURN count(*) AS c`)).toBe(
      one(`${hop} RETURN count(*) AS c`) - 1,
    );
  });

  test('the route: taken for the plain pair; declined otherwise', () => {
    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';

    expect(
      routes(`${chain} WITH DISTINCT a, z RETURN count(*) AS c`).chainStartGroupedFold,
    ).not.toBeNull();
    // Item 3434: one hop is taken too.
    expect(
      routes('MATCH (a:P)-[:E]->(z) WITH DISTINCT a, z RETURN count(*) AS c').chainStartGroupedFold,
    ).not.toBeNull();

    for (const tail of [
      'WITH DISTINCT a, b RETURN count(*) AS c',
      // (`WITH DISTINCT a AS x, z` — aliased — is item 3003's: distinct VALUE pairs, `distinct-key-pair-count.test.ts`.)
      'WITH a, z RETURN count(*) AS c',
      'WITH DISTINCT a, z WHERE a <> z RETURN count(*) AS c',
      'WITH DISTINCT a, z RETURN count(z) AS c, abs(1) AS one',
      'WITH DISTINCT a, z, b RETURN count(*) AS c',
    ]) {
      const text = `${chain} ${tail}`;

      expect(`${tail} ${routes(text).chainStartGroupedFold === null}`).toBe(`${tail} true`);
    }
  });
});
