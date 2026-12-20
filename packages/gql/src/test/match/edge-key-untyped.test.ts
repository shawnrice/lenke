import { describe, expect, test } from 'bun:test';

/**
 * Item 3548: the edge-key rungs (`detectEdgeKeyGroupedCount`, `detectEndKeyedEdgeAggregate`) admit an UNTYPED hop
 * (`()-[e]->()`), every edge once through `edgesById`. ORACLE: the same query through a `WITH a, e, b, abs(1) AS one`
 * (the general path), compared as a multiset. The fixture has a MULTI-LABEL edge (in two type buckets, so a walk over
 * the buckets would count it twice), self-loops, a third type `G`, null and missing properties, and a
 * live start label.
 */
import { Graph } from '@lenke/core';

import {
  edgeAggRunsForTest,
  edgeKeyCountRunsForTest,
} from '../../executor/aggregate/edge-key-grouped.js';
import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i, k: i % 4 },
    });
  }

  for (let e = 0; e < 100; e += 1) {
    const i = (e * 5) % 24;
    const props: Record<string, unknown> = { x: e % 6 };

    if (e % 11 === 4) {
      props.w = null;
    } else if (e % 13 !== 6) {
      props.w = (e * 7) % 9;
    }

    let labels: string[] = [e % 3 === 0 ? 'F' : 'E'];

    if (e % 17 === 2) {
      labels = ['E', 'F'];
    } else if (e % 19 === 7) {
      labels = ['G'];
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${e % 8 === 0 ? i : (i * 7 + 3 + Math.floor(e / 24)) % 24}`)!,
      labels,
      properties: props,
    });
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, e, b, abs(1) AS one RETURN ');
const bag = (text: string): string[] => [...query(g, text)].map((r) => JSON.stringify(r)).sort();
const ran = (text: string, counter: () => number): number => {
  const before = counter();

  expect([...query(g, text)].length).toBeGreaterThan(0);

  return counter() - before;
};

describe('the edge-key rungs over an UNTYPED hop (item 3548)', () => {
  for (const text of [
    'MATCH (a)-[e]->(b) RETURN e.w AS w, count(*) AS c',
    'MATCH (a)-[e]->(b) RETURN e.x AS x, count(*) AS c',
    'MATCH (a:Q)-[e]->(b) RETURN e.x AS x, count(*) AS c',
    'MATCH (a)<-[e]-(b:Q) RETURN e.x AS x, count(*) AS c',
    'MATCH (a)-[e]->(b) WHERE e.w > 2 RETURN e.x AS x, count(*) AS c',
    'MATCH (a)-[e]->(b) RETURN size(labels(e)) AS t, count(*) AS c',
  ]) {
    test(`count: ${text}`, () => {
      expect(bag(text)).toStrictEqual(bag(oracleOf(text)));
      expect(ran(text, edgeKeyCountRunsForTest)).toBe(1);
    });
  }

  for (const text of [
    'MATCH (a)-[e]->(b) RETURN e.x AS x, sum(e.w) AS s',
    'MATCH (a)-[e]->(b) RETURN e.x AS x, max(e.w) AS m',
    'MATCH (a)-[e]->(b) RETURN a.k AS k, sum(e.w) AS s',
    'MATCH (a:Q)-[e]->(b) RETURN b.k AS k, avg(e.x) AS m',
    'MATCH (a)-[e]->(b) WHERE e.w IS NOT NULL RETURN e.x AS x, min(b.n) AS m',
  ]) {
    test(`aggregate: ${text}`, () => {
      expect(bag(text)).toStrictEqual(bag(oracleOf(text)));
      expect(ran(text, edgeAggRunsForTest)).toBe(1);
    });
  }

  test('the multi-label edge counts ONCE (a walk over the type buckets would count it twice)', () => {
    const total = [...query(g, 'MATCH (a)-[e]->(b) RETURN e.x AS x, count(*) AS c')].reduce(
      (n, r) => n + Number((r as { c: number }).c),
      0,
    );

    expect(total).toBe(100);
  });

  test('a type ALTERNATION still declines', () => {
    expect(
      ran('MATCH (a)-[e:E|F]->(b) RETURN e.x AS x, count(*) AS c', edgeKeyCountRunsForTest),
    ).toBe(0);
  });
});
