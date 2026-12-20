import { describe, expect, test } from 'bun:test';

/**
 * Item 3578: item 3538's edge page (`detectEdgePage`) admits a simple START label, walking the label's vertices and
 * each one's typed bucket in the general path's order. ORACLE: the same query through `WITH a, e, b, abs(1) AS one`
 * (the general path), compared ORDERED as JSON, since the page's tie-break among equal sort keys decides WHICH rows
 * are kept. The fixture has heavy key ties, a stored null and a missing key, a self-loop, a two-label edge, a label
 * nobody carries, and a label every vertex carries (vacuous).
 */
import { Graph } from '@lenke/core';

import { edgePageRunsForTest } from '../../executor/paging/edge-page.js';
import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
}

for (let e = 0; e < 140; e += 1) {
  const i = e % 30;
  const props: Record<string, unknown> = { x: e % 4 };

  if (e % 11 === 4) {
    props.w = null;
  } else if (e % 13 !== 6) {
    props.w = (e * 5) % 3;
  }

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${e % 10 === 0 ? i : (i * 7 + 1 + Math.floor(e / 30)) % 30}`)!,
    labels: e === 17 ? ['E', 'F'] : [e % 4 === 0 ? 'F' : 'E'],
    properties: props,
  });
}

const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, e, b, abs(1) AS one RETURN ');
const run = (text: string): string => {
  try {
    return JSON.stringify([...query(g, text)]);
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

describe('the edge page takes a start label (item 3578)', () => {
  for (const text of [
    'MATCH (a:Q)-[e:E]->(b) RETURN e.w AS w ORDER BY w DESC LIMIT 3',
    'MATCH (a:Q)-[e:E]->(b) RETURN e.w AS w ORDER BY w LIMIT 5',
    'MATCH (a:Q)<-[e:E]-(b) RETURN e.w AS w, e.x AS x ORDER BY w DESC, x LIMIT 7',
    'MATCH (a:Q)-[e:E]->(b) RETURN e.x AS x, e.w AS w ORDER BY x DESC SKIP 2 LIMIT 6',
    'MATCH (a:P)-[e:E]->(b) RETURN e.w AS w ORDER BY w DESC LIMIT 4',
    'MATCH (a:NONE)-[e:E]->(b) RETURN e.w AS w ORDER BY w LIMIT 3',
  ]) {
    test(text, () => {
      const before = edgePageRunsForTest();

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(edgePageRunsForTest()).toBe(before + 1);
    });
  }

  test('not vacuous: the label changes the page', () => {
    expect(
      run('MATCH (a:Q)-[e:E]->(b) RETURN e.x AS x, e.w AS w ORDER BY x DESC LIMIT 20'),
    ).not.toBe(run('MATCH (a)-[e:E]->(b) RETURN e.x AS x, e.w AS w ORDER BY x DESC LIMIT 20'));
  });

  test('still declines: a far label, a label expression', () => {
    for (const text of [
      'MATCH (a)-[e:E]->(b:Q) RETURN e.w AS w ORDER BY w LIMIT 3',
      'MATCH (a:Q|P)-[e:E]->(b) RETURN e.w AS w ORDER BY w LIMIT 3',
    ]) {
      const before = edgePageRunsForTest();

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(edgePageRunsForTest()).toBe(before);
    }
  });
});
