import { describe, expect, test } from 'bun:test';

/**
 * Item 2978: `detectGroupedHopCount` keyed by an END ITSELF (`RETURN a, count(*)`), not only a property of one. Each
 * shape must equal the general path as a MULTISET, reached by a vacuous conjunct over BOTH ends, which the rung
 * refuses (its `WHERE` may read the keyed end only). Not in order: group order is unspecified (2026-11-22), and under
 * a far label the general path drives from the far label's bucket, so its group order differs from this rung's for a
 * `a.n` key too, which predates this item.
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

  // Uneven degrees: i*i+5 is not a permutation of 30, so in-degrees spread and some vertices have none.
  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 30, ['E']);
    edge(i, (i * i + 5) % 30, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  // An edge carrying BOTH types: `[:E|F]` must see it once.
  edge(10, 11, ['E', 'F']);

  return g;
};

const VACUOUS = '(a.n IS NULL OR z.n IS NOT NULL OR a.n = z.n)';
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a grouped hop count keyed by a node itself (item 2978)', () => {
  const g = build();
  const cases: [string, string][] = [
    ['MATCH (a:P)<-[:E]-(z:P)', 'RETURN a, count(z) AS d'],
    ['MATCH (a:P)<-[:E]-(z:P)', 'RETURN a, count(*) AS d'],
    ['MATCH (a:P)-[:E]->(z:P)', 'RETURN a, count(*) AS d'],
    ['MATCH (a:P)-[:E]->(z:P)', 'RETURN z, count(*) AS d'],
    ['MATCH (a:P)-[:E]->(z:Q)', 'RETURN a, count(*) AS d'],
    ['MATCH (a:Q)-[:E|F]->(z)', 'RETURN a, count(*) AS d'],
    ['MATCH (a:P)<-[:E|F]-(z:P)', 'RETURN z, count(*) AS d'],
    ['MATCH (a:P)-[:F]->(z:P)', 'RETURN count(*) AS d, a'],
    ['MATCH (a:P)-[:E]->(z:P)', 'RETURN a, count(*) AS d ORDER BY d DESC LIMIT 4'],
    ['MATCH (a:P)-[:E]->(z:P)', 'LET x = a RETURN x, count(*) AS d GROUP BY x'],
    // A key naming NEITHER end (the relationship variable) is refused upstream by `relVarInert`; these pin that the
    // answer stays right either way.
    ['MATCH (a:P)-[r:E]->(z:P)', 'RETURN r, count(*) AS d'],
    ['MATCH (a:P)<-[r:E|F]-(z:P)', 'RETURN r, count(*) AS d'],
  ];

  for (const [m, ret] of cases) {
    const text = `${m} ${ret}`;

    test(text, () => {
      expect(bag([...query(g, text)])).toEqual(bag([...query(g, `${m} WHERE ${VACUOUS} ${ret}`)]));
    });
  }

  test('a WHERE on the keyed end rides with it', () => {
    for (const [m, where, ret] of [
      ['MATCH (a:P)<-[:E]-(z:P)', 'a.n > 6', 'RETURN a, count(*) AS d'],
      ['MATCH (a:P)-[:E]->(z:P)', 'z.n % 2 = 0', 'RETURN z, count(*) AS d'],
    ]) {
      expect(bag([...query(g, `${m} WHERE ${where} ${ret}`)])).toEqual(
        bag([...query(g, `${m} WHERE ${where} AND ${VACUOUS} ${ret}`)]),
      );
    }
  });

  test('the in-degree histogram: the WITH prefix (item 2977) carries it', () => {
    const tail = 'WITH a, count(z) AS d RETURN d, count(*) AS c ORDER BY d';
    const rows = [...query(g, `MATCH (a:P)<-[:E]-(z:P) ${tail}`)];

    expect(rows.length).toBeGreaterThan(2);
    expect(rows).toEqual([...query(g, `MATCH (a:P)<-[:E]-(z:P) WHERE ${VACUOUS} ${tail}`)]);
  });

  test('the route: a node key takes groupHopShortcut; a key on neither end does not', () => {
    expect(
      routes('MATCH (a:P)<-[:E]-(z:P) RETURN a, count(*) AS d').groupHopShortcut,
    ).not.toBeNull();
    expect(
      routes('MATCH (a:P)<-[:E]-(z:P) MATCH (y:Q) RETURN y, count(*) AS d').groupHopShortcut,
    ).toBeNull();
  });
});
