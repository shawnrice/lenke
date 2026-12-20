import { describe, expect, test } from 'bun:test';

/**
 * Item 2983: a FAR-keyed group over START values (`RETURN z.k, min(a.n)`, `count(DISTINCT a)`) answered by the
 * start-keyed fold over the REVERSED chain. Each shape must equal the general path as a MULTISET (group order is
 * unspecified, 2026-11-22), reached by a vacuous conjunct over BOTH ends, which neither gate split admits.
 */
import { Graph } from '@lenke/core';

import { reversedChainMatch } from '../../executor/aggregate/chain-fold-levels.js';
import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const linearOf = (text: string): Linear => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 34; i += 1) {
    const properties: Record<string, unknown> = {};

    // `n`: integers, a stored null on some, absent on others; `k`: a repeated key with nulls.
    if (i % 11 !== 4) {
      properties.n = i % 9 === 2 ? null : (i * 5) % 17;
    }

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

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 11, ['E', 'F']);

  return g;
};

const VACUOUS = '(a.n IS NULL OR z.n IS NULL OR a.n <> z.n OR a.n = z.n)';
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a far-keyed group over start values, via the reversed chain (item 2983)', () => {
  const g = build();
  const chains = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)-[:E]->(b)-[:F]->(z)',
    'MATCH (a)<-[:E]-(b:P)-[:E]->(z:Q)',
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:Q)<-[:E]-(z:P)',
  ];
  const rets = [
    'z.k AS g, min(a.n) AS m',
    'z.k AS g, max(a.n) AS m, count(*) AS c',
    'z.n % 3 AS g, sum(a.n) AS s, avg(a.n) AS v',
    'z.k AS g, count(DISTINCT a) AS d',
    'count(DISTINCT a.k) AS d, z AS g',
    'z.k AS g, count(a.n) AS c',
  ];

  for (const chain of chains) {
    for (const ret of rets) {
      const text = `${chain} RETURN ${ret}`;

      test(text, () => {
        expect(bag([...query(g, text)])).toEqual(
          bag([...query(g, `${chain} WHERE ${VACUOUS} RETURN ${ret}`)]),
        );
      });
    }
  }

  test('a WHERE on one end rides with it', () => {
    for (const where of ['a.n > 4', 'z.k IS NOT NULL', 'a.n > 2 AND z.n < 12']) {
      const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';
      const ret = 'RETURN z.k AS g, min(a.n) AS m, count(DISTINCT a) AS d';

      expect(bag([...query(g, `${chain} WHERE ${where} ${ret}`)])).toEqual(
        bag([...query(g, `${chain} WHERE ${where} AND ${VACUOUS} ${ret}`)]),
      );
    }
  });

  test('ordered and paged', () => {
    const text =
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN z.n AS g, min(a.n) AS m ORDER BY m, g LIMIT 5';

    expect([...query(g, text)]).toEqual([
      ...query(g, text.replace(' RETURN', ` WHERE ${VACUOUS} RETURN`)),
    ]);
  });

  test('not vacuous: groups differ in their minima and distinct counts', () => {
    const rows = [
      ...query(
        g,
        'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN z.k AS g, min(a.n) AS m, count(DISTINCT a) AS d',
      ),
    ] as { m: number; d: number }[];

    expect(rows.length).toBeGreaterThan(2);
    expect(new Set(rows.map((r) => r.m)).size).toBeGreaterThan(1);
    expect(new Set(rows.map((r) => r.d)).size).toBeGreaterThan(1);
  });

  test('the reversal: directions flip, nodes reverse, plain hops only', () => {
    const [m] = linearOf('MATCH (a:P)-[:E]->(b:Q)<-[:F]-(z) RETURN count(*) AS c').clauses;
    const r = reversedChainMatch(m);

    expect(r?.kind === 'match' ? r.patterns[0] : null).toMatchObject({
      start: { variable: 'z' },
      segments: [
        { rel: { direction: 'out' }, node: { variable: 'b' } },
        { rel: { direction: 'in' }, node: { variable: 'a' } },
      ],
    });
    expect(
      reversedChainMatch(linearOf('MATCH (a)-[:E]->{1,2}(z) RETURN count(*) AS c').clauses[0]),
    ).toBeNull();
    expect(
      reversedChainMatch(linearOf('MATCH p = (a)-[:E]->(z) RETURN count(*) AS c').clauses[0]),
    ).toBeNull();
  });

  test('the route: chainStartGroupedFold takes the far-keyed start aggregate', () => {
    expect(
      compileLinear(linearOf('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN z.k AS g, min(a.n) AS m'))
        .chainStartGroupedFold,
    ).not.toBeNull();
  });
});
