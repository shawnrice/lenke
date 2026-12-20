import { describe, expect, test } from 'bun:test';

/**
 * Item 3019: the start-keyed grouped fold (item 2928) at ONE hop, where both one-hop grouped rungs decline — an
 * aggregate over the OTHER end (`RETURN a.k, max(b.n)`). ORACLE: one always-true conjunct reading both ends, which
 * the fold's key / far gate split refuses. Compared by OUTCOME as a multiset (group order is unspecified); values are
 * integers, so sums are exact in any order.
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

const build = (stringN: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 34; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 6 !== 1) {
      properties.n = i % 9 === 2 ? null : (i * 5) % 11;
    }

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    if (stringN && i === 17) {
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

  // v30..v33 have no out-edges: their groups exist only where another start shares the key.
  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 34, ['E']);
    edge(i, (i * i + 5) % 34, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);

  return g;
};

const outcome = (g: Graph, text: string): string[] | string => {
  try {
    return [...query(g, text)]
      .map((r) =>
        JSON.stringify(r, (_k, v: unknown) =>
          typeof v === 'object' && v !== null && 'id' in v ? (v as { id: string }).id : v,
        ),
      )
      .toSorted();
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('the start-keyed grouped fold at one hop (item 3019)', () => {
  const hops = ['(a:P)-[:E]->(b:P)', '(a)-[:E]->(b:Q)', '(a:Q)<-[:E]-(b)', '(a)-[:F]->(b)'];
  const wheres = ['', 'WHERE a.n > 2', 'WHERE b.k = 1', 'WHERE a.k IS NOT NULL AND b.n < 8'];
  const rets = [
    'a.k AS g, max(b.n) AS x',
    'min(b.n) AS x, a.k AS g',
    'a.k AS g, sum(b.n) AS x',
    'a.n % 3 AS g, avg(b.n) AS x',
    'a AS g, count(b.n) AS x',
    'a.k AS g, count(DISTINCT b.k) AS x',
  ];

  for (const stringN of [false, true]) {
    const g = build(stringN);

    for (const hop of hops) {
      for (const where of wheres) {
        for (const ret of rets) {
          const text = `MATCH ${hop} ${where} RETURN ${ret}`;

          test(`${stringN ? '[string n] ' : ''}${text}`, () => {
            const glue = where === '' ? 'WHERE' : 'AND';
            const oracle = `MATCH ${hop} ${where} ${glue} (a.n IS NULL OR a.n IS NOT NULL OR b.n IS NULL) RETURN ${ret}`;

            expect(outcome(g, text)).toEqual(outcome(g, oracle));
          });
        }
      }
    }
  }

  test('ordered by the key column', () => {
    const g = build(false);
    const text = 'MATCH (a:P)-[:E]->(b:P) RETURN a.k AS g, max(b.n) AS x ORDER BY g';
    const run = (t: string) => JSON.stringify([...query(g, t)]);

    expect(run(text)).toBe(
      run(text.replace(' RETURN', ' WHERE a.n IS NULL OR a.n IS NOT NULL OR b.n IS NULL RETURN')),
    );
  });

  test('the route: one hop takes the fold only where both one-hop rungs decline', () => {
    const fold = (t: string) => routes(t).chainStartGroupedFold;

    expect(fold('MATCH (a:P)-[:E]->(b:P) RETURN a.k AS g, max(b.n) AS x')).not.toBeNull();
    // `count(*)` keyed on an end is `groupHopShortcut`'s and `groupedHopAggregate`'s: the fold stays out.
    expect(fold('MATCH (a:P)-[:E]->(b:P) RETURN a.k AS g, count(*) AS x')).toBeNull();
    // A SORTED count: `groupedHopAggregate` declines ORDER BY but `groupHopShortcut` takes it, so the gate must read
    // BOTH rungs (checking `groupedHopAggregate` alone survived as a mutant until this row).
    expect(
      fold('MATCH (a:P)-[:E]->(b:P) RETURN a.k AS g, count(b) AS x ORDER BY x DESC LIMIT 3'),
    ).toBeNull();
  });
});
