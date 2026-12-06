import { describe, expect, test } from 'bun:test';

/**
 * Item 3403: `count(DISTINCT <far>)` over a one-hop edge-filtered pattern is answered as the MIRRORED pattern's
 * `count(DISTINCT <start>)` by item 3192 / 3337's edge-exists rung. ORACLE: the general path, through a read path
 * variable (`path_length(p) > 0`; an unread one is dropped, item 3398).
 */
import { Graph } from '@lenke/core';

import { compileLinear } from './executor/rewrites.js';
import { query } from './index.js';
import { parse } from './parser.js';

const linear = (text: string) => {
  const parsed = parse(text) as never as { parts: readonly unknown[] };

  return compileLinear(parsed.parts[0] as never);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 2 ? { n: i } : { n: i, k: i % 4 },
    });
  }

  let e = 0;

  for (let i = 0; i < 26; i += 1) {
    for (const to of [(i * 3 + 1) % 30, (i * 7 + 2) % 30, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 4 === 0 ? 'F' : 'E'],
        properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : e % 5 },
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
  'MATCH (a)-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c',
  'MATCH (a)-[e:E WHERE e.w IS NULL]->(b) RETURN count(DISTINCT b) AS c',
  'MATCH (a:Q)-[e:E]->(b) WHERE e.w > 1 RETURN count(DISTINCT b) AS c',
  'MATCH (a)<-[e:E]-(b:Q) WHERE e.w <> 3 RETURN count(DISTINCT b) AS c',
  'MATCH (a)-[e:E]->(b) WHERE a.k = 1 RETURN count(DISTINCT b) AS c',
];

describe('count(DISTINCT far) over a one-hop edge filter, mirrored (item 3403)', () => {
  for (const text of CASES) {
    test(text, () => {
      const slot = linear(text).chainFoldLevels;

      expect(slot).not.toBeNull();
      expect(slot?.(g, {})).toEqual(query(g, oracleOf(text)));
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    });
  }

  test('declines what the mirrored rung declines, and still answers', () => {
    for (const text of [
      // A far node with inline properties is the mirrored START's; it has no rung here.
      'MATCH (a {k: 1})-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c',
      // count(DISTINCT a) keeps its own (unmirrored) route, and an aggregate over the far's property is not this shape.
      'MATCH (a)-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b.k) AS c',
    ]) {
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    }
  });

  test('not vacuous: the filter changes the far count', () => {
    expect(
      query(g, 'MATCH (a)-[e:E]->(b) WHERE e.w < 2 RETURN count(DISTINCT b) AS c'),
    ).not.toEqual(query(g, 'MATCH (a)-[e:E]->(b) RETURN count(DISTINCT b) AS c'));
  });
});
