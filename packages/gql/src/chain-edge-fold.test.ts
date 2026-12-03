import { describe, expect, test } from 'bun:test';

/**
 * Item 2973: a chain whose RELATIONSHIP variables are read — edge filters in the `WHERE`, `count(*)` or one aggregate
 * over the LAST relationship — from forward walk counts.
 *
 * ORACLE: the same query with a vacuous conjunct over a NODE variable, which the rung refuses (each conjunct must
 * read one relationship variable), so the general path answers.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from './executor/rewrites.js';
import { query } from './index.js';
import { parse } from './parser.js';

type Linear = Parameters<typeof compileLinear>[0];

/** The compiled route slots for a query — the repo's own detector-test helper (`chain-level-detectors.test.ts`). */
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
      // Integer weights, a stored null, some absent.
      properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : (e % 6) - 1 },
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 3 + 1) % 20, ['E']);
    edge(i, (i * 7 + 2) % 20, i % 2 === 0 ? ['E'] : ['F']);
  }

  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  // An edge carrying BOTH types: a `[:E]` segment must see it once.
  edge(10, 11, ['E', 'F']);

  return g;
};

const ORACLE_NODE = '(b.n IS NULL OR b.n IS NOT NULL)';

describe('edge-variable chains from walk counts (item 2973)', () => {
  const g = build();
  const cases: [string, string, string][] = [
    ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', '', 'sum(r.w) AS x'],
    ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', '', 'avg(r.w) AS x'],
    ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', '', 'min(r.w) AS x'],
    ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', '', 'max(r.w) AS x'],
    ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', '', 'count(r.w) AS x'],
    ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', '', 'sum(DISTINCT r.w) AS x'],
    ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', '', 'count(DISTINCT r.w) AS x'],
    ['MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P)', 'r1.w > 2 AND r2.w > 2', 'count(*) AS x'],
    ['MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P)', 'r1.w > 1', 'sum(r2.w) AS x'],
    ['MATCH (a:P)-[r1:E]->(b:P)-[r2:F]->(z:P)', 'r1.w IS NOT NULL', 'count(*) AS x'],
    ['MATCH (a:P)<-[r1:E]-(b:P)-[r2:E]->(z:P)', 'r2.w < 3', 'max(r2.w) AS x'],
    ['MATCH (a:Q)-[:E]->(b:P)-[r:E]->(z:P)', '', 'sum(r.w) AS x'],
    ['MATCH (a:P)-[:E]->(b:Q)-[r:E]->(z:P)', '', 'count(*) AS x'],
    // A labelled MIDDLE and FAR node under an aggregate: `count(*)` alone is answered by `countShortcut` first.
    ['MATCH (a:P)-[:E]->(b:Q)-[r:E]->(z:P)', '', 'sum(r.w) AS x'],
    ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:Q)', '', 'sum(r.w) AS x'],
    [
      'MATCH (a:P)-[r1:E]->(b:P)-[:E]->(c:P)-[r3:E]->(z:P)',
      'r1.w <> 0 AND r3.w > 0',
      'sum(r3.w) AS x',
    ],
  ];

  for (const [pattern, where, ret] of cases) {
    test(`${pattern}${where === '' ? '' : ` WHERE ${where}`} RETURN ${ret}`, () => {
      const text = `${pattern}${where === '' ? '' : ` WHERE ${where}`} RETURN ${ret}`;
      const oracle = `${pattern} WHERE ${where === '' ? '' : `${where} AND `}${ORACLE_NODE} RETURN ${ret}`;

      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }

  test('not vacuous: the filters change the count, and the weights are not all equal', () => {
    const p = 'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P)';
    const [filtered] = [...query(g, `${p} WHERE r1.w > 2 RETURN count(*) AS c`)] as { c: number }[];
    const [all] = [...query(g, `${p} RETURN count(*) AS c`)] as { c: number }[];

    expect(filtered.c).toBeGreaterThan(0);
    expect(filtered.c).toBeLessThan(all.c);
  });

  test('the route: a two-hop sum(r.w) takes the chainFoldLevels slot', () => {
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) RETURN sum(r.w) AS x').chainFoldLevels,
    ).not.toBeNull();
  });

  test('declines: one segment, a repeated variable, a cross-edge conjunct, an aggregate over an earlier edge', () => {
    for (const [i, text] of [
      'MATCH (a:P)-[r:E]->(z:P) RETURN sum(r.w) AS x',
      'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(a) RETURN count(*) AS x',
      'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P) WHERE r1.w > r2.w RETURN count(*) AS x',
      'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P) RETURN sum(r1.w) AS x',
      'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P) RETURN z.n AS k, sum(r2.w) AS x',
    ].entries()) {
      expect(`${i} ${routes(text).chainFoldLevels === null}`).toBe(`${i} true`);
    }
  });
});

