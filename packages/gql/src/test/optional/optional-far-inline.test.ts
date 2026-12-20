import { describe, expect, test } from 'bun:test';

/**
 * Item 3397: `detectOptionalHopCount` takes the FAR node's inline map / inline `WHERE` as a per-neighbour gate: the count
 * is Σ over anchors of max(1, passing neighbours), an anchor with none keeping its one null-filled row. ORACLE: the same
 * query returning rows (no count), which no count rung takes, counted in the test.
 */
import { Graph } from '@lenke/core';

import { detectOptionalHopCount } from '../../executor/optional/optional-hop.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const route = (text: string) => {
  const parsed = parse(text) as never as { parts: readonly { clauses: readonly never[] }[] };
  const [{ clauses }] = parsed.parts;

  return detectOptionalHopCount(clauses);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4;
    }

    if (i % 7 === 1) {
      properties.k = null;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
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

  for (let i = 0; i < 26; i += 1) {
    if (i % 4 === 3) {
      continue;
    }

    edge(i, (i * 3 + 1) % 26);
    edge(i, (i * 7 + 2) % 26);
  }

  edge(5, 5);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const g = build();

const CASES = [
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b WHERE b.k = 1)',
  'MATCH (a:Q WHERE a.n < 20) OPTIONAL MATCH (a)-[:E]->(b {k: 2})',
  'MATCH (a) OPTIONAL MATCH (a)<-[:E]-(b WHERE b.k IS NULL)',
  'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:Q WHERE b.n > 10)',
  'MATCH (a:P) WHERE a.k <> 0 OPTIONAL MATCH (a)-[:E]->(b {k: null})',
];

describe('an inline FAR filter in the OPTIONAL hop count (item 3397)', () => {
  for (const head of CASES) {
    test(head, () => {
      const text = `${head} RETURN count(*) AS c`;
      const rows = query(g, `${head} RETURN a.n AS a, b.n AS b`);

      expect(route(text)).not.toBeNull();
      expect(query(g, text)).toEqual([{ c: rows.length }]);
    });
  }

  test('the inline WHERE and inline map spellings agree', () => {
    expect(
      query(g, 'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b WHERE b.k = 2) RETURN count(*) AS c'),
    ).toEqual(query(g, 'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b {k: 2}) RETURN count(*) AS c'));
  });

  test('not vacuous: the far filter changes the count, and a filtered-out anchor still counts once', () => {
    const [{ c: plain }] = query(
      g,
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN count(*) AS c',
    );
    const [{ c: none }] = query(
      g,
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b WHERE b.n > 1000) RETURN count(*) AS c',
    );
    const [{ c: anchors }] = query(g, 'MATCH (a:Q) RETURN count(*) AS c');

    expect(none).toEqual(anchors);
    expect(plain).not.toEqual(none);
  });

  test('declines a correlated far predicate (it reads the anchor)', () => {
    expect(
      route('MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b WHERE b.n > a.n) RETURN count(*) AS c'),
    ).toBeNull();
  });
});
