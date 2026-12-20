import { describe, expect, test } from 'bun:test';

/**
 * Item 3303: `size(nodes(p))` / `size(edges(p))` (and `cardinality(…)`, any case) of a FIXED pattern fold to
 * `segments + 1` / `segments`. ORACLE: the same expression UN-aliased, which the fold leaves alone (an un-aliased column
 * is named after its text); the values are compared. The fixture has self-loops (a walk repeating a node and an edge,
 * which both lists keep) and parallel edges; a quantified pattern must decline.
 */
import { Graph } from '@lenke/core';

import { foldFixedPathLength } from '../../executor/paths/fixed-path-length.js';
import type { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const clausesOf = (text: string): Linear['clauses'] => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return ((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear).clauses;
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 12; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: ['E'],
      properties: {},
    });
  };

  for (let i = 0; i < 12; i += 1) {
    edge(i, (i * 5 + 1) % 12);
    edge(i, (i * 7 + 2) % 12);
  }

  edge(3, 3);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const values = (rows: readonly Record<string, unknown>[]): unknown[] =>
  rows.map((r) => Object.values(r));

describe('size(nodes(p)) / size(edges(p)) of a fixed pattern fold (item 3303)', () => {
  const g = build();
  const shapes = [
    'MATCH p = (a:Q)-[:E]->(b) RETURN sum(size(nodes(p))) AS s',
    'MATCH p = (a:Q)-[:E]->()-[:E]->(c) RETURN sum(size(nodes(p))) AS s',
    'MATCH p = (a)-[:E]->()-[:E]->()<-[:E]-(c) RETURN sum(size(edges(p))) AS s',
    'MATCH p = (a:Q)-[:E]->()-[:E]->(c) RETURN sum(CARDINALITY(Nodes(p))) AS s, count(*) AS c',
    'MATCH p = (a:P)-[:E]->(b) RETURN max(size(edges(p)) + size(nodes(p))) AS s',
  ];

  for (const text of shapes) {
    test(text, () => {
      const clauses = clausesOf(text);
      const oracle = text.replace(/ AS s/, '');

      expect(foldFixedPathLength(clauses)).not.toBe(clauses);
      expect(values(query(g, text))).toEqual(values(query(g, oracle)));
    });
  }

  test('not vacuous: a walk repeats a node and an edge (the self-loop), and the lists keep both', () => {
    // UN-aliased, so the fold leaves it alone and the engine really builds the list. One column per query: two
    // un-aliased `size(…)` columns share a generated name and collide.
    const head = 'MATCH p = (a)-[:E]->(b)-[:E]->(c) WHERE a = b AND b = c RETURN ';
    const nodes = values(query(g, `${head}size(nodes(p))`));
    const edges = values(query(g, `${head}size(edges(p))`));

    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.flat().every((n) => n === 3)).toBe(true);
    expect(edges.flat().every((n) => n === 2)).toBe(true);
  });

  test('declines: a quantified pattern, another function, another variable', () => {
    for (const text of [
      'MATCH p = (a:Q)-[:E]->{1,2}(b) RETURN sum(size(nodes(p))) AS s',
      'MATCH p = (a:Q)-[:E]->(b) RETURN sum(size(labels(a))) AS s',
      'MATCH p = (a:Q)-[:E]->(b), q = (b)-[:E]->(c) RETURN sum(size(nodes(a))) AS s',
    ]) {
      const clauses = clausesOf(text);

      expect(foldFixedPathLength(clauses)).toBe(clauses);
    }
  });
});
