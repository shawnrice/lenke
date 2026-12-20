import { describe, expect, test } from 'bun:test';

/**
 * Item 3646: `labels(x)[i]` (literal `i >= 0`) reads a single-label element's `soleLabel`. ORACLE: the same subscript
 * with a NON-literal index (`i + 0`), which compiles to the general `labels(x)` list and subscript. The fixture has
 * single-label and multi-label vertices (the sorted list's order matters there), a vertex relabelled after creation,
 * edges of two types and a multi-label edge, and an OPTIONAL MATCH whose missing end is null.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 12; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 4 === 0 ? ['Z', 'A'] : [i % 2 === 0 ? 'P' : 'Q'],
    properties: { n: i },
  });
}

g.setVertexLabels(g.getVertexById('v3')!, ['M', 'B', 'K']);
g.setVertexLabels(g.getVertexById('v5')!, ['R']);

for (let e = 0; e < 20; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 12}`)!,
    to: g.getVertexById(`v${(e * 5 + 1) % 12}`)!,
    labels: e === 7 ? ['F', 'E'] : [e % 3 === 0 ? 'F' : 'E'],
    properties: { w: e },
  });
}

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('labels(x)[i] over the sole label (item 3646)', () => {
  for (const [name, text] of [
    ['edge [0], grouped', 'MATCH ()-[e]->() RETURN labels(e)[I] AS t, avg(e.w) AS a'],
    ['vertex [0]', 'MATCH (n) RETURN n.n AS n, labels(n)[I] AS l'],
    [
      'vertex [1] (null for one label, the second sorted label for several)',
      'MATCH (n) RETURN n.n AS n, labels(n)[I + 1] AS l',
    ],
    ['vertex [2]', 'MATCH (n) RETURN n.n AS n, labels(n)[I + 2] AS l'],
    [
      'an OPTIONAL end (null)',
      'MATCH (n) OPTIONAL MATCH (n)-[:E]->(m:Q) RETURN n.n AS n, labels(m)[I] AS l',
    ],
    ['a WHERE on it', "MATCH (n) WHERE labels(n)[I] = 'P' RETURN count(*) AS c"],
  ] as const) {
    test(name, () => {
      // The literal spelling (the specialized route) against `… + 0` (the general list and subscript).
      const literal = text
        .replace('[I + 1]', '[1]')
        .replace('[I + 2]', '[2]')
        .replace('[I]', '[0]');
      const general = text
        .replace('[I + 1]', '[1 + 0]')
        .replace('[I + 2]', '[2 + 0]')
        .replace('[I]', '[0 + 0]');

      expect(literal).not.toBe(general);
      expect(bag(query(g, literal))).toEqual(bag(query(g, general)));
    });
  }

  test('not vacuous: a multi-label element answers its FIRST SORTED label, a single one its own', () => {
    const rows = query(
      g,
      'MATCH (n) WHERE n.n IN [0, 3, 1] RETURN n.n AS n, labels(n)[0] AS l ORDER BY n',
    );

    expect(rows).toEqual([
      { n: 0, l: 'A' },
      { n: 1, l: 'Q' },
      { n: 3, l: 'B' },
    ]);
  });
});
