import { describe, expect, test } from 'bun:test';

/**
 * Item 3444: an `EXISTS` pattern that ENDS on the outer variable (`(:Q)-[:E]->(b)`) is read reversed from it
 * (`(b)<-[:E]-(:Q)`), so the `EXISTS` chain rungs take it. ORACLE: the same `EXISTS` under `false OR …`, which no rung
 * reads as a bare `EXISTS`, so the general path evaluates the subquery per row. Each case also pins that the
 * end-oriented and start-oriented spellings agree. The fixture has a self-loop, a parallel pair, an `E+F` edge and
 * edgeless vertices.
 */
import { Graph } from '@lenke/core';

import { existsChainOf } from '../../executor/subquery/exists-chain-count.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();
  const N = 30;

  for (let i = 0; i < N; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4 },
    });
  }

  let e = 0;
  const edge = (a: number, b: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < N - 4; i += 1) {
    edge(i, (i * 7 + 3) % (N - 4), ['E']);
    edge(i, (i * i + 5) % (N - 4), i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(3, 3, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 11, ['E', 'F']);

  return g;
};

const g = build();
const one = (text: string): unknown => Object.values(query(g, text)[0])[0];
const oracleOf = (text: string): string =>
  text.replace('EXISTS {', '(false OR EXISTS {').replace('} RETURN', '}) RETURN');

/** [end-oriented text, its start-oriented twin] */
const CASES: [string, string][] = [
  [
    'MATCH (b) WHERE EXISTS { (:Q)-[:E]->(b) } RETURN count(*) AS c',
    'MATCH (b) WHERE EXISTS { (b)<-[:E]-(:Q) } RETURN count(*) AS c',
  ],
  [
    'MATCH (b:P) WHERE NOT EXISTS { (:Q)-[:E]->(b) } RETURN count(*) AS c',
    'MATCH (b:P) WHERE NOT EXISTS { (b)<-[:E]-(:Q) } RETURN count(*) AS c',
  ],
  [
    'MATCH (b) WHERE EXISTS { (x {k: 1})<-[:F]-(b) } RETURN count(*) AS c',
    'MATCH (b) WHERE EXISTS { (b)-[:F]->(x {k: 1}) } RETURN count(*) AS c',
  ],
  [
    'MATCH (b:Q) WHERE NOT EXISTS { (:Q)-[:E]->()-[:E]->(b) } RETURN count(*) AS c',
    'MATCH (b:Q) WHERE NOT EXISTS { (b)<-[:E]-()<-[:E]-(:Q) } RETURN count(*) AS c',
  ],
  [
    'MATCH (b) WHERE EXISTS { (x)-[:E]->(b) WHERE x.k = 2 } RETURN count(*) AS c',
    'MATCH (b) WHERE EXISTS { (b)<-[:E]-(x) WHERE x.k = 2 } RETURN count(*) AS c',
  ],
];

describe('an EXISTS pattern ending on the outer variable, read reversed (item 3444)', () => {
  for (const [ended, started] of CASES) {
    test(ended, () => {
      const want = one(oracleOf(ended));

      expect(want).toBeGreaterThan(0);
      expect(one(ended)).toBe(want);
      expect(one(started)).toBe(want);
    });
  }

  test('the route: the chain reader takes the end-oriented patterns, not a quantified one', () => {
    const read = (text: string): boolean => {
      const [{ clauses }] = (
        parse(text) as never as { parts: readonly { clauses: readonly { where?: never }[] }[] }
      ).parts;

      return existsChainOf(clauses[0].where, 'b') !== undefined;
    };

    for (const [ended] of CASES) {
      expect(`${ended} ${read(ended)}`).toBe(`${ended} true`);
    }

    expect(read('MATCH (b) WHERE EXISTS { (:Q)-[:E]->{2}(b) } RETURN count(*) AS c')).toBe(false);
  });

  test('a quantified pattern is not reversed, and still answers as the general path', () => {
    const text = 'MATCH (b) WHERE EXISTS { (:Q)-[:E]->{1,2}(b) } RETURN count(*) AS c';

    expect(one(text)).toBe(one(oracleOf(text)));
  });
});
