import { describe, expect, test } from 'bun:test';

/**
 * Item 3574: `detectEdgeKeyGroupedCount` answers the ONE-column `RETURN DISTINCT <edge key>` (no aggregate) as its
 * grouping with the count dropped. ORACLE: the same query through `WITH a, e, b, abs(1) AS one` (the general path),
 * compared as a multiset with `-0` and `NaN` written distinguishably, or as the raised message. The fixture's edge key
 * holds `0` and `-0`, `NaN`, a stored null, a missing key, integers and their float twins, strings and a list, so any
 * disagreement between DISTINCT's equality and the grouping's would show. A self-loop, a multi-label edge and labelled
 * ends cover the walk.
 */
import { Graph } from '@lenke/core';

import { edgeKeyCountRunsForTest } from '../../executor/aggregate/edge-key-grouped.js';
import { query } from '../../index.js';

const VALUES: readonly unknown[] = [0, -0, Number.NaN, null, 3, 3.5, 'a', 'b', [1, 2], 7];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let e = 0; e < 110; e += 1) {
    const i = e % 24;
    const props: Record<string, unknown> = { x: e % 5 };

    if (e % 13 !== 6) {
      props.w = VALUES[e % VALUES.length];
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${e % 10 === 0 ? i : (i * 7 + 1 + Math.floor(e / 24)) % 24}`)!,
      labels: e === 17 ? ['E', 'F'] : [e % 4 === 0 ? 'F' : 'E'],
      properties: props,
    });
  }

  return g;
};

const g = build();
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

describe('RETURN DISTINCT of an edge key rides the relationship-keyed grouping (item 3574)', () => {
  for (const text of [
    'MATCH (a)-[e:E]->(b) RETURN DISTINCT e.w AS w',
    'MATCH (a:Q)-[e:E]->(b) RETURN DISTINCT e.w AS w',
    'MATCH (a)-[e:E]->(b:Q) RETURN DISTINCT e.w AS w',
    'MATCH (a)<-[e:E]-(b) RETURN DISTINCT e.w AS w',
    'MATCH (a)-[e]->(b) RETURN DISTINCT e.w AS w',
    'MATCH (a)-[e:E]->(b) WHERE e.x > 1 RETURN DISTINCT e.w AS w',
    'MATCH (a)-[e:E]->(b) RETURN DISTINCT e.x + 1 AS w',
    // A page is served through item 3541's `groupedSortedOrPaged` wrapper over this rung.
    'MATCH (a)-[e:E]->(b) RETURN DISTINCT e.x AS w ORDER BY w DESC LIMIT 2',
  ]) {
    test(text, () => {
      const before = edgeKeyCountRunsForTest();

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(edgeKeyCountRunsForTest()).toBe(before + 1);
    });
  }

  test('not vacuous: DISTINCT collapses the duplicates, keeping one null, one NaN, and 0 and -0 as the general path does', () => {
    const rows = run('MATCH (a)-[e:E]->(b) RETURN DISTINCT e.w AS w');

    expect(JSON.parse(rows).length).toBeLessThan(VALUES.length + 1);
    expect(rows).toContain('null');
    expect(rows).toContain('NaN');
  });

  test('still declines: two DISTINCT columns', () => {
    for (const text of ['MATCH (a)-[e:E]->(b) RETURN DISTINCT e.w AS w, e.x AS x']) {
      const before = edgeKeyCountRunsForTest();

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(edgeKeyCountRunsForTest()).toBe(before);
    }
  });
});
