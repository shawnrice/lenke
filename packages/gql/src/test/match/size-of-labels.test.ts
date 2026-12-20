// Item 3688: `size(labels(x))` / `cardinality(labels(x))` reads an element's label count from its `labelSet` instead of
// building and sorting the list (`size-of-labels.ts`). ORACLE: `size(CASE WHEN true THEN labels(x) END)`, the same value
// (a null stays null) with an argument that is not a `labels` call, so the generic path computes it. The fixture has vertices with zero to three
// labels, a TWO-type edge, an unbound OPTIONAL end (`labels(null)` is null, so the size is null), and a non-element
// argument (whatever the generic path answers or raises, the shortcut must match).
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const g = new Graph();
const LABELS = [[], ['P'], ['P', 'Q'], ['P', 'Q', 'R']];

for (let i = 0; i < 24; i += 1) {
  g.addVertex({ id: `v${i}`, labels: LABELS[i % 4], properties: { n: i } });
}

for (let e = 0; e < 40; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${(e * 5) % 24}`)!,
    to: g.getVertexById(`v${(e * 7 + 3) % 24}`)!,
    labels: e === 3 ? ['E', 'F'] : ['E'],
    properties: {},
  });
}

const settle = (q: string): string => {
  try {
    return JSON.stringify(query(g, q));
  } catch (error) {
    return `throws ${String(error)}`;
  }
};

const SHAPES: [string, (call: (x: string) => string) => string][] = [
  ['a grouping key', (c) => `MATCH (a)-[:E]->(b) RETURN ${c('b')} AS k, count(*) AS c ORDER BY k`],
  ['a projection', (c) => `MATCH (a) RETURN a.n AS n, ${c('a')} AS k ORDER BY n`],
  ['an edge', (c) => `MATCH ()-[r]->() RETURN ${c('r')} AS k, count(*) AS c ORDER BY k`],
  [
    'an unbound OPTIONAL end',
    (c) => `MATCH (a) OPTIONAL MATCH (a)-[:F]->(b) RETURN a.n AS n, ${c('b')} AS k ORDER BY n`,
  ],
  ['a non-element argument', (c) => `MATCH (a) RETURN ${c('a.n')} AS k LIMIT 3`],
];

describe('size(labels(x)) reads the label count (item 3688)', () => {
  for (const fn of ['size', 'cardinality']) {
    for (const [name, shape] of SHAPES) {
      test(`${fn}: ${name}`, () => {
        const expected = settle(shape((x) => `${fn}(CASE WHEN true THEN labels(${x}) END)`));

        expect(settle(shape((x) => `${fn}(labels(${x}))`))).toBe(expected);
      });
    }
  }

  test('not vacuous: the counts are 0 through 3, and an edge with two types counts 2', () => {
    const rows = query(g, 'MATCH (a) RETURN size(labels(a)) AS k, count(*) AS c ORDER BY k') as {
      k: number;
    }[];

    expect(rows.map((r) => r.k)).toEqual([0, 1, 2, 3]);
    expect(query(g, 'MATCH ()-[r]->() WHERE r.n IS NULL RETURN max(size(labels(r))) AS m')).toEqual(
      [{ m: 2 }],
    );
  });
});
