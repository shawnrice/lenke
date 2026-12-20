/**
 * Item 3502: `count(*)` of three node variables joined pairwise by single-hop legs (`detectTriangleCount`, reached
 * through item 3501's leg split). ORACLE: the same query with `WHERE true`, which the rung declines (it reads the RAW
 * clauses, where the `WHERE` is still written). The fixture has parallel edges, self-loops (variables binding the
 * same vertex), two edge types and labels, and every shape is checked non-vacuous.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectTriangleCount } from '../../executor/match/triangle-count.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();

for (let i = 0; i < 25; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P', ...(i % 3 === 1 ? ['R'] : [])],
    properties: {},
  });
}

let e = 0;
const edge = (a: number, b: number, label: string): void => {
  e += 1;
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${a}`)!,
    to: g.getVertexById(`v${b}`)!,
    labels: [label],
    properties: {},
  });
};

for (let i = 0; i < 25; i += 1) {
  edge(i, (i + 1) % 25, 'E');
  edge(i, (i * 3 + 2) % 25, 'E');
  edge(i, (i + 2) % 25, 'F');

  if (i % 2 === 0) {
    edge(i, (i + 1) % 25, 'F');
  }
}

edge(3, 4, 'E');
edge(3, 5, 'F');
// PARALLEL legs inside counted triangles (every pair's multiplicity must multiply): a second F on 0->2 and 6->8, a
// second E on 1->2 and 7->8, a second F on 0->1.
edge(0, 2, 'F');
edge(6, 8, 'F');
edge(1, 2, 'E');
edge(7, 8, 'E');
edge(0, 1, 'F');
edge(6, 6, 'E');
edge(6, 6, 'F');

const countOf = (text: string): number => Number(query(g, text)[0].c);
const oracleOf = (text: string): string => text.replace(' RETURN', ' WHERE true RETURN');
const detected = (text: string): boolean => {
  const [part] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;

  return detectTriangleCount(part.clauses) !== null;
};

const TAKEN = [
  'MATCH (a:Q)-[:E]->(b), (b)-[:E]->(c), (a)-[:F]->(c), (a)-[:F]->(b) RETURN count(*) AS c',
  'MATCH (a)-[:E]->(b), (c)-[:E]->(b), (c)-[:F]->(a) RETURN count(*) AS c',
  'MATCH (a:Q)-[:E]->(b:R), (b)-[:E]->(c), (a)-[:F]->(c), (c)-[:E]->(a) RETURN count(*) AS c',
  'MATCH (a)-[:E]->(b), (b)-[:F]->(c), (a)-[:F]->(c), (a)-[:E]->(c) RETURN count(*) AS c',
  // A REVERSED leg on the x–z pair (`(c)<-[:F]-(a)` written from c), reaching the rung.
  'MATCH (a:Q)-[:E]->(b), (b)-[:E]->(c), (c)<-[:F]-(a), (b)<-[:F]-(a) RETURN count(*) AS c',
  // A label on the THIRD variable.
  'MATCH (a:Q)-[:E]->(b), (b)-[:E]->(c:R), (a)-[:F]->(c), (a)-[:F]->(b) RETURN count(*) AS c',
];

describe('a triangle of single-hop legs (item 3502)', () => {
  for (const text of TAKEN) {
    test(text, () => {
      expect(detected(text)).toBe(true);
      expect(detected(oracleOf(text))).toBe(false);

      const want = countOf(oracleOf(text));

      expect(want).toBeGreaterThan(0);
      expect(countOf(text)).toBe(want);
    });
  }

  test('the label on the third variable narrows the count', () => {
    expect(countOf(TAKEN[5])).toBeLessThan(countOf(TAKEN[0]));
  });

  test('census D12 as written (a chain plus two closing hops) answers as its oracle', () => {
    const text =
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c), (a)-[:F]->(b) RETURN count(*) AS c';

    expect(countOf(text)).toBe(countOf(oracleOf(text)));
    expect(countOf(text)).toBe(countOf(TAKEN[0]));
  });

  test('declines: four variables, a missing pair (a path), an undirected leg, a type set, a page', () => {
    for (const text of [
      'MATCH (a)-[:E]->(b), (b)-[:E]->(c), (a)-[:F]->(c), (c)-[:E]->(d) RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b), (b)-[:E]->(c), (b)-[:F]->(c) RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b), (b)-[:E]-(c), (a)-[:F]->(c) RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b), (b)-[:E|F]->(c), (a)-[:F]->(c) RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b), (b)-[:E]->(c), (a)-[:F]->(c) RETURN count(*) AS c LIMIT 0',
    ]) {
      expect(`${text} ${detected(text)}`).toBe(`${text} false`);
    }
  });
});
