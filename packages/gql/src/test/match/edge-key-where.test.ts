import { describe, expect, test } from 'bun:test';

/**
 * Item 3542: item 2992's relationship-keyed `count(*)` (`detectEdgeKeyGroupedCount`) carries a clause `WHERE` that
 * reads ONLY the relationship, through item 3285's `optionalEdgeFilterOf`. ORACLE: the same query through a
 * `WITH a, e, b, abs(1) AS one` (the general path), compared as a multiset, or as the raised message. The fixture has
 * null and missing properties, a self-loop, a multi-label edge, and labelled ends.
 */
import { Graph } from '@lenke/core';

import {
  edgeAggRunsForTest,
  edgeKeyCountRunsForTest,
} from '../../executor/aggregate/edge-key-grouped.js';
import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let e = 0; e < 120; e += 1) {
    const i = e % 30;
    const props: Record<string, unknown> = { x: e % 7, s: `t${e % 4}` };

    if (e % 11 === 4) {
      props.w = null;
    } else if (e % 13 !== 6) {
      props.w = (e * 5) % 9;
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${e % 10 === 0 ? i : (i * 7 + 1 + Math.floor(e / 30)) % 30}`)!,
      labels: e === 17 ? ['E', 'F'] : [e % 4 === 0 ? 'F' : 'E'],
      properties: props,
    });
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, e, b, abs(1) AS one RETURN ');
const run = (graph: Graph, text: string): string => {
  try {
    return JSON.stringify([...query(graph, text)].map((r) => JSON.stringify(r)).sort());
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};
const slot = (text: string): unknown =>
  (
    compileLinear((parse(text) as never as { parts: readonly never[] }).parts[0]) as unknown as {
      chainGroupedFoldLevels: unknown;
    }
  ).chainGroupedFoldLevels;

describe('a relationship-keyed count with a relationship WHERE (item 3542)', () => {
  for (const text of [
    'MATCH (a)-[e:E]->(b) WHERE e.w > 2 RETURN e.x AS w, count(*) AS c',
    'MATCH (a)-[e:E]->(b) WHERE e.w IS NULL RETURN e.x AS w, count(*) AS c',
    'MATCH (a)-[e:E]->(b) WHERE e.s = $s RETURN count(*) AS c, e.x AS w',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w > 1 AND e.x < 5 RETURN e.x AS w, count(*) AS c',
    'MATCH (a)<-[e:F]-(b:Q) WHERE e.w <> 3 RETURN e.s AS w, count(*) AS c',
    'MATCH (a)-[e:E]->(b) WHERE NOT (e.w > 4) RETURN e.x % 3 AS w, count(*) AS c',
  ]) {
    test(text, () => {
      const got = run(g, text.replace('$s', "'t1'"));

      expect(got).toBe(run(g, oracleOf(text.replace('$s', "'t1'"))));
      expect(got.startsWith('raised')).toBe(false);
    });
  }

  test('a WHERE that RAISES raises alike (the compiled test, not the lifted one)', () => {
    const text = 'MATCH (a)-[e:E]->(b) WHERE 10 / e.x > 3 RETURN e.s AS w, count(*) AS c';

    expect(run(g, text)).toBe(run(g, oracleOf(text)));
  });

  test('THE ROUTE: taken, and declined for an end read, an id pin and an aggregate rung', () => {
    expect(slot('MATCH (a)-[e:E]->(b) WHERE e.w > 2 RETURN e.x AS w, count(*) AS c')).toBeTypeOf(
      'function',
    );
    expect(slot('MATCH (a)-[e:E]->(b) WHERE b.n > 2 RETURN e.x AS w, count(*) AS c')).toBeFalsy();
    expect(
      slot("MATCH (a)-[e:E]->(b) WHERE element_id(e) = 'e3' RETURN e.x AS w, count(*) AS c"),
    ).toBeFalsy();
    // ITEM 3544 MOVED THIS PIN: the aggregate rung now carries the WHERE too (it declined it at item 3542).
    expect(slot('MATCH (a)-[e:E]->(b) WHERE e.w > 2 RETURN e.x AS w, sum(e.w) AS c')).toBeTypeOf(
      'function',
    );
  });

  test('the declined shapes still answer like their oracles', () => {
    for (const text of [
      'MATCH (a)-[e:E]->(b) WHERE b.n > 2 RETURN e.x AS w, count(*) AS c',
      'MATCH (a)-[e:E]->(b) WHERE e.w > 2 RETURN e.x AS w, sum(e.w) AS c',
    ]) {
      expect(run(g, text)).toBe(run(g, oracleOf(text)));
    }
  });

  test('an INDEXED edge key in the WHERE leaves the query to the general path, with the same answer', () => {
    const indexed = build();

    indexed.createIndex({ on: 'edge', kind: 'hash', keys: ['w'] });

    const text = 'MATCH (a)-[e:E]->(b) WHERE e.w = 4 RETURN e.x AS w, count(*) AS c';

    const before = edgeKeyCountRunsForTest();

    expect(run(indexed, text)).toBe(run(g, text));
    // `run(g, text)` (no index) ran the rung once; the indexed graph's run did not.
    expect(edgeKeyCountRunsForTest()).toBe(before + 1);
    expect(run(indexed, text)).toBe(run(indexed, oracleOf(text)));
  });

  // Item 3544: the edge-aggregate rung (`detectEndKeyedEdgeAggregate`) carries the same WHERE, before a group opens.
  for (const text of [
    'MATCH (a)-[e:E]->(b) WHERE e.w > 2 RETURN e.x AS w, sum(e.w) AS c',
    'MATCH (a)-[e:E]->(b) WHERE e.w > 1 RETURN a.n AS k, sum(e.w) AS c',
    'MATCH (a)-[e:E]->(b) WHERE e.w > 6 RETURN b.n AS k, max(e.x) AS c',
    'MATCH (a)-[e:E]->(b) WHERE e.w IS NULL RETURN e.x AS w, sum(b.n) AS c',
    "MATCH (a:Q)-[e:E]->(b) WHERE e.s = 't2' RETURN a.n AS k, avg(e.w) AS c",
    'MATCH (a)<-[e:F]-(b:Q) WHERE e.w <> 3 RETURN e.s AS w, min(e.x) AS c',
    'MATCH (a)-[e:E]->(b) WHERE 10 / e.x > 3 RETURN a.n AS k, sum(e.w) AS c',
  ]) {
    test(`aggregate: ${text}`, () => {
      expect(run(g, text)).toBe(run(g, oracleOf(text)));
    });
  }

  test('aggregate: an end whose every edge FAILS opens no group', () => {
    const text = 'MATCH (a)-[e:E]->(b) WHERE e.w > 7 RETURN a.n AS k, sum(e.w) AS c';
    const got = run(g, text);

    expect(got).toBe(run(g, oracleOf(text)));
    expect(JSON.parse(got).length).toBeLessThan(30);
  });

  test('aggregate: an INDEXED edge key leaves the query to the general path, with the same answer', () => {
    const indexed = build();

    indexed.createIndex({ on: 'edge', kind: 'hash', keys: ['w'] });

    const text = 'MATCH (a)-[e:E]->(b) WHERE e.w = 4 RETURN a.n AS k, sum(e.x) AS c';
    const before = edgeAggRunsForTest();

    expect(run(indexed, text)).toBe(run(g, text));
    // `run(g, text)` (no index) ran the rung once; the indexed graph's run did not.
    expect(edgeAggRunsForTest()).toBe(before + 1);
  });
});
