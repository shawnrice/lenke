import { describe, expect, test } from 'bun:test';

/**
 * Item 3575: `MATCH (a)-[e:T]-(b) RETURN <sum|avg|min|max|count>(e.k)` from one pass over the type's edges at
 * multiplicity 2 (1 on a self-loop). ORACLE: the same query through `WITH a, e, b, abs(1) AS one` (the general path),
 * compared as JSON, or as the raised message. Fixtures: integers with self-loops, nulls, missing keys, negatives and a
 * two-label edge (answered here); and graphs whose values decline at run time — a float, a `-0`, a string — plus an
 * empty type (each must still agree, through the general path).
 */
import { Graph } from '@lenke/core';

import { undirectedAggRunsForTest } from '../../executor/aggregate/undirected-edge-aggregate.js';
import { query } from '../../index.js';

const build = (valueOf: (e: number) => unknown): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let e = 0; e < 90; e += 1) {
    const i = e % 20;
    const v = valueOf(e);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${e % 9 === 0 ? i : (i * 7 + 1 + Math.floor(e / 20)) % 20}`)!,
      labels: e === 17 ? ['E', 'F'] : [e % 4 === 0 ? 'F' : 'E'],
      properties: v === undefined ? {} : { w: v },
    });
  }

  return g;
};

const integers = (e: number): unknown => {
  if (e % 13 === 6) {
    return undefined;
  }

  return e % 11 === 4 ? null : ((e * 5) % 9) - 3;
};
// The WITH carries the variables the pattern binds: `(a)-[e]-(a)` binds no `b`.
const oracleOf = (text: string): string =>
  text.replace(
    ' RETURN ',
    text.includes('-(a) ')
      ? ' WITH a, e, abs(1) AS one RETURN '
      : ' WITH a, e, b, abs(1) AS one RETURN ',
  );
const run = (g: Graph, text: string): string => {
  try {
    return JSON.stringify([...query(g, text)]);
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

describe('an undirected one-hop edge aggregate from one pass (item 3575)', () => {
  const g = build(integers);

  for (const agg of ['sum', 'avg', 'min', 'max', 'count']) {
    test(`${agg}(e.w)`, () => {
      const text = `MATCH (a)-[e:E]-(b) RETURN ${agg}(e.w) AS r`;
      const before = undirectedAggRunsForTest();

      expect(run(g, text)).toBe(run(g, oracleOf(text)));
      expect(undirectedAggRunsForTest()).toBe(before + 1);
    });
  }

  test('not vacuous: the undirected sum is not the directed one doubled, because a self-loop counts once', () => {
    const [{ r: undirected }] = [...query(g, 'MATCH (a)-[e:E]-(b) RETURN sum(e.w) AS r')] as {
      r: number;
    }[];
    const [{ r: directed }] = [...query(g, 'MATCH (a)-[e:E]->(b) RETURN sum(e.w) AS r')] as {
      r: number;
    }[];

    expect(undirected).not.toBe(2 * directed);
  });

  for (const [name, valueOf] of [
    ['a float', (e: number) => (e === 30 ? 1.5 : integers(e))],
    ['a -0', (e: number) => (e === 30 ? -0 : integers(e))],
    ['a string', (e: number) => (e === 30 ? 'x' : integers(e))],
  ] as const) {
    test(`declines at run time on ${name}, and the answer still agrees`, () => {
      const graph = build(valueOf);
      const text = 'MATCH (a)-[e:E]-(b) RETURN sum(e.w) AS r';
      const before = undirectedAggRunsForTest();

      expect(run(graph, text)).toBe(run(graph, oracleOf(text)));
      expect(undirectedAggRunsForTest()).toBe(before);
    });
  }

  test('declines: an empty type, a repeated end variable, a labelled end, a WHERE, a DISTINCT argument', () => {
    for (const text of [
      'MATCH (a)-[e:NONE]-(b) RETURN sum(e.w) AS r',
      'MATCH (a)-[e:E]-(a) RETURN sum(e.w) AS r',
      'MATCH (a:Q)-[e:E]-(b) RETURN sum(e.w) AS r',
      'MATCH (a)-[e:E]-(b) WHERE e.w > 0 RETURN sum(e.w) AS r',
      'MATCH (a)-[e:E]-(b) RETURN sum(DISTINCT e.w) AS r',
    ]) {
      const before = undirectedAggRunsForTest();

      expect(`${text} ${run(g, text)}`).toBe(`${text} ${run(g, oracleOf(text))}`);
      expect(`${text} ${undirectedAggRunsForTest() - before}`).toBe(`${text} 0`);
    }
  });
});
