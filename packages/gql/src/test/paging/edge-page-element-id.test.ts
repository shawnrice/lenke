import { describe, expect, test } from 'bun:test';

/**
 * Item 3580: the edge page (`detectEdgePage`) admits `element_id(<the relationship variable>)` among its projected
 * items: the page projects only its winners, so an item that could RAISE must decline, and this one cannot (the pattern
 * binds the variable to an edge). ORACLE: the same query through `WITH a, e, b, abs(1) AS one` (the general path),
 * judged by `validPage` (the 2026-11-22 contract: which tied rows a `LIMIT` keeps is the walk's, and this page walks the
 * type's bucket where the general path walks starts). A projected item that CAN raise (`e.w + 1` over a string) must still decline and still
 * raise as the general path does.
 */
import { Graph } from '@lenke/core';

import { edgePageRunsForTest } from '../../executor/paging/edge-page.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';

const build = (stringAt: number | undefined): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
  }

  for (let e = 0; e < 80; e += 1) {
    const i = e % 20;
    const props: Record<string, unknown> = { x: e % 3 };

    if (e === stringAt) {
      props.w = 'text';
    } else if (e % 11 !== 4) {
      props.w = (e * 5) % 4;
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + 1 + Math.floor(e / 20)) % 20}`)!,
      labels: [e % 4 === 0 ? 'F' : 'E'],
      properties: props,
    });
  }

  return g;
};

const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, e, b, abs(1) AS one RETURN ');
const run = (g: Graph, text: string): string => {
  try {
    return JSON.stringify([...query(g, text)]);
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

describe('the edge page projects element_id(e) (item 3580)', () => {
  const g = build(undefined);

  for (const text of [
    'MATCH (a)-[e:E]->(b) RETURN element_id(e) AS i, e.w AS w ORDER BY w DESC LIMIT 5',
    'MATCH (a)-[e:E]->(b) RETURN e.w AS w, element_id(e) AS i ORDER BY w, i LIMIT 9',
    'MATCH (a)<-[e:E]-(b) RETURN element_id(e) AS i, e.x AS x ORDER BY x DESC SKIP 3 LIMIT 4',
  ]) {
    test(text, () => {
      const before = edgePageRunsForTest();

      expect(validPage((q) => [...query(g, q)], text, oracleOf(text))).toBe('ok');
      expect(edgePageRunsForTest()).toBe(before + 1);
    });
  }

  test('declines: element_id of another variable, and an item that can raise (which still raises)', () => {
    const raising = build(37);

    for (const [graph, text] of [
      [g, 'MATCH (a)-[e:E]->(b) RETURN element_id(a) AS i, e.w AS w ORDER BY w LIMIT 3'],
      [raising, 'MATCH (a)-[e:E]->(b) RETURN e.w + 1 AS v, e.x AS x ORDER BY x LIMIT 3'],
    ] as const) {
      const before = edgePageRunsForTest();

      expect(run(graph, text)).toBe(run(graph, oracleOf(text)));
      expect(edgePageRunsForTest()).toBe(before);
    }
  });
});
