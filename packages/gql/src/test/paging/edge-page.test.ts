import { describe, expect, test } from 'bun:test';

/**
 * Item 3538: an edge-only PAGE over one type's edge bucket (`detectEdgePage`). ORACLE: the same query through a
 * `WITH e, abs(1) AS one` (the general path), compared by `validPage`. The fixture has SELF-LOOPS, a MULTI-LABEL edge
 * (in two buckets, so a page over either type must see it once), a second type, ties, and null / missing keys.
 */
import { Graph } from '@lenke/core';

import { edgePageRunsForTest } from '../../executor/paging/edge-page.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let e = 0; e < 160; e += 1) {
    const i = e % 40;
    const props: Record<string, unknown> = { n: e, s: `s${(e * 7) % 13}` };

    if (e % 11 === 4) {
      props.w = null;
    } else if (e % 13 !== 6) {
      props.w = (e * 3) % 7;
    }

    let labels = [e % 5 === 0 ? 'F' : 'E'];

    if (e === 17) {
      labels = ['E', 'F'];
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      // Every 9th edge is a SELF-LOOP.
      to: g.getVertexById(`v${e % 9 === 0 ? i : (i * 7 + 1 + Math.floor(e / 40) * 3) % 40}`)!,
      labels,
      properties: props,
    });
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH e, abs(1) AS one RETURN ');

const CASES = [
  'MATCH ()-[e:E]->() RETURN e.w AS w ORDER BY w DESC LIMIT 5',
  'MATCH ()-[e:E]->() RETURN e.w AS w ORDER BY w LIMIT 9',
  'MATCH (a)-[e:E]->(b) RETURN e.n AS n, e.w AS w ORDER BY w DESC, n LIMIT 12',
  'MATCH ()<-[e:F]-() RETURN e.n AS n ORDER BY e.w NULLS FIRST, n LIMIT 7',
  'MATCH ()-[e:F]->() RETURN e.s AS s, e.n AS n ORDER BY s DESC, n DESC SKIP 3 LIMIT 6',
  'MATCH ()-[e:E]->() RETURN e.w AS w ORDER BY w LIMIT 1000',
  'MATCH ()-[e:F]->() RETURN e.n AS n ORDER BY n DESC LIMIT 40',
  'MATCH ()-[e:G]->() RETURN e.n AS n ORDER BY n LIMIT 3',
];

const counted = (text: string): number => {
  const before = edgePageRunsForTest();

  expect([...query(g, text, { n: 3 })].length).toBeGreaterThan(0);

  return edgePageRunsForTest() - before;
};

describe('an edge-only page over one type (item 3538)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    });
  }

  test('THE ROUTE: the page runs; its oracle and the declines do not', () => {
    expect(counted('MATCH ()-[e:E]->() RETURN e.w AS w ORDER BY w DESC LIMIT 5')).toBe(1);
    expect(counted(oracleOf('MATCH ()-[e:E]->() RETURN e.w AS w ORDER BY w DESC LIMIT 5'))).toBe(0);
    // Item 3578: a labelled START is now taken (`edge-page-start-label.test.ts` pins its pages); a labelled FAR end, an
    // end read, one end variable twice, an undirected hop, and a parameterized page decline.
    expect(counted('MATCH (:Q)-[e:E]->() RETURN e.w AS w ORDER BY w LIMIT 3')).toBe(1);
    expect(counted('MATCH ()-[e:E]->(:Q) RETURN e.w AS w ORDER BY w LIMIT 3')).toBe(0);
    expect(counted('MATCH (a)-[e:E]->() RETURN a.n AS w ORDER BY w LIMIT 3')).toBe(0);
    expect(counted('MATCH (a)-[e:E]->(a) RETURN e.w AS w ORDER BY w LIMIT 3')).toBe(0);
    expect(counted('MATCH ()-[e:E]-() RETURN e.w AS w ORDER BY w LIMIT 3')).toBe(0);
    expect(counted('MATCH ()-[e:E]->() RETURN e.w AS w ORDER BY w LIMIT $n')).toBe(0);
  });

  test('the declined shapes still answer like their oracles', () => {
    for (const text of [
      'MATCH (a)-[e:E]->(a) RETURN e.n AS n ORDER BY n LIMIT 30',
      'MATCH ()-[e:E]-() RETURN e.n AS n ORDER BY n DESC LIMIT 7',
      'MATCH ACYCLIC ()-[e:E]->() RETURN e.n AS n ORDER BY n LIMIT 400',
    ]) {
      expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    }
  });
});
