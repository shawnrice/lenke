import { describe, expect, test } from 'bun:test';

/**
 * Item 3136: item 3014's edge-bucket rung (`detectEndKeyedEdgeAggregate`) takes the MIRROR shape — grouped by the
 * RELATIONSHIP, aggregating an END: `MATCH (a:P)-[r:E]->(z) RETURN r.w AS w, sum(z.n) AS s`. ORACLE: the same text
 * with `WHERE r IS NOT NULL`, which the rung's `edgeHopOf` refuses, so the general path answers. This rung's group
 * order is unspecified, so rows compare as a MULTISET. Integer values keep `sum` / `avg` exact. The fixture has null
 * and absent end values, a null relationship key, two edge types (one edge carrying both), a second vertex label,
 * and self-loops; the route is pinned by mutants, not by a probe.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const N = 34;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 9 === 4) {
      properties.n = null;
    } else if (i % 7 !== 2) {
      properties.n = i * 5 - 70;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  g.addVertex({ id: 'x', labels: ['X'], properties: { n: 1000 } });

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      const properties: Record<string, unknown> = {};

      if (e % 13 === 7) {
        // Item 3529: an ABSENT key groups with the stored nulls (`propOf`: absent is null).
      } else if (e % 11 === 5) {
        properties.w = null;
      } else {
        properties.w = e % 4;
      }

      let labels = ['E'];

      if (j === 2) {
        labels = i % 2 === 0 ? ['F'] : ['E', 'F'];
      }

      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 1 && i % 5 === 0 ? `v${i}` : `v${(i * 7 + j * 3 + 1) % N}`)!,
        labels,
        properties,
      });
      e += 1;
    }
  }

  g.addEdge({
    id: 'ex',
    from: g.getVertexById('v1')!,
    to: g.getVertexById('x')!,
    labels: ['E'],
    properties: { w: 1 },
  });

  return g;
};

const canon = (rows: unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();

const PATTERNS = [
  'MATCH (a:P)-[r:E]->(z)',
  'MATCH (a)-[r:E]->(z:P)',
  'MATCH (a:Q)<-[r:F]-(z)',
  'MATCH (a)-[r:F]->(z)',
];
const RETURNS = [
  'RETURN r.w AS w, sum(z.n) AS s',
  'RETURN r.w AS w, avg(z.n) AS s',
  'RETURN r.w AS w, min(z.n) AS s',
  'RETURN r.w AS w, max(z.n) AS s',
  'RETURN r.w AS w, count(z.n) AS s',
  'RETURN sum(a.n) AS s, r.w % 2 AS w',
];

describe('relationship-keyed end aggregate (item 3136)', () => {
  const g = build();

  for (const pattern of PATTERNS) {
    for (const ret of RETURNS) {
      const text = `${pattern} ${ret}`;

      test(text, () => {
        const oracle = `${pattern} WHERE r IS NOT NULL ${ret}`;

        expect(canon(query(g, text))).toEqual(canon(query(g, oracle)));
      });
    }
  }

  test('a key reading both r and an end, and an argument reading r, stay with their own routes', () => {
    for (const ret of [
      'RETURN r.w + z.n AS w, sum(z.n) AS s',
      'RETURN r.w AS w, sum(r.w) AS s',
      'RETURN r.w AS w, sum(a.n + z.n) AS s',
    ]) {
      const text = `MATCH (a:P)-[r:E]->(z) ${ret}`;

      expect(canon(query(g, text))).toEqual(
        canon(query(g, `MATCH (a:P)-[r:E]->(z) WHERE r IS NOT NULL ${ret}`)),
      );
    }
  });
});
