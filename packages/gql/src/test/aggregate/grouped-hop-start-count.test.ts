import { describe, expect, test } from 'bun:test';

/**
 * Items 3101 / 3102: the one-hop grouped count keyed on the START with a LIVE far label counts each start's matching edges,
 * then gates, keys and adds once. The fixture is MIXED (some vertices lack `P`, others lack `Q`), so no label is
 * vacuous and this arm, not the degree sum, answers. ORACLE: the relationship named and read (`r IS NOT NULL`), which
 * the tally refuses (`relVarInert`).
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const labelsOf = (i: number): string[] => {
  if (i % 5 === 0) {
    return ['Q'];
  }

  // Item 3102: a NARROW start label (3 of 40 vertices, under `EDGE_DRIVEN_MIN_COVERAGE`), so a cold CSR is declined and
  // item 3101's bucket walk answers. The broad labels take the CSR arm.
  if (i === 6 || i === 13 || i === 22) {
    return ['P', 'R'];
  }

  return i % 3 === 0 ? ['P', 'Q'] : ['P'];
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: labelsOf(i),
      properties: i % 7 === 2 ? { k: i % 4 } : { k: i % 4, n: i },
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

  for (let i = 0; i < 36; i += 1) {
    edge(i, (i * 7 + 3) % 40, ['E']);
    edge(i, (i * 11 + 1) % 40, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const norm = (rows: unknown[]): string =>
  JSON.stringify(
    rows.map((r) =>
      Object.entries(r as Record<string, unknown>).map(([k, v]) => [
        k,
        v !== null && typeof v === 'object' && 'id' in v ? v.id : v,
      ]),
    ),
  );

describe('a start-keyed grouped count with a live far label (item 3101)', () => {
  const g = build();
  const cases: [string, string | undefined, string][] = [
    ['MATCH (a:P)-[:E]->(z:Q)', undefined, 'a.k AS k, count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:P)', undefined, 'a.k AS k, count(*) AS c'],
    ['MATCH (a)-[:E]->(z:Q)', undefined, 'a.k AS k, count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:Q)', 'a.n > 10', 'a.k AS k, count(*) AS c'],
    ['MATCH (a:P {k: 1})-[:E]->(z:Q)', undefined, 'a.k AS k, count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:Q)', undefined, 'a AS a, count(*) AS c'],
    ['MATCH (a:P)<-[:E]-(z:Q)', 'a.n IS NULL', 'a.k AS k, count(*) AS c'],
    ['MATCH (a:R)-[:E]->(z:Q)', undefined, 'a.k AS k, count(*) AS c'],
    ['MATCH (a:R)-[:E]->(z:P)', undefined, 'a AS a, count(*) AS c'],
    ['MATCH (a:P|R)-[:E]->(z:Q)', undefined, 'a.k AS k, count(*) AS c'],
  ];

  for (const [match, where, ret] of cases) {
    test(`${match}${where === undefined ? '' : ` WHERE ${where}`} RETURN ${ret}`, () => {
      const fast = `${match}${where === undefined ? '' : ` WHERE ${where}`} RETURN ${ret}`;
      const rel = match.replace('-[:E]->', '-[r:E]->').replace('<-[:E]-', '<-[r:E]-');
      const slow = `${rel} WHERE ${where === undefined ? '' : `(${where}) AND `}r IS NOT NULL RETURN ${ret}`;

      // AS A MULTISET: the oracle's `WHERE` lets the general path anchor on a different end and so reorder the groups
      // (items 3096 / 3097). The ORDER is checked instead against the PRE-CHANGE engine on the identical query text,
      // which item 3101's entry records as identical for every case here, `LIMIT 2` included.
      const sorted = (text: string) =>
        (JSON.parse(norm(query(g, text))) as unknown[]).map((r) => JSON.stringify(r)).sort();

      expect(sorted(fast)).toEqual(sorted(slow));
    });
  }
});
