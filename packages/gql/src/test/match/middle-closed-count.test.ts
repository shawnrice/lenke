/**
 * Item 3499: `count(*)` of a two-hop chain closed between its MIDDLE and far nodes (`detectMiddleClosedCount`), in the
 * one-pattern spelling (a repeated middle variable) and the comma spelling. ORACLE: the same query with a READ path
 * variable (`MATCH p = … WHERE path_length(p) >= 0`), which the rung declines. The fixture closes middles to far ends
 * in BOTH directions (so the two closing directions count differently), has a multi-label E+F edge (it serves hop 2 and
 * the closing hop at once: walks), parallel edges, self-loops, and labels on middles and far ends.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import type { CClause } from '../../executor/core.js';
import { detectMiddleClosedCount } from '../../executor/match/middle-closed-count.js';
import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P', ...(i % 3 === 1 ? ['R'] : [])],
    properties: {},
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

for (let i = 0; i < 30; i += 1) {
  edge(i, (i + 1) % 30, ['E']);
  edge(i, (i * 7 + 2) % 30, ['E']);

  if (i % 2 === 0) {
    edge(i, (i + 1) % 30, ['F']);
  } else {
    edge((i * 7 + 2) % 30, i, ['F']);
  }
}

edge(4, 5, ['E']);
edge(4, 5, ['F']);
edge(7, 8, ['E', 'F']);
edge(10, 10, ['E']);
edge(10, 10, ['F']);

const oracleOf = (text: string): string =>
  text.replace('MATCH (', 'MATCH p = (').replace(' RETURN', ' WHERE path_length(p) >= 0 RETURN');

const detected = (text: string): boolean => {
  const [part] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;
  const linear = compileLinear(part) as unknown as { clauses: readonly CClause[] };

  return detectMiddleClosedCount(part.clauses, linear.clauses) !== null;
};

const countOf = (text: string): number => Number(query(g, text)[0].c);

const TAKEN = [
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(b) RETURN count(*) AS c',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)-[:F]->(b) RETURN count(*) AS c',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (b)-[:F]->(c) RETURN count(*) AS c',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c:R)<-[:F]-(b) RETURN count(*) AS c',
  'MATCH (a)-[:E]->(b:Q)-[:E]->(c)<-[:F]-(b) RETURN count(*) AS c',
  'MATCH (a:Q)<-[:E]-(b)<-[:E]-(c)<-[:F]-(b) RETURN count(*) AS c',
  'MATCH (a:R)-[:E]->(b)-[:F]->(c), (b)-[:E]->(c) RETURN count(*) AS c',
];

describe('a two-hop chain closed between its middle and far nodes (item 3499)', () => {
  for (const text of TAKEN) {
    test(text, () => {
      expect(detected(text)).toBe(true);
      expect(detected(oracleOf(text))).toBe(false);

      const want = countOf(oracleOf(text));

      expect(want).toBeGreaterThan(0);
      expect(countOf(text)).toBe(want);
    });
  }

  test('the reversed comma `(c)-[:F]->(b)` is spliced into the one-pattern spelling, and answers as its oracle', () => {
    const text = 'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (c)-[:F]->(b) RETURN count(*) AS c';

    expect(countOf(text)).toBe(countOf(oracleOf(text)));
    expect(countOf(text)).toBe(countOf(TAKEN[1]));
  });

  test('the far label filters on this fixture (1 of the 16 unlabelled)', () => {
    expect(countOf(TAKEN[3])).toBeLessThan(countOf(TAKEN[0]));
  });

  test('the two closing directions count differently, and closing narrows the chain', () => {
    expect(countOf(TAKEN[0])).not.toBe(countOf(TAKEN[1]));
    expect(countOf(TAKEN[0])).toBeLessThan(
      countOf('MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(*) AS c'),
    );
  });

  test('declines: closing onto the start, a type set, a relationship variable, a WHERE, a page, another aggregate', () => {
    for (const text of [
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN count(*) AS c',
      'MATCH (a:Q)-[:E]->(b)-[:E|F]->(c)<-[:F]-(b) RETURN count(*) AS c',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[r:F]-(b) RETURN count(*) AS c',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (b)-[:F]->(c) WHERE a <> c RETURN count(*) AS c',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(b) RETURN count(*) AS c LIMIT 0',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(b) RETURN count(c) AS c',
      'MATCH (a:Q)-[:E]->(b)-[:E]-(c)<-[:F]-(b) RETURN count(*) AS c',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(b:Q) RETURN count(*) AS c',
    ]) {
      expect(`${text} ${detected(text)}`).toBe(`${text} false`);
    }
  });
});