describe('edge-variable chains GROUPED by a far-node key (item 2976)', () => {
  const g = build();
  const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();
  const patterns: [string, string][] = [
    ['MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)', 'r'],
    ['MATCH (a:P)-[r1:E]->(b:P)-[r:E]->(z:Q)', 'r'],
    ['MATCH (a:Q)<-[:E]-(b:P)-[r:F]->(z)', 'r'],
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)<-[r:E]-(z:P)', 'r'],
  ];
  const wheres = ['', 'r.w > 0', 'r1.w IS NOT NULL AND r.w <> 2'];
  const rets = [
    'z.n % 4 AS g, count(*) AS c',
    'z.n % 4 AS g, sum(r.w) AS s',
    'z.n AS g, avg(r.w) AS m, count(r.w) AS c',
    'z.n % 3 AS g, min(r.w) AS lo, max(r.w) AS hi',
    'z.n % 2 AS g, count(DISTINCT r.w) AS d, sum(DISTINCT r.w) AS sd',
    'z.n % 5 = 0 AS g, count(*) AS c, sum(r.w) AS s',
  ];

  for (const [pattern] of patterns) {
    for (const where of wheres) {
      if (where.includes('r1') && !pattern.includes('r1')) {
        continue;
      }

      for (const ret of rets) {
        const text = `${pattern}${where === '' ? '' : ` WHERE ${where}`} RETURN ${ret}`;

        test(text, () => {
          const oracle = `${pattern} WHERE ${where === '' ? '' : `${where} AND `}${ORACLE_NODE} RETURN ${ret}`;

          expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
        });
      }
    }
  }

  test('ordered and paged: the sort wrapper over the grouped rung', () => {
    const tail = 'RETURN z.n AS g, sum(r.w) AS s ORDER BY s DESC, g LIMIT 4';
    const pattern = 'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P)';

    expect([...query(g, `${pattern} ${tail}`)]).toEqual([
      ...query(g, `${pattern} WHERE ${ORACLE_NODE} ${tail}`),
    ]);
  });

  test('not vacuous: more than one group, and the sums differ between groups', () => {
    const rows = [
      ...query(g, 'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) RETURN z.n % 4 AS g, sum(r.w) AS s'),
    ] as { s: number }[];

    expect(rows.length).toBeGreaterThan(2);
    expect(new Set(rows.map((r) => r.s)).size).toBeGreaterThan(1);
  });

  test('the route: the grouped sum takes chainGroupedFoldLevels; a key reading the edge declines', () => {
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) RETURN z.n AS g, sum(r.w) AS s')
        .chainGroupedFoldLevels,
    ).not.toBeNull();

    for (const text of [
      'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) RETURN r.w AS g, count(*) AS c',
      // (A START key with `count(*)` is item 2981's, in the same slot: see its describe below.)
      'MATCH (a:P)-[:E]->(b:P)-[r:E]->(z:P) RETURN a.n AS g, max(r.w) AS m',
      'MATCH (a:P)-[r1:E]->(b:P)-[r:E]->(z:P) RETURN z.n AS g, sum(r1.w) AS s',
    ]) {
      expect(`${text} ${routes(text).chainGroupedFoldLevels === null}`).toBe(`${text} true`);
    }
  });
});

describe('edge-variable chains GROUPED by a START key, count(*) (item 2981)', () => {
  const g = build();
  const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();
  const patterns = [
    'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P)',
    'MATCH (a:Q)-[r1:E]->(b)-[r2:F]->(z:Q)',
    'MATCH (a)<-[r1:E]-(b:P)-[r2:E]->(z)',
    'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(c:Q)<-[r3:E]-(z:P)',
  ];
  const wheres = ['', 'r1.w > 0', 'r2.w <> 2', 'r1.w IS NOT NULL AND r2.w < 3'];
  const rets = ['a.n % 4 AS g, count(*) AS c', 'count(*) AS c, a AS g', 'a.n AS g, count(*) AS c'];

  for (const pattern of patterns) {
    for (const where of wheres) {
      for (const ret of rets) {
        const text = `${pattern}${where === '' ? '' : ` WHERE ${where}`} RETURN ${ret}`;

        test(text, () => {
          const oracle = `${pattern} WHERE ${where === '' ? '' : `${where} AND `}${ORACLE_NODE} RETURN ${ret}`;

          expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
        });
      }
    }
  }

  test('not vacuous: the filter changes the groups, and several starts have more than one walk', () => {
    const run = (where: string) =>
      [
        ...query(
          g,
          `MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P) ${where} RETURN a.n AS g, count(*) AS c`,
        ),
      ] as { c: number }[];
    const all = run('');

    expect(bag(all)).not.toEqual(bag(run('WHERE r1.w > 0')));
    expect(all.filter((r) => r.c > 1).length).toBeGreaterThan(2);
  });

  test('the route: taken for a start key; a far key goes to the far fold, and sum declines', () => {
    expect(
      routes('MATCH (a:P)-[r1:E]->(b:P)-[:E]->(z:P) WHERE r1.w > 0 RETURN a.n AS g, count(*) AS c')
        .chainGroupedFoldLevels,
    ).not.toBeNull();
    expect(
      routes('MATCH (a:P)-[r1:E]->(b:P)-[r:E]->(z:P) RETURN a.n AS g, sum(r.w) AS s')
        .chainGroupedFoldLevels,
    ).toBeNull();
  });
});
