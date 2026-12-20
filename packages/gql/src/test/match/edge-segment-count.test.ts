import { describe, expect, test } from 'bun:test';

/**
 * Item 3404: a filtered LAST segment under `count(*)` in item 2973's edge-chain fold is a weighted edge count
 * (`countEdgeSegment`), testing each edge's far LABEL and its filter through the LIFTED predicate. ORACLE: the general
 * path through a read path variable (item 3398). The lift is answer-equivalent, so it is pinned directly.
 */
import { Graph } from '@lenke/core';

import { liftedSegmentFilter } from '../../executor/match/edge-segment-walk.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  let e = 0;

  for (let i = 0; i < 30; i += 1) {
    for (const to of [(i * 3 + 1) % 30, (i * 7 + 2) % 30, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : e % 5 },
      });
    }
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' AND path_length(p) > 0 RETURN');

describe('a filtered last segment under count(*) as a weighted edge count (item 3404)', () => {
  for (const text of [
    // A FAR LABEL on the last node: the count must test it per edge.
    'MATCH (a:P)-[:E]->(b)-[r:E]->(z:Q) WHERE r.w > 0 RETURN count(*) AS c',
    'MATCH (a)-[:E]->(b:Q)-[r:E]->(z:Q) WHERE r.w IS NULL RETURN count(*) AS c',
    'MATCH (a:Q)-[s:E]->(b)-[r:E]->(z) WHERE s.w <> 2 AND r.w < 3 RETURN count(*) AS c',
  ]) {
    test(text, () => {
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    });
  }

  test('the segment filter is LIFTED for its own relationship variable, and absent without one', () => {
    const parsed = parse('MATCH (a)-[r:E]->(b) WHERE r.w > 1 RETURN count(*) AS c') as never as {
      parts: readonly { clauses: readonly { where: never }[] }[];
    };
    const [{ where }] = parsed.parts[0].clauses;

    expect(liftedSegmentFilter([where], 'r')).toBeDefined();
    expect(liftedSegmentFilter([], 'r')).toBeUndefined();
    expect(liftedSegmentFilter([where], undefined)).toBeUndefined();
  });
});
