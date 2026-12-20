import { describe, expect, test } from 'bun:test';

/**
 * Item 3017: `RETURN <far key>, count(DISTINCT b)` over two hops, one pass over the middles. ORACLE: one always-true
 * conjunct reading both ends — this rung admits no WHERE — compared by OUTCOME as a multiset (group order is
 * unspecified).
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

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 34; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    if (i === 13) {
      properties.k = '1';
    }

    // `R` carries no edges' starts on its own: a middle reached only from an `R` has no `Q` start.
    let labels = i % 7 === 1 ? ['R'] : ['P'];

    if (i % 3 === 0) {
      labels = ['P', 'Q'];
    }

    g.addVertex({ id: `v${i}`, labels, properties });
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

describe('distinct middle vertices per far-key group (item 3017)', () => {
  const g = build();
  const chains = [
    'MATCH (a:P)-[:E]->(b)-[:E]->(z)',
    'MATCH (a:Q)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a)<-[:E]-(b)-[:F]->(z)',
    'MATCH (a:R)-[:E]->(b)<-[:E]-(z:Q)',
    'MATCH (a)-[:F]->(b)-[:F]->(z)',
  ];
  const rets = [
    'z.k AS k, count(DISTINCT b) AS d',
    'count(DISTINCT b) AS d, z AS k',
    'z.n % 4 AS k, count(DISTINCT b) AS d',
  ];

  for (const chain of chains) {
    for (const ret of rets) {
      const text = `${chain} RETURN ${ret}`;

      test(text, () => {
        const oracle = `${chain} WHERE a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL RETURN ${ret}`;

        expect(outcome(g, text)).toEqual(outcome(g, oracle));
      });
    }
  }

  test('ordered and paged through the sort wrapper', () => {
    const text =
      'MATCH (a:P)-[:E]->(b)-[:E]->(z) RETURN z.n AS k, count(DISTINCT b) AS d ORDER BY d DESC, k LIMIT 6';
    const run = (t: string) => JSON.stringify([...query(g, t)]);

    expect(run(text)).toBe(
      run(text.replace(' RETURN', ' WHERE a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL RETURN')),
    );
  });

  test('not vacuous: distinct counts below walk counts somewhere', () => {
    const d = outcome(g, 'MATCH (a:P)-[:E]->(b)-[:E]->(z) RETURN z AS k, count(DISTINCT b) AS c');
    const w = outcome(g, 'MATCH (a:P)-[:E]->(b)-[:E]->(z) RETURN z AS k, count(*) AS c');

    expect(d).not.toEqual(w);
    expect((d as string[]).length).toBe((w as string[]).length);
  });

  test('the route: taken; a non-DISTINCT count, three hops, a key on b decline', () => {
    expect(
      routes('MATCH (a:P)-[:E]->(b)-[:E]->(z) RETURN z.k AS k, count(DISTINCT b) AS d')
        .chainGroupedFoldLevels,
    ).not.toBeNull();

    for (const text of [
      'MATCH (a:P)-[:E]->(b)-[:E]->(c)-[:E]->(z) RETURN z.k AS k, count(DISTINCT b) AS d',
      'MATCH (a:P)-[:E]->(b)-[:E]->(z) RETURN b.k AS k, count(DISTINCT b) AS d',
    ]) {
      expect(`${text} ${routes(text).chainGroupedFoldLevels === null}`).toBe(`${text} true`);
    }
  });
});
