import { describe, expect, test } from 'bun:test';

/**
 * Item 3582: `MATCH (a)-[r:T]->(b) RETURN DISTINCT <x(r)>, <y(r)>` from one pass over the edges, deduplicated under the
 * general path's own two-column DISTINCT equality (`addTwoColumnKey`). ORACLE: the same query through
 * `WITH a, e, b, abs(1) AS one` (the general path), compared as a multiset with `-0` and `NaN` written
 * distinguishably. The fixture's edge values hold `0` and `-0`, `NaN`, a stored null, a missing key, a list and
 * strings in BOTH columns, so any disagreement in pair equality would show.
 */
import { Graph } from '@lenke/core';

import { edgeDistinct2RunsForTest } from '../../executor/aggregate/edge-key-grouped.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';

const VALUES: readonly unknown[] = [0, -0, Number.NaN, null, 3, 'a', [1, 2], 7];

const g = new Graph();

for (let i = 0; i < 20; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
}

for (let e = 0; e < 140; e += 1) {
  const i = e % 20;
  const props: Record<string, unknown> = { x: VALUES[(e * 3) % VALUES.length] };

  if (e % 13 !== 6) {
    props.w = VALUES[e % VALUES.length];
  }

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${i}`)!,
    to: g.getVertexById(`v${e % 9 === 0 ? i : (i * 7 + 1 + Math.floor(e / 20)) % 20}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: props,
  });
}

const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, e, b, abs(1) AS one RETURN ');
const encode = (_k: string, v: unknown): unknown => {
  if (typeof v === 'number' && Number.isNaN(v)) {
    return 'NaN';
  }

  return Object.is(v, -0) ? '-0' : v;
};
const run = (text: string): string => {
  try {
    return JSON.stringify([...query(g, text)].map((r) => JSON.stringify(r, encode)).sort());
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

describe('a two-column DISTINCT over the relationship (item 3582)', () => {
  for (const text of [
    'MATCH (a)-[e:E]->(b) RETURN DISTINCT e.w AS w, e.x AS x',
    'MATCH (a)-[e:E]->(b) RETURN DISTINCT e.w AS w, e.w IS NULL AS n',
    'MATCH (a:Q)-[e:E]->(b) RETURN DISTINCT e.x AS x, e.w AS w',
    'MATCH (a)<-[e:E]-(b:Q) RETURN DISTINCT e.w AS w, e.x AS x',
    'MATCH (a)-[e:E]-(b) RETURN DISTINCT e.w AS w, e.x AS x',
    'MATCH (a)-[e]->(b) RETURN DISTINCT e.w AS w, e.x AS x',
    'MATCH (a)-[e:E]->(b) WHERE e.x = 3 RETURN DISTINCT e.w AS w, e.x AS x',
  ]) {
    test(text, () => {
      const before = edgeDistinct2RunsForTest();

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(edgeDistinct2RunsForTest()).toBe(before + 1);
    });
  }

  test('a page rides it through groupedSortedOrPaged', () => {
    const text = 'MATCH (a)-[e:E]->(b) RETURN DISTINCT e.w AS w, e.x AS x ORDER BY x LIMIT 4';
    const before = edgeDistinct2RunsForTest();

    expect(validPage((q) => [...query(g, q)], text, oracleOf(text))).toBe('ok');
    expect(edgeDistinct2RunsForTest()).toBe(before + 1);
  });

  test('declines: three columns, an aggregate, an end read', () => {
    for (const text of [
      'MATCH (a)-[e:E]->(b) RETURN DISTINCT e.w AS w, e.x AS x, e.w AS y',
      'MATCH (a)-[e:E]->(b) RETURN DISTINCT e.w AS w, count(*) AS c',
      'MATCH (a)-[e:E]->(b) RETURN DISTINCT e.w AS w, b.n AS n',
    ]) {
      const before = edgeDistinct2RunsForTest();

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(edgeDistinct2RunsForTest()).toBe(before);
    }
  });
});
