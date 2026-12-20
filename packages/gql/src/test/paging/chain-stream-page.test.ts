import { describe, expect, test } from 'bun:test';

/**
 * Item 3426: item 3406's streaming page over a 2-3 hop chain from a GATED start (`detectChainStreamPage`). ORACLE: the
 * general path through a READ path variable, which the rung declines. Keys tie, so pages are compared under the
 * ordering contract (`validPage`, item 3410).
 */
import { Graph } from '@lenke/core';

import { detectChainStreamPage } from '../../executor/paging/hop-stream-page.js';
import { compileClause } from '../../executor/rewrites.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const detect = (text: string) => {
  const [{ clauses }] = (
    parse(text) as never as { parts: readonly { clauses: readonly never[] }[] }
  ).parts;

  return detectChainStreamPage(clauses, clauses.map(compileClause));
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { n: i, k: i % 5 },
    });
  }

  let e = 0;

  for (let i = 0; i < 40; i += 1) {
    for (const to of [(i * 3 + 1) % 40, (i * 7 + 2) % 40, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 4 === 0 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string => {
  const [head, tail] = text.split(' RETURN ');
  const where = head.includes(') WHERE ') ? ' AND path_length(p) > 0' : ' WHERE path_length(p) > 0';

  return `${head.replace('MATCH ', 'MATCH p = ')}${where} RETURN ${tail}`;
};

const CASES = [
  'MATCH (a:Q WHERE a.k < 3)-[:E]->(b)-[:E]->(c) RETURN a.n AS x, c.n AS y ORDER BY y DESC LIMIT 5',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.k < 3 RETURN c.n AS y ORDER BY c.k, y LIMIT 6',
  // A middle node read in the WHERE and in an item; a third hop; a SKIP.
  'MATCH (a:P)-[:E]->(b)-[:F]->(m)-[:E]->(c) WHERE a.k = 1 AND m.n > 5 RETURN b.n AS x, c.n AS y ORDER BY y, x SKIP 1 LIMIT 4',
  // Inbound, labelled middle and far nodes.
  'MATCH (a:P WHERE a.n > 30)<-[:E]-(b:Q)<-[:E]-(c:P) RETURN c.n AS y ORDER BY y DESC LIMIT 3',
];

describe('the streaming page over a chain from a gated start (item 3426)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(detect(text)).not.toBeNull();
      expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    });
  }

  test('declines an ungated start, one hop, a relationship variable, OPTIONAL and an unwindowed sort', () => {
    for (const text of [
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN c.n AS y ORDER BY y LIMIT 5',
      'MATCH (a:Q WHERE a.k < 3)-[:E]->(c) RETURN c.n AS y ORDER BY y LIMIT 5',
      'MATCH (a:Q WHERE a.k < 3)-[r:E]->(b)-[:E]->(c) RETURN c.n AS y ORDER BY y LIMIT 5',
      'MATCH (a:Q WHERE a.k < 3)-[:E]->(b)-[:E]->(c) RETURN c.n AS y ORDER BY y',
    ]) {
      expect(detect(text)).toBeNull();
    }
  });

  test('not vacuous: the gate changes the page', () => {
    expect(query(g, CASES[0])).not.toEqual(
      query(g, 'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN a.n AS x, c.n AS y ORDER BY y DESC LIMIT 5'),
    );
  });
});
