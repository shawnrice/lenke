import { describe, expect, test } from 'bun:test';

/**
 * Item 3401: the one-hop tally takes a clause `WHERE` BESIDE an inline relationship `WHERE` (item 633 declined the pair):
 * start-only conjuncts gate the near end per vertex, relationship-only conjuncts join the inline `WHERE` per edge, any
 * other conjunct still declines. ORACLE: the general path, through a PATH VARIABLE that is read (`path_length(p) > 0`;
 * an unread one is dropped, item 3398).
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const linear = (text: string) => {
  const parsed = parse(text) as never as { parts: readonly unknown[] };

  return compileLinear(parsed.parts[0] as never);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < 30; i += 1) {
    for (const to of [(i * 3 + 1) % 30, (i * 7 + 2) % 30, i % 4 === 0 ? i : (i + 5) % 30]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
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
  'MATCH (a:Q) -[e:E WHERE e.w = 3]->(b) WHERE a.k < 2 RETURN count(*) AS c',
  'MATCH (a:P WHERE a.k < 3)-[e:E WHERE e.w > 0]->(b) RETURN count(*) AS c',
  'MATCH (a:P)-[e:E WHERE e.w IS NOT NULL]->(b) WHERE e.w < 4 RETURN count(*) AS c',
  'MATCH (a)<-[e:E WHERE e.w <> 1]-(b) WHERE a.n > 5 AND e.w IS NOT NULL AND a.k IS NULL RETURN count(*) AS c',
];

describe('a clause WHERE beside an inline relationship WHERE in the one-hop count (item 3401)', () => {
  for (const text of CASES) {
    test(text, () => {
      const slot = linear(text).countShortcut;

      expect(slot).not.toBeNull();
      expect(slot?.(g, {})).toEqual(query(g, oracleOf(text)));
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    });
  }

  test('a conjunct over the FAR node, or over two variables, still declines and answers', () => {
    for (const text of [
      'MATCH (a:P)-[e:E WHERE e.w = 1]->(b) WHERE b.k = 2 RETURN count(*) AS c',
      'MATCH (a:P)-[e:E WHERE e.w = 1]->(b) WHERE a.k < e.w RETURN count(*) AS c',
    ]) {
      expect(`${text} ${linear(text).countShortcut === null}`).toBe(`${text} true`);
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    }
  });

  test('not vacuous: the start conjunct and the relationship conjunct each change the count', () => {
    const count = (text: string): unknown => query(g, text)[0].c;
    const base = count('MATCH (a:P)-[e:E WHERE e.w > 0]->(b) RETURN count(*) AS c');

    expect(
      count('MATCH (a:P)-[e:E WHERE e.w > 0]->(b) WHERE a.k < 2 RETURN count(*) AS c'),
    ).not.toEqual(base);
    expect(
      count('MATCH (a:P)-[e:E WHERE e.w > 0]->(b) WHERE e.w < 3 RETURN count(*) AS c'),
    ).not.toEqual(base);
  });
});
