import { describe, expect, test } from 'bun:test';

/**
 * Item 3650: a one-hop `count(*)` whose WHERE is an ARITHMETIC cross compare (`abs(b.n - a.n) < 1000`, `a.n + 5 > b.n`,
 * …) runs over CSR number columns (`detectHopCompareCount`'s arithmetic arm), placed AHEAD of the per-pair rung that
 * starved it. ORACLE: `WITH a, b, abs(1) AS one WHERE … RETURN count(*)`, the general filter. Each query runs THREE times
 * (the CSR's second-ask policy declines the first). The route is pinned by the detector's `arithOnly` entry.
 */
import { Graph } from '@lenke/core';

import { detectHopCompareCount } from '../../executor/match/hop-compare-count.js';
import { compileClause, type compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const arithRoute = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;

  return detectHopCompareCount(clauses, clauses.map(compileClause), true);
};

const build = (withString: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = { k: i % 3 };

    if (i % 9 === 4) {
      properties.n = null;
    } else if (i % 11 !== 6) {
      properties.n = withString && i === 13 ? 'x' : ((i * 37) % 50) - 20 + (i % 4) * 0.25;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let e = 0; e < 160; e += 1) {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${e % 40}`)!,
      to: g.getVertexById(`v${e % 13 === 0 ? e % 40 : (e * 7 + 3) % 40}`)!,
      labels: [e % 5 === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

const WHERES = [
  'abs(b.n - a.n) < 10',
  'a.n + 5 > b.n',
  '-a.n <= b.n * 2',
  'abs(a.n) - 3 >= abs(b.n)',
  '2 * b.n - a.n < 7.5',
  'b.n < a.n - 1',
];
const HEADS = ['MATCH (a:Q)-[:E]->(b)', 'MATCH (a)-[:E]->(b)', 'MATCH (a:P)<-[:F]-(b)'];

describe('an arithmetic cross compare under count(*) (item 3650)', () => {
  const g = build(false);

  for (const head of HEADS) {
    for (const where of WHERES) {
      const text = `${head} WHERE ${where} RETURN count(*) AS c`;

      test(text, () => {
        expect(arithRoute(text)).not.toBeNull();

        const want = query(
          g,
          `${head} WITH a, b, abs(1) AS one WHERE ${where} RETURN count(*) AS c`,
        );

        for (let rep = 0; rep < 3; rep += 1) {
          expect(query(g, text)).toEqual(want);
        }
      });
    }
  }

  test('a parameter on a side, and a one-end gate beside the compare', () => {
    for (const [text, oracle, params] of [
      [
        'MATCH (a:Q)-[:E]->(b) WHERE abs(b.n - a.n) < $c RETURN count(*) AS c',
        'MATCH (a:Q)-[:E]->(b) WITH a, b, abs(1) AS one WHERE abs(b.n - a.n) < $c RETURN count(*) AS c',
        { c: 12 },
      ],
      [
        'MATCH (a:Q)-[:E]->(b) WHERE a.k = 1 AND abs(b.n - a.n) < 10 RETURN count(*) AS c',
        'MATCH (a:Q)-[:E]->(b) WITH a, b, abs(1) AS one WHERE a.k = 1 AND abs(b.n - a.n) < 10 RETURN count(*) AS c',
        {},
      ],
    ] as const) {
      const want = query(g, oracle, params);

      for (let rep = 0; rep < 3; rep += 1) {
        expect(query(g, text, params)).toEqual(want);
      }
    }
  });

  test('a string value: the columns decline and the general path answers (here, raises) alike', () => {
    const h = build(true);
    const outcome = (q: string): string => {
      try {
        return JSON.stringify(query(h, q));
      } catch (error) {
        return `raised: ${(error as Error).message}`;
      }
    };
    const text = 'MATCH (a)-[:E]->(b) WHERE abs(b.n - a.n) < 10 RETURN count(*) AS c';
    const want = outcome(
      'MATCH (a)-[:E]->(b) WITH a, b, abs(1) AS one WHERE abs(b.n - a.n) < 10 RETURN count(*) AS c',
    );

    for (let rep = 0; rep < 3; rep += 1) {
      expect(outcome(text)).toBe(want);
    }
  });

  test('not vacuous: the compare keeps some edges and drops others', () => {
    const all = query(g, 'MATCH (a)-[:E]->(b) RETURN count(*) AS c')[0].c as number;
    const kept = query(g, 'MATCH (a)-[:E]->(b) WHERE abs(b.n - a.n) < 10 RETURN count(*) AS c')[0]
      .c as number;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(all);
  });

  test('declines: = and <> (a NaN equality question), a non-arithmetic function, two keys on one end', () => {
    for (const where of [
      'abs(b.n - a.n) = 3',
      'a.n + 1 <> b.n',
      'sqrt(b.n) < a.n',
      'a.n + a.k < b.n',
    ]) {
      expect(arithRoute(`MATCH (a)-[:E]->(b) WHERE ${where} RETURN count(*) AS c`)).toBeNull();
    }
  });
});
