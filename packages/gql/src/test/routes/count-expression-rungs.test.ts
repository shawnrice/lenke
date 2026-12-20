/**
 * Item 3238: a WRONG ANSWER. Four count rungs gated on `countedGroups` ("every aggregate is `count(*)`") and answered
 * the item with the COUNT itself, so an EXPRESSION over the count (`count(*) * 2`, `count(*) + 1`, `-count(*)`) came
 * back as the bare count: `MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(*) * 2` answered 27 where the generic path
 * answers 54. They now gate on `countsAreBare`. ORACLE: the same aggregate spelled as `sum(<c> + 0)`, which no count
 * rung claims. Each of the four rungs has a case, plus the bare `count(*)` they must still answer.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4, n: i },
    });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const H2 = 'MATCH (a:Q)-[:E]->(b)-[:E]->(c)';

const CASES: readonly [string, string, string][] = [
  ['chainStarCount', `${H2} RETURN count(*) * 2 AS d`, `${H2} RETURN sum(2 + 0) AS d`],
  ['chainStarCount (+1)', `${H2} RETURN count(*) + 1 AS d`, `${H2} RETURN sum(1 + 0) + 1 AS d`],
  ['chainStarCount (unary -)', `${H2} RETURN -count(*) AS d`, `${H2} RETURN -sum(1 + 0) AS d`],
  [
    'chainStarCount (endpoint <>)',
    `${H2} WHERE a <> c RETURN count(*) * 2 AS d`,
    `${H2} WHERE a <> c RETURN sum(2 + 0) AS d`,
  ],
  [
    'chain grouped count (far key)',
    `${H2} RETURN c.k AS k, count(*) * 2 AS d`,
    `${H2} RETURN c.k AS k, sum(2 + 0) AS d`,
  ],
  [
    'hop2 grouped count (middle key)',
    `${H2} RETURN b.k AS k, count(*) + 1 AS d`,
    `${H2} RETURN b.k AS k, sum(1 + 0) + 1 AS d`,
  ],
  [
    'chain grouped count, three hops',
    `${H2}-[:E]->(d) RETURN d.k AS k, count(*) * 2 AS x`,
    `${H2}-[:E]->(d) RETURN d.k AS k, sum(2 + 0) AS x`,
  ],
  [
    'hop compare count',
    'MATCH (a:P)-[:E]->(b) WHERE a.n < b.n RETURN count(*) * 2 AS d',
    'MATCH (a:P)-[:E]->(b) WHERE a.n < b.n RETURN sum(2 + 0) AS d',
  ],
  ['bare count still answered', `${H2} RETURN count(*) AS d`, `${H2} RETURN sum(1 + 0) AS d`],
  [
    'bare grouped count still answered',
    `${H2} RETURN c.k AS k, count(*) AS d`,
    `${H2} RETURN c.k AS k, sum(1 + 0) AS d`,
  ],
];

const sorted = (rows: unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();

describe('an expression over count(*) is not the bare count (item 3238)', () => {
  const g = build();

  for (const [name, text, oracle] of CASES) {
    test(name, () => {
      expect(sorted([...query(g, text)])).toEqual(sorted([...query(g, oracle)]));
    });
  }

  test('the shipped wrong answer: 2 * a two-hop count of 27 is 54', () => {
    expect([...query(g, `${H2} RETURN count(*) * 2 AS d`)]).toEqual([{ d: 54 }]);
  });
});
