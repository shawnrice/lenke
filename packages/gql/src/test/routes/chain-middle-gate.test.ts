import { describe, expect, test } from 'bun:test';

/**
 * Item 2999: a far-keyed grouped chain fold with a `WHERE` on MIDDLE nodes, each conjunct gating its own level of the
 * walk. Compared as a MULTISET (group order is unspecified). ORACLE: one more conjunct reading a middle node AND the
 * far node — vacuous under nulls (`b.n IS NULL OR b.n IS NOT NULL` is TRUE whatever `z` is) — which the split refuses.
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

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { k: i % 4 };

    if (i % 11 !== 4) {
      properties.n = i % 9 === 2 ? null : (i * 7) % 13;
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

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a far-keyed grouped fold with middle-node gates (item 2999)', () => {
  const g = build();
  const cases: [string, string, string][] = [
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'b.k = 1', 'b'],
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'b.n > 3', 'b'],
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'b.n > 3 AND a.k <> 2', 'b'],
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'b.n IS NULL AND z.k > 0', 'b'],
    ['MATCH (a:Q)-[:E]->(b)<-[:E]-(c:P)-[:E]->(z)', 'b.k = 2 AND c.n < 8', 'c'],
    ['MATCH (a)-[:F]->(b)-[:E]->(c:Q)-[:E]->(z:P)', 'c.k <> 0 AND b.n >= 2', 'b'],
  ];
  // Grouped (item 2999) and UNGROUPED (item 3000) far folds share the middle-node gates.
  const rets = [
    'z.k AS g, count(*) AS c',
    'z.k AS g, sum(z.n) AS s, max(z.n) AS m',
    'sum(z.n) AS s',
    'max(z.n) AS m',
    'count(DISTINCT z) AS d',
    'avg(z.k) AS v',
    // Item 3001: START-keyed, through the reversed chain's far-keyed fold.
    'a.k AS g, count(*) AS c',
    'a.k AS g, max(a.n) AS m, sum(a.n) AS s',
    'count(*) AS c, a AS g',
  ];

  for (const [chain, where, mid] of cases) {
    for (const ret of rets) {
      const text = `${chain} WHERE ${where} RETURN ${ret}`;

      test(text, () => {
        const oracle = `${chain} WHERE ${where} AND (${mid}.n IS NULL OR ${mid}.n IS NOT NULL OR z.n IS NULL) RETURN ${ret}`;

        expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
      });
    }
  }

  // Item 3001 with NO WHERE: a start key over start values, through the reversed chain (the start-keyed fold's own
  // scope excludes it).
  test('a start key over start values, no WHERE', () => {
    for (const ret of ['a.k AS g, sum(a.n) AS s', 'a.k AS g, max(a.n) AS m, count(*) AS c']) {
      const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:Q)-[:E]->(z:P)';

      expect(bag([...query(g, `${chain} RETURN ${ret}`)])).toEqual(
        bag([
          ...query(
            g,
            `${chain} WHERE (b.n IS NULL OR b.n IS NOT NULL OR z.n IS NULL) RETURN ${ret}`,
          ),
        ]),
      );
    }
  });

  test('not vacuous: the middle gate changes the groups', () => {
    const run = (where: string) =>
      bag([
        ...query(g, `MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)${where} RETURN z.k AS g, count(*) AS c`),
      ]);

    expect(run(' WHERE b.k = 1')).not.toEqual(run(''));
  });

  test('the route: a middle conjunct takes the grouped fold; a cross-node one does not', () => {
    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';

    expect(
      routes(`${chain} WHERE b.k = 1 RETURN z.k AS g, count(*) AS c`).chainGroupedFoldLevels,
    ).not.toBeNull();
    expect(
      routes(`${chain} WHERE b.k = z.k RETURN z.k AS g, count(*) AS c`).chainGroupedFoldLevels,
    ).toBeNull();
  });
});
