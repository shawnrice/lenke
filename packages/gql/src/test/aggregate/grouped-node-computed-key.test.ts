import { describe, expect, test } from 'bun:test';

/**
 * Item 3129: the grouped node count takes ANY key expression that reads only the matched node (a COUNT subquery, `%`,
 * CASE, a NULL-producing key), not just one property. First-seen group order is a contract here, so the expected rows
 * are computed in the test by scanning vertices in insertion order, and compared POSITIONALLY. A bare element key
 * (`GROUP BY n`) stays declined (item 3129 keeps it out; pinned in `one-column-grouped-count.test.ts`).
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const N = 40;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 4 === 0 ? ['Q'] : ['P'],
      properties: i % 6 === 1 ? { n: i } : { n: i, m: i % 5 },
    });
  }

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % N}`)!,
        labels: [j === 2 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

/** Expected rows: P-labelled vertices in insertion order, grouped first-seen by `keyOf(i)`. */
const expected = (keyOf: (i: number) => unknown, keyCol: string): Record<string, unknown>[] => {
  const groups = new Map<unknown, number>();

  for (let i = 0; i < N; i += 1) {
    if (i % 4 !== 0) {
      const k = keyOf(i);

      groups.set(k, (groups.get(k) ?? 0) + 1);
    }
  }

  return [...groups].map(([k, c]) => ({ [keyCol]: k, c }));
};

const outDegree = (i: number, label: string): number => {
  let n = 0;

  for (let j = 0; j < i % 4; j += 1) {
    if ((j === 2 ? 'F' : 'E') === label) {
      n += 1;
    }
  }

  return n;
};

const inDegree = (i: number): number => {
  let n = 0;

  for (let s = 0; s < N; s += 1) {
    for (let j = 0; j < s % 4; j += 1) {
      if (j !== 2 && (s * 7 + j * 3 + 1) % N === i) {
        n += 1;
      }
    }
  }

  return n;
};

describe('a grouped node count over a computed key (item 3129)', () => {
  const g = build();
  const cases: [string, string, (i: number) => unknown][] = [
    [
      'MATCH (a:P) RETURN COUNT { (a)-[:E]->() } AS d, count(*) AS c',
      'd',
      (i) => outDegree(i, 'E'),
    ],
    ['MATCH (a:P) RETURN COUNT { (a)<-[:E]-() } AS d, count(*) AS c', 'd', inDegree],
    ['MATCH (a:P) RETURN a.n % 3 AS d, count(*) AS c', 'd', (i) => i % 3],
    [
      "MATCH (a:P) RETURN CASE WHEN a.n > 20 THEN 'hi' ELSE 'lo' END AS d, count(*) AS c",
      'd',
      (i) => (i > 20 ? 'hi' : 'lo'),
    ],
    [
      'MATCH (a:P) RETURN a.m + 1 AS d, count(*) AS c',
      'd',
      (i) => (i % 6 === 1 ? null : (i % 5) + 1),
    ],
  ];

  for (const [text, keyCol, keyOf] of cases) {
    test(text, () => {
      expect(query(g, text)).toEqual(expected(keyOf, keyCol));
    });
  }
});
