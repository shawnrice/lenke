import { describe, expect, test } from 'bun:test';

/**
 * Item 3137: a `count(*)` over a chain CLOSED on its start variable, `(a)-…->(a)`, is opened to `(a)-…->(z) WHERE a = z`
 * and answered by item 2972's endpoint reading of `detectChainStarCount`, the one route offered the opened list. Every
 * other detector still sees the empty list `compileLinear` gives a repeated node variable.
 *
 * ORACLE: the same closed pattern with an inline `(b WHERE b IS NOT NULL)` on a middle node, which `chainShapeOf`
 * refuses, so the GENERAL MATCHER answers the closed chain itself, including its rule on a repeated edge. The fixture
 * is dense with SELF-LOOPS, 2-cycles and triangles (where walk and trail counts differ), two edge types (one edge with
 * both), and a second label. Each admitted case asserts the slot answers through `compileLinear`.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string): ReturnType<typeof compileLinear> => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear);
};

const N = 15;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < N; i += 1) {
    edge(i, (i + 1) % N, ['F']);
    edge(i, (i + 5) % N, ['F']);
    edge(i, (i + 10) % N, [i % 2 === 0 ? 'F' : 'E']);

    if (i % 4 === 0) {
      edge(i, i, ['F']);
    }

    if (i % 5 === 1) {
      edge((i + 1) % N, i, ['F']);
    }
  }

  edge(2, 3, ['E', 'F']);

  return g;
};

/** [closed text, general-matcher oracle text] */
const CASES: [string, string][] = [
  [
    'MATCH (a:Q)-[:F]->(b)-[:F]->(c)-[:F]->(a) RETURN count(*) AS c',
    'MATCH (a:Q)-[:F]->(b WHERE b IS NOT NULL)-[:F]->(c)-[:F]->(a) RETURN count(*) AS c',
  ],
  [
    'MATCH (a)-[:F]->(b)-[:F]->(a) RETURN count(*) AS c',
    'MATCH (a)-[:F]->(b WHERE b IS NOT NULL)-[:F]->(a) RETURN count(*) AS c',
  ],
  [
    'MATCH (a:P)-[:F]->(b:Q)-[:F]->(c)-[:F]->(a) RETURN count(*) AS c',
    'MATCH (a:P)-[:F]->(b:Q WHERE b IS NOT NULL)-[:F]->(c)-[:F]->(a) RETURN count(*) AS c',
  ],
  [
    'MATCH (a:Q)-[:F]->(b)<-[:F]-(c)-[:F]->(a) RETURN count(*) AS c',
    'MATCH (a:Q)-[:F]->(b WHERE b IS NOT NULL)<-[:F]-(c)-[:F]->(a) RETURN count(*) AS c',
  ],
  [
    'MATCH (a)-[:F]->(b)-[:F]->(c)-[:F]->(d)-[:F]->(a) RETURN count(*) AS c',
    'MATCH (a)-[:F]->(b WHERE b IS NOT NULL)-[:F]->(c)-[:F]->(d)-[:F]->(a) RETURN count(*) AS c',
  ],
  [
    'MATCH (a:Q)-[:F]-(b)-[:F]-(c)-[:F]-(a) RETURN count(*) AS c',
    'MATCH (a:Q)-[:F]-(b WHERE b IS NOT NULL)-[:F]-(c)-[:F]-(a) RETURN count(*) AS c',
  ],
  [
    'MATCH (a)-[:E|F]->(b)-[:F]->(a) RETURN count(*) AS c',
    'MATCH (a)-[:E|F]->(b WHERE b IS NOT NULL)-[:F]->(a) RETURN count(*) AS c',
  ],
];

describe('closed-chain count (item 3137)', () => {
  const g = build();

  for (const [text, oracle] of CASES) {
    test(text, () => {
      expect(routes(text).chainStarCount?.(g, {})).toBeDefined();
      expect(query(g, text)).toEqual(query(g, oracle));
    });
  }

  test('declined: a closing label, a WHERE, a second repeat, a non-count return; answers agree', () => {
    for (const [text, oracle] of [
      [
        'MATCH (a)-[:F]->(b)-[:F]->(a:Q) RETURN count(*) AS c',
        'MATCH (a)-[:F]->(b WHERE b IS NOT NULL)-[:F]->(a:Q) RETURN count(*) AS c',
      ],
      [
        'MATCH (a)-[:F]->(b)-[:F]->(a) WHERE a <> b RETURN count(*) AS c',
        'MATCH (a)-[:F]->(b WHERE b IS NOT NULL)-[:F]->(a) WHERE a <> b RETURN count(*) AS c',
      ],
      [
        'MATCH (a)-[:F]->(b)-[:F]->(b)-[:F]->(a) RETURN count(*) AS c',
        'MATCH (a)-[:F]->(b WHERE b IS NOT NULL)-[:F]->(b)-[:F]->(a) RETURN count(*) AS c',
      ],
      [
        'MATCH (a)-[:F]->(b)-[:F]->(a) RETURN count(DISTINCT b) AS c',
        'MATCH (a)-[:F]->(b WHERE b IS NOT NULL)-[:F]->(a) RETURN count(DISTINCT b) AS c',
      ],
    ]) {
      expect(routes(text).chainStarCount?.(g, {}), text).toBeUndefined();
      expect(query(g, text), text).toEqual(query(g, oracle));
    }
  });
});
