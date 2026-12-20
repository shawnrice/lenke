import { describe, expect, test } from 'bun:test';

/**
 * Item 3651: a one-hop `EXISTS` whose far node carries a sub-`WHERE` (`EXISTS { (a)-[:E]->(b) WHERE b.n > 5 }`) reuses
 * ONE scratch binding per row (`whereHopExists`), re-pointing the far variable per edge, where `matchNode` copied the
 * binding per edge. ORACLE: the JOIN (`MATCH … MATCH <sub> WITH DISTINCT a`). NOT `COUNT { … } > 0` and NOT
 * `VALUE { … } > 0`: BOTH are rewritten onto this same `EXISTS`, so a mutant here moved both sides (measured: 29 against
 * 29 for each, truth 12).
 * The cases cover what the scratch arm must refuse or preserve: a far variable bound OUTSIDE (identity), an inline
 * predicate on the far node, a far label, a sub-`WHERE` reading the outer row, and both directions.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 36; i += 1) {
  const properties: Record<string, unknown> = { k: i % 4 };

  if (i % 7 !== 3) {
    properties.n = (i * 11) % 23;
  }

  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
}

// Sources spread over every vertex (`e % 30`) and targets split on the repeat index, so a source's edges branch
// (CLAUDE.md's functional-fixture trap). Every sixth pair also gets a PARALLEL `F` edge, so `(a)-[:F]->(b)` binds a `b`
// that an `E` edge also reaches: the bound-outside identity case has rows to keep.
for (let e = 0; e < 90; e += 1) {
  const from = g.getVertexById(`v${e % 30}`)!;
  const to = g.getVertexById(
    `v${e % 17 === 0 ? e % 30 : (e * 7 + Math.floor(e / 30) * 11 + 2) % 36}`,
  )!;

  g.addEdge({ id: `e${e}`, from, to, labels: [e % 4 === 0 ? 'F' : 'E'], properties: {} });

  if (e % 6 === 1) {
    g.addEdge({ id: `p${e}`, from, to, labels: ['F'], properties: {} });
  }
}

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

const SUBS = [
  '(a)-[:E]->(b) WHERE b.n > 12',
  '(a)<-[:E]-(b) WHERE b.n < 4',
  '(a)-[:E]->(b:Q) WHERE b.n >= 10',
  '(a)-[:E]->(b {k: 1}) WHERE b.n > 2',
  '(a)-[:E|F]->(b) WHERE b.n = a.n',
  '(a)-[:E]->(b) WHERE b.n > a.n + 3',
  '(a)-[:F]->(b) WHERE b.k = 2 OR b.n IS NULL',
];

describe('a one-hop EXISTS with a far sub-WHERE (item 3651)', () => {
  for (const sub of SUBS) {
    for (const [head, ret] of [
      ['MATCH (a:P)', 'RETURN a.k AS k, count(*) AS c'],
      ['MATCH (a:Q)', 'RETURN a.n AS n'],
    ] as const) {
      const text = `${head} WHERE EXISTS { ${sub} } ${ret}`;

      test(text, () => {
        expect(bag(query(g, text))).toEqual(
          bag(query(g, `${head} MATCH ${sub} WITH DISTINCT a ${ret}`)),
        );
      });
    }
  }

  test('a far variable bound OUTSIDE keeps identity: only that b counts', () => {
    for (const where of ['b.n > 5', 'b.n < 15']) {
      const kept = query(
        g,
        `MATCH (a:P)-[:F]->(b) WHERE EXISTS { (a)-[:E]->(b) WHERE ${where} } RETURN count(*) AS c`,
      )[0].c as number;

      expect(kept).toBeGreaterThan(0);

      const text = `MATCH (a:P)-[:F]->(b) WHERE EXISTS { (a)-[:E]->(b) WHERE ${where} } RETURN a.k AS k, b.n AS n`;
      const oracle = `MATCH (a:P)-[f:F]->(b) MATCH (a)-[:E]->(b) WHERE ${where} WITH DISTINCT f, a, b RETURN a.k AS k, b.n AS n`;

      expect(bag(query(g, text))).toEqual(bag(query(g, oracle)));
    }
  });

  test('not vacuous: some starts pass and some do not, and the edge choice matters', () => {
    const all = query(g, 'MATCH (a:P) RETURN count(*) AS c')[0].c as number;
    const kept = query(
      g,
      'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(b) WHERE b.n > 12 } RETURN count(*) AS c',
    )[0].c as number;
    const anyEdge = query(g, 'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(b) } RETURN count(*) AS c')[0]
      .c as number;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(anyEdge);
    expect(anyEdge).toBeLessThan(all);
  });
});
