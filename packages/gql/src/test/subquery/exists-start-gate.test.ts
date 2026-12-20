import { describe, expect, test } from 'bun:test';

/**
 * Item 3445: item 3393's `EXISTS` chain count also reads the chain BACKWARD, so an `EXISTS` on the START of a hop chain
 * (`MATCH (b)-[:F]->(c) WHERE EXISTS { (:Q)-[:E]->(b) } RETURN count(*)`) is the far-gated count of the reversed chain.
 * ORACLE: the same `EXISTS` under `false OR …`, which no rung reads as a bare `EXISTS`. The fixture has a self-loop, a
 * parallel pair, an `E+F` edge and edgeless vertices.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { compileClause } from '../../executor/rewrites.js';
import { detectChainExistsFarCount } from '../../executor/subquery/chain-exists-far.js';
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
    edge(i, (i * 5 + 1) % (N - 4), i % 3 === 1 ? ['F'] : ['E']);
  }

  edge(3, 3, ['E']);
  edge(6, 9, ['F']);
  edge(6, 9, ['F']);
  edge(10, 11, ['E', 'F']);

  return g;
};

const g = build();
const one = (text: string): unknown => Object.values(query(g, text)[0])[0];
const oracleOf = (text: string): string =>
  text.replace('EXISTS {', '(false OR EXISTS {').replace(/\} (RETURN|AND)/, '}) $1');
const detect = (text: string) => {
  const [{ clauses }] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;

  return detectChainExistsFarCount(clauses, clauses.map(compileClause));
};

const CASES = [
  'MATCH (b)-[:F]->(c) WHERE EXISTS { (:Q)-[:E]->(b) } RETURN count(*) AS n',
  'MATCH (b:P)-[:E]->(c:Q) WHERE NOT EXISTS { (b)-[:F]->() } RETURN count(*) AS n',
  'MATCH (b)<-[:E]-(c) WHERE EXISTS { (b)-[:F]->(x {k: 1}) } RETURN count(*) AS n',
  'MATCH (b)-[:E]->(m)-[:F]->(c) WHERE EXISTS { (b)<-[:F]-(:Q) } RETURN count(*) AS n',
  'MATCH (b)-[:E]->(c) WHERE c.k = 2 AND EXISTS { (b)-[:F]->() } RETURN count(*) AS n',
  // Item 3447: two hops, a start NOT EXISTS beside a far conjunct (the pair-predicate rung took it before the reorder).
  'MATCH (b)-[:E]->(x)-[:E]->(c) WHERE NOT EXISTS { (b)-[:F]->() } AND c.k = 3 RETURN count(*) AS n',
];

describe('an EXISTS on the START of a hop chain, read backward (item 3445)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(detect(text)).not.toBeNull();

      const want = one(oracleOf(text));

      expect(want).toBeGreaterThan(0);
      expect(one(text)).toBe(want);
    });
  }

  test('declines an EXISTS on a middle node, and still answers as the general path', () => {
    const text = 'MATCH (a)-[:E]->(b)-[:E]->(c) WHERE EXISTS { (b)-[:F]->() } RETURN count(*) AS n';

    expect(detect(text)).toBeNull();
    expect(one(text)).toBe(one(oracleOf(text)));
  });
});
