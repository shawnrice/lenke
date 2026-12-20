import { describe, expect, test } from 'bun:test';

/**
 * Item 3581: the edge page (`detectEdgePage`) sorts by an UNPROJECTED property of its relationship
 * (`RETURN element_id(e) ORDER BY e.w`), through `elementPropSorts`' hidden key (item 3111) read off the walked edge,
 * and slices its ranked winners itself. ORACLE: the same query through `WITH a, e, b, abs(1) AS one` (the general path),
 * judged by `validPage` (the 2026-11-22 tie contract). The fixture has heavy ties, null and missing keys, a second type
 * and a start label.
 */
import { Graph } from '@lenke/core';

import { edgePageRunsForTest } from '../../executor/paging/edge-page.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 24; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
}

for (let e = 0; e < 120; e += 1) {
  const i = e % 24;
  const props: Record<string, unknown> = { x: e % 5 };

  if (e % 11 === 4) {
    props.w = null;
  } else if (e % 13 !== 6) {
    props.w = (e * 7) % 4;
  }

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${(i * 7 + 1 + Math.floor(e / 24)) % 24}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: props,
  });
}

const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, e, b, abs(1) AS one RETURN ');

describe('the edge page sorts by an unprojected relationship property (item 3581)', () => {
  for (const text of [
    'MATCH (a)-[e:E]->(b) RETURN element_id(e) AS i ORDER BY e.w DESC LIMIT 5',
    'MATCH (a)-[e:E]->(b) RETURN e.w AS w ORDER BY e.x LIMIT 7',
    'MATCH (a)-[e:E]->(b) RETURN element_id(e) AS i ORDER BY e.x DESC, e.w SKIP 4 LIMIT 6',
    'MATCH (a)-[e:E]->(b) RETURN e.x AS x ORDER BY e.w, x DESC LIMIT 9',
    'MATCH (a:Q)-[e:E]->(b) RETURN element_id(e) AS i ORDER BY e.w DESC LIMIT 4',
    'MATCH (a)<-[e:E]-(b) RETURN e.w AS w ORDER BY e.x DESC SKIP 2 LIMIT 3',
  ]) {
    test(text, () => {
      const before = edgePageRunsForTest();

      expect(validPage((q) => [...query(g, q)], text, oracleOf(text))).toBe('ok');
      expect(edgePageRunsForTest()).toBe(before + 1);
    });
  }
});
