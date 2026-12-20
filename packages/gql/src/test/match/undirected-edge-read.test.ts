import { describe, expect, test } from 'bun:test';

/**
 * Item 3538: a TS WRONG ANSWER. An undirected one-hop (`-[e:T]-`) whose projection READ the edge went to
 * `undirectedHopWalk`, which never binds the edge: only a carried rel predicate declined there, so
 * `MATCH ()-[e:E]-() RETURN e.n` returned a null per row, sorted or not, while the untyped spelling answered.
 * ORACLE: the same query through a `WITH e, a, b, abs(1) AS one` (the general path), compared as a multiset, or by
 * `validPage` for a page. The fixture has SELF-LOOPS (one row each, undirected).
 */
import { Graph } from '@lenke/core';

import { relBoundRunsForTest } from '../../executor/match/undirected-rel-pass.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 12; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let e = 0; e < 30; e += 1) {
    const i = e % 12;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${e % 7 === 0 ? i : (i * 5 + 1 + Math.floor(e / 12)) % 12}`)!,
      labels: [e % 4 === 0 ? 'F' : 'E'],
      properties: { n: e * 10, w: e % 3 },
    });
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string => {
  const vars = text.includes('(a') ? 'e, a, b' : 'e';

  return text.replace(' RETURN ', ` WITH ${vars}, abs(1) AS one RETURN `);
};
const bag = (text: string): string[] => [...query(g, text)].map((r) => JSON.stringify(r)).sort();

describe('an undirected hop that reads its edge binds it (item 3538)', () => {
  for (const text of [
    'MATCH ()-[e:E]-() RETURN e.n AS n',
    'MATCH (a)-[e:E]-(b) RETURN a.n AS a, e.n AS n, b.n AS b',
    'MATCH (a:Q)-[e:E]-(b) RETURN e.n AS n, b.n AS b',
    'MATCH ()-[e:F]-() RETURN e.w AS w, e.n AS n',
    'MATCH (a)-[e:E]-(b) WHERE a.n < b.n RETURN e.n AS n',
    // Item 3539: a labelled far end, a far predicate, and a vacuous start label.
    'MATCH (a)-[e:E]-(b:Q) RETURN e.n AS n, b.n AS b',
    'MATCH (a)-[e:E]-(b {n: 3}) RETURN e.n AS n',
    'MATCH (a:P)-[e:E]-(b) RETURN a.n AS a, e.w AS w',
  ]) {
    test(text, () => {
      const got = bag(text);

      expect(got).toStrictEqual(bag(oracleOf(text)));
      expect(got.some((r) => r.includes('null'))).toBe(false);
    });
  }

  for (const text of [
    'MATCH ()-[e:E]-() RETURN e.n AS n ORDER BY n DESC LIMIT 5',
    'MATCH ()-[e:E]-() RETURN e.n AS n ORDER BY n',
    'MATCH (a)-[e:E]-(b) RETURN e.w AS w, b.n AS b ORDER BY w DESC, b LIMIT 9',
  ]) {
    test(text, () => {
      expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    });
  }

  test('THE ROUTE (item 3539): free ends take the rel-bound pass; a filtering label or a predicate does not', () => {
    const runs = (text: string): number => {
      const before = relBoundRunsForTest();

      expect([...query(g, text)].length).toBeGreaterThan(0);

      return relBoundRunsForTest() - before;
    };

    expect(runs('MATCH ()-[e:E]-() RETURN e.n AS n')).toBe(1);
    expect(runs('MATCH (a:P)-[e:E]-(b) RETURN a.n AS a, e.w AS w')).toBe(1);
    expect(runs('MATCH (a)-[e:E]-(b:Q) RETURN e.n AS n')).toBe(0);
    expect(runs('MATCH (a)-[e:E]-(b {n: 3}) RETURN e.n AS n')).toBe(0);
    expect(runs('MATCH ()-[e:E]-() WHERE e.w > 0 RETURN e.n AS n')).toBe(0);
  });
});
