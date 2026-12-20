import { describe, expect, test } from 'bun:test';

/**
 * Item 3433: item 3026's `count(DISTINCT [e1, …])` -> `WITH DISTINCT … RETURN count(*)` keeps a bare VARIABLE's own
 * name (`WITH DISTINCT a, c`, as the hand spelling writes it), so the list spelling reaches the same pair rung; a
 * repeated variable or any other expression keeps the synthetic alias. Each case is compared with the hand spelling
 * (same answer, same rung slots).
 */
import { Graph } from '@lenke/core';

import { compileLinear, normalizeDistinctListCount } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { n: i, k: i % 4 },
    });
  }

  let e = 0;

  for (let i = 0; i < 30; i += 1) {
    for (const to of [(i * 3 + 1) % 30, (i * 7 + 2) % 30, (i * 3 + 1) % 30]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();
const partOf = (text: string) => {
  const [part] = (parse(text) as never as { parts: readonly { clauses: readonly never[] }[] })
    .parts;

  return part;
};
const slots = (text: string): string[] =>
  Object.entries(compileLinear(partOf(text) as never) as unknown as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
const withAliases = (text: string): string[] => {
  const out = normalizeDistinctListCount(partOf(text).clauses) as never as readonly {
    kind: string;
    projection?: { items: readonly { alias?: string }[] };
  }[];

  return out.find((c) => c.kind === 'with')?.projection?.items.map((i) => i.alias ?? '') ?? [];
};

const PAIRS: [string, string][] = [
  [
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(DISTINCT [a, c]) AS n',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WITH DISTINCT a, c RETURN count(*) AS n',
  ],
  [
    'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT [a, b]) AS n',
    'MATCH (a:Q)-[:E]->(b) WITH DISTINCT a, b RETURN count(*) AS n',
  ],
];

describe('count(DISTINCT [vars]) keeps the variables names (item 3433)', () => {
  for (const [list, hand] of PAIRS) {
    test(list, () => {
      expect(query(g, list)).toEqual(query(g, hand));
      expect(slots(list)).toEqual(slots(hand));
    });
  }

  test('names: bare variables keep theirs; a repeat or an expression keeps the synthetic alias', () => {
    expect(withAliases('MATCH (a)-[:E]->(c) RETURN count(DISTINCT [a, c]) AS n')).toEqual([
      'a',
      'c',
    ]);
    expect(withAliases('MATCH (a)-[:E]->(c) RETURN count(DISTINCT [a, a]) AS n')).toEqual([
      '\u0000dk0',
      '\u0000dk1',
    ]);
    expect(withAliases('MATCH (a)-[:E]->(c) RETURN count(DISTINCT [a, c.k]) AS n')).toEqual([
      'a',
      '\u0000dk1',
    ]);
  });

  test('a repeated variable and a mixed list still answer as the general path does', () => {
    for (const [list, oracle] of [
      [
        'MATCH (a:Q)-[:E]->(c) RETURN count(DISTINCT [a, a]) AS n',
        'MATCH (a:Q)-[:E]->(c) RETURN count(DISTINCT a) AS n',
      ],
      [
        'MATCH (a:Q)-[:E]->(c) RETURN count(DISTINCT [a, c.k]) AS n',
        'MATCH (a:Q)-[:E]->(c) WITH DISTINCT a, c.k AS ck RETURN count(*) AS n',
      ],
    ]) {
      expect(query(g, list)).toEqual(query(g, oracle));
    }
  });
});
