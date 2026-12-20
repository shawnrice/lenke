import { describe, expect, test } from 'bun:test';

/**
 * Item 3576: the relationship-keyed grouped count (`detectEdgeKeyGroupedCount`) takes an UNDIRECTED hop between
 * unlabelled ends, counting each edge twice and a self-loop once (the engine's undirected rows, item 3539). ORACLE: the
 * same query through `WITH a, e, b, abs(1) AS one` (the general path), compared as a multiset. The fixture has
 * self-loops, a stored null and missing keys, a two-label edge and a second type. The end-keyed aggregate
 * (`detectEndKeyedEdgeAggregate`) must keep DECLINING an undirected hop, whose end it would pick a side for.
 */
import { Graph } from '@lenke/core';

import {
  edgeAggRunsForTest,
  edgeKeyCountRunsForTest,
} from '../../executor/aggregate/edge-key-grouped.js';
import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 20; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i % 4 } });
}

for (let e = 0; e < 90; e += 1) {
  const i = e % 20;
  const props: Record<string, unknown> = { x: e % 3 };

  if (e % 11 === 4) {
    props.w = null;
  } else if (e % 13 !== 6) {
    props.w = (e * 5) % 7;
  }

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${e % 9 === 0 ? i : (i * 7 + 1 + Math.floor(e / 20)) % 20}`)!,
    labels: e === 17 ? ['E', 'F'] : [e % 4 === 0 ? 'F' : 'E'],
    properties: props,
  });
}

const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, e, b, abs(1) AS one RETURN ');
const run = (text: string): string => {
  try {
    return JSON.stringify([...query(g, text)].map((r) => JSON.stringify(r)).sort());
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

describe('an undirected relationship-keyed grouped count (item 3576)', () => {
  for (const text of [
    'MATCH (a)-[e:E]-(b) RETURN e.w AS w, count(*) AS c',
    'MATCH (a)-[e]-(b) RETURN e.w AS w, count(*) AS c',
    'MATCH (a)-[e:E]-(b) WHERE e.x > 0 RETURN e.w AS w, count(*) AS c',
    'MATCH (a)-[e:E]-(b) RETURN DISTINCT e.w AS w',
  ]) {
    test(text, () => {
      const before = edgeKeyCountRunsForTest();

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(edgeKeyCountRunsForTest()).toBe(before + 1);
    });
  }

  test('not vacuous: the undirected counts are not the directed ones doubled, because a self-loop counts once', () => {
    expect(run('MATCH (a)-[e:E]-(b) RETURN e.w AS w, count(*) AS c')).not.toBe(
      run('MATCH (a)-[e:E]->(b) WITH e.w AS w, count(*) AS c RETURN w, c * 2 AS c'),
    );
  });

  test('declines: a labelled end; and the end-keyed aggregate refuses an undirected hop', () => {
    for (const text of [
      'MATCH (a:Q)-[e:E]-(b) RETURN e.w AS w, count(*) AS c',
      'MATCH (a)-[e:E]-(b:Q) RETURN e.w AS w, count(*) AS c',
    ]) {
      const before = edgeKeyCountRunsForTest();

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(edgeKeyCountRunsForTest()).toBe(before);
    }

    const text = 'MATCH (a)-[e:E]-(b) RETURN a.n AS k, sum(e.w) AS s';
    const before = edgeAggRunsForTest();

    expect(run(text)).toBe(run(oracleOf(text)));
    expect(edgeAggRunsForTest()).toBe(before);
  });
});
