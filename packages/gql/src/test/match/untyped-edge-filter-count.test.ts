import { describe, expect, test } from 'bun:test';

/**
 * Item 3520: an UNTYPED edge-filtered hop count (`tallyEdges`' last source) reads `edgesById`, each edge once, instead of
 * the deduping walk over every label bucket. ORACLE: a `WITH e, abs(1) AS one` before the `RETURN`, which keeps the query
 * off every count rung. The fixture has edges carrying TWO labels (once each, however many buckets hold them),
 * self-loops, endpoint labels, and a missing and a stored-null `w`.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 25; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let e = 0; e < 80; e += 1) {
    const props: Record<string, unknown> = {};

    if (e % 7 !== 3) {
      props.w = e % 11 === 5 ? null : e % 5;
    }

    const from = e % 25;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${e % 13 === 0 ? from : (e * 7 + 3) % 25}`)!,
      labels: e % 6 === 0 ? ['E', 'F'] : [e % 3 === 0 ? 'F' : 'E'],
      properties: props,
    });
  }

  return g;
};

const g = build();
const count = (text: string): unknown => [...query(g, text)][0];
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH e, abs(1) AS one RETURN ');

const CASES = [
  'MATCH (a)-[e]->(b) WHERE e.w > 2 RETURN count(*) AS c',
  'MATCH ()-[e]->() WHERE e.w > 2 RETURN count(e) AS c',
  'MATCH (a)-[e {w: 3}]->(b) RETURN count(*) AS c',
  'MATCH (a)<-[e]-(b) WHERE e.w = 0 RETURN count(*) AS c',
  'MATCH (a:Q)-[e]->(b) WHERE e.w >= 1 RETURN count(*) AS c',
  'MATCH (a)-[e]->(b:Q) WHERE e.w IS NULL RETURN count(*) AS c',
  'MATCH (a)-[e]->(b) WHERE e.w > 0 AND b.n < 12 RETURN count(*) AS c',
];

describe('an untyped edge-filtered count reads each edge once (item 3520)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(count(text)).toEqual(count(oracleOf(text)));
    });
  }

  test('not vacuous: an edge carrying two labels is in two buckets and counts once', () => {
    const both = count('MATCH (a)-[e:E&F]->(b) WHERE e.w > 2 RETURN count(*) AS c') as {
      c: number;
    };
    const e = count('MATCH (a)-[e:E]->(b) WHERE e.w > 2 RETURN count(*) AS c') as { c: number };
    const f = count('MATCH (a)-[e:F]->(b) WHERE e.w > 2 RETURN count(*) AS c') as { c: number };

    expect(both.c).toBeGreaterThan(0);
    expect(count('MATCH (a)-[e]->(b) WHERE e.w > 2 RETURN count(*) AS c')).toEqual({
      c: e.c + f.c - both.c,
    });
  });
});
