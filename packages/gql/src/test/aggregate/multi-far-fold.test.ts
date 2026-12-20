import { describe, expect, test } from 'bun:test';

/**
 * Item 3012: several far-node aggregates in one RETURN, over one walk. ORACLE: ONE conjunct reading both ends,
 * vacuous under nulls, which the gate split refuses (item 3005's lesson), so the general path answers. Compared by
 * OUTCOME: a string `n` makes `sum` / `avg` RAISE on the general path, and the rung must hand that back, not answer.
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

const build = (withString: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { k: i % 4 };

    if (i % 11 !== 4) {
      properties.n = i % 9 === 2 ? null : (i * 7) % 13;
    }

    if (withString && i === 17) {
      properties.n = 'x';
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

const outcome = (g: Graph, text: string): unknown => {
  try {
    return [...query(g, text)];
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('several far-node aggregates in one RETURN (item 3012)', () => {
  const chains = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)<-[:E]-(b)-[:F]->(z)',
    'MATCH (a)-[:E]->(b)-[:E]->(c)-[:E]->(z:Q)',
    // Item 3438: ONE hop, directed and undirected (the fixture's self-loop v4 -> v4 counts once undirected).
    'MATCH (a:P)-[:E]->(z:P)',
    'MATCH (a:Q)-[:E]-(z)',
  ];
  const wheres = ['', 'WHERE z.k = 1', 'WHERE a <> z', 'WHERE a.k = 2 AND z.k <> 3'];
  const rets = [
    'min(z.n) AS lo, max(z.n) AS hi, avg(z.n) AS m',
    'count(z.n) AS c, sum(z.n) AS s',
    'sum(DISTINCT z.k) AS s, count(DISTINCT z.n) AS d, max(z.k * 2) AS x',
    'avg(z.n) AS m, min(z.k) AS lo',
    // Item 3449: `count(*)` beside far aggregates, as the walk count.
    'count(*) AS c, sum(z.n) AS s, max(z.k) AS x',
  ];

  for (const withString of [false, true]) {
    const g = build(withString);

    for (const chain of chains) {
      for (const where of wheres) {
        for (const ret of rets) {
          const text = `${chain} ${where} RETURN ${ret}`;

          test(`${withString ? '[string n] ' : ''}${text}`, () => {
            const glue = where === '' ? 'WHERE' : 'AND';
            const oracle = `${chain} ${where} ${glue} (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) RETURN ${ret}`;

            expect(outcome(g, text)).toEqual(outcome(g, oracle));
          });
        }
      }
    }
  }

  test('not vacuous: distinct values and a raise', () => {
    const [row] = outcome(
      build(false),
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN min(z.n) AS lo, max(z.n) AS hi, avg(z.n) AS m',
    ) as { lo: number; hi: number; m: number }[];

    expect(row.lo).toBeLessThan(row.hi);
    expect(
      String(
        outcome(
          build(true),
          'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN min(z.n) AS lo, sum(z.n) AS s',
        ),
      ),
    ).toStartWith('raised');
  });

  test('the route: multi-aggregates take chainFoldLevels (one hop too, item 3438); a non-far argument, a wrapper decline', () => {
    for (const text of [
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN min(z.n) AS lo, max(z.n) AS hi',
      'MATCH (a:P)-[:E]->(z:P) RETURN min(z.n) AS lo, max(z.n) AS hi',
      'MATCH (a:P)-[:E]-(z) RETURN min(z.n) AS lo, count(z.n) AS c',
      // Item 3449: `count(*)` is admitted beside them.
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN count(*) AS c, max(z.n) AS hi',
    ]) {
      expect(`${text} ${routes(text).chainFoldLevels !== null}`).toBe(`${text} true`);
    }

    for (const text of [
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN min(a.n) AS lo, max(z.n) AS hi',
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN min(z.n) + 1 AS lo, max(z.n) AS hi',
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN count(*) AS c, collect(z.n) AS xs',
    ]) {
      expect(`${text} ${routes(text).chainFoldLevels === null}`).toBe(`${text} true`);
    }
  });

  test('item 3438: an INDEXED gated one-hop start still answers as the general path (the slot declines to the seek)', () => {
    const g = build(false);

    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    const text =
      'MATCH (a:P {k: 2})-[:E]->(z) RETURN min(z.n) AS lo, max(z.n) AS hi, count(z.n) AS c';
    const oracle = text.replace(
      ' RETURN',
      ' WHERE (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) RETURN',
    );

    expect(outcome(g, text)).toEqual(outcome(g, oracle));
  });
});
