import { describe, expect, test } from 'bun:test';

/**
 * Item 3090: `count(DISTINCT z)` over a plain chain with an undirected segment, as the reached set's size. ORACLE: the
 * same query with a vacuous conjunct on a MIDDLE node (item 2998's), which the rung refuses (no `WHERE`). The fixture
 * carries self-loops (an undirected self-loop matches once), parallel edges, a two-type edge and mixed labels.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectUndirectedDistinctCount } from '../../executor/distinct/undirected-distinct-count.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const labelsOf = (i: number): string[] => {
  if (i % 3 === 0) {
    return ['P', 'Q'];
  }

  return i % 5 === 1 ? ['R'] : ['P'];
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: labelsOf(i),
      properties: { n: i },
    });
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

  // v32..v39 are reached only through IN-edges or not at all.
  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 32, ['E']);

    if (i % 4 === 1) {
      edge(i, (i * i + 5) % 36, i % 8 === 1 ? ['F'] : ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(12, 12, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);
  edge(35, 2, ['E']);

  return g;
};

const outcome = (g: Graph, text: string): unknown => {
  try {
    return [...query(g, text)];
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('count(DISTINCT z) over a chain with an undirected segment (item 3090)', () => {
  const g = build();
  const chains = [
    'MATCH (a)-[:E]-(b)-[:E]-(z)',
    'MATCH (a:P)-[:E]-(b:P)-[:E]-(z:P)',
    'MATCH (a:Q)-[:E]-(b)-[:E]->(z)',
    'MATCH (a)<-[:E]-(b:P)-[:E]-(z:Q)',
    'MATCH (a)-[:F]-(b)-[:E]-(z)',
    'MATCH (a:R)-[:E]-(b)-[:E]-(c)-[:E]-(z)',
    'MATCH (a)-[:E]-(b)<-[:E]-(c:P)-[:E]->(z:P)',
  ];

  for (const chain of chains) {
    test(`${chain} RETURN count(DISTINCT z)`, () => {
      const fast = `${chain} RETURN count(DISTINCT z) AS c`;
      const slow = `${chain} WHERE (b.n IS NULL OR b.n IS NOT NULL) RETURN count(DISTINCT z) AS c`;

      expect(outcome(g, fast)).toStrictEqual(outcome(g, slow));
    });
  }

  test('ONE undirected hop too, against the same oracle shape on a two-hop twin', () => {
    expect(outcome(g, 'MATCH (a:Q)-[:E]-(z) RETURN count(DISTINCT z) AS c')).toStrictEqual(
      outcome(
        g,
        'MATCH (a:Q)-[:E]-(z) WHERE (a.n IS NULL OR a.n IS NOT NULL) RETURN count(DISTINCT z) AS c',
      ),
    );
  });

  test('THE ROUTE: admits an undirected chain; declines a directed one, a WHERE, a repeated variable, another aggregate', () => {
    const asks = (text: string): boolean => {
      const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
      const [{ clauses }] = parsed.parts;

      return detectUndirectedDistinctCount(clauses, clauses.map(compileClause)) !== null;
    };

    expect(asks('MATCH (a)-[:E]-(b)-[:E]-(z) RETURN count(DISTINCT z) AS c')).toBe(true);
    expect(asks('MATCH (a)-[:E]->(b)-[:E]->(z) RETURN count(DISTINCT z) AS c')).toBe(false);
    expect(asks('MATCH (a)-[:E]-(b)-[:E]-(z) WHERE a.n > 1 RETURN count(DISTINCT z) AS c')).toBe(
      false,
    );
    expect(asks('MATCH (a)-[:E]-(b)-[:E]-(a) RETURN count(DISTINCT a) AS c')).toBe(false);
    expect(asks('MATCH (a)-[:E]-(b)-[:E]-(z) RETURN count(z) AS c')).toBe(false);
    expect(asks('MATCH (a)-[:E]-(b)-[:E]-(z) RETURN count(DISTINCT b) AS c')).toBe(false);
    expect(asks('MATCH (a)-[r:E]-(b)-[:E]-(z) RETURN count(DISTINCT z) AS c')).toBe(false);
  });
});
