import { describe, expect, test } from 'bun:test';

/**
 * Item 3422: item 2973's chain aggregate over a NON-last relationship, each kept edge weighted by (walks reaching its
 * source) x (walks leaving its far end). ORACLE: the general path through a READ path variable (item 3398). Values
 * are small integers, so float aggregates are exact on both paths.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  let e = 0;

  for (let i = 0; i < 30; i += 1) {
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
const slot = (text: string) => {
  const [part] = (parse(text) as never as { parts: readonly never[] }).parts;

  return compileLinear(part).chainFoldLevels;
};
const oracleOf = (text: string): string => {
  const [head, tail] = text.split(' RETURN ');
  const where = head.includes(') WHERE ') ? ' AND path_length(p) > 0' : ' WHERE path_length(p) > 0';

  return `${head.replace('MATCH ', 'MATCH p = ')}${where} RETURN ${tail}`;
};

const CASES = [
  'MATCH (a:Q)-[r:E]->(b)-[s:E]->(c) RETURN sum(r.w) AS t',
  'MATCH (a:P)-[r:E]->(b)-[s:F]->(c:Q) RETURN max(r.w) AS t',
  'MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE s.w = 1 RETURN count(r.w) AS t',
  // A far LABEL on the later segment changes the walk counts a sum weights by.
  'MATCH (a)-[r:E]->(b)-[s:E]->(c:Q) RETURN sum(r.w) AS t',
  'MATCH (a:Q)<-[r:E]-(b)-[s:E]->(c) WHERE r.w > 0 RETURN avg(r.w) AS t',
  // The MIDDLE relationship of three, with a filter on the last.
  'MATCH (a:Q)-[r:E]->(b)-[m:E]->(c)-[s:E]->(d) WHERE s.w <> 2 RETURN sum(m.w) AS t',
  'MATCH (a:Q)-[r:E]->(b)-[m:E]->(c)-[s:E]->(d) RETURN min(r.w) AS t',
  // Item 3442: TWO unfiltered segments after the aggregated one, so the suffix carries weights other than 1 (`min`
  // above sees only non-zero); one inbound, one with a far label.
  'MATCH (a:Q)-[r:E]->(b)-[m:E]->(c:P)-[s:F]->(d) RETURN sum(r.w) AS t',
  'MATCH (a)-[r:E]->(b)<-[m:E]-(c)-[s:E]->(d:Q) RETURN count(r.w) AS t',
];

describe('the chain aggregate over a non-last relationship (item 3422)', () => {
  for (const text of CASES) {
    test(text, () => {
      const fn = slot(text);

      expect(fn).not.toBeNull();
      expect(fn!(g, {})).toEqual(query(g, oracleOf(text)));
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    });
  }

  test("not vacuous: the later segment's filter changes the first relationship's sum", () => {
    expect(
      query(g, 'MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE s.w = 1 RETURN sum(r.w) AS t'),
    ).not.toEqual(query(g, 'MATCH (a)-[r:E]->(b)-[s:E]->(c) RETURN sum(r.w) AS t'));
  });
});
