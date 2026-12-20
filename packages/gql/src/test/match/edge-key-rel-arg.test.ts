import { describe, expect, test } from 'bun:test';

/**
 * Item 3541: `detectEndKeyedEdgeAggregate` admits an aggregate whose ARGUMENT reads the relationship, grouped by a
 * key that reads it too (`RETURN e.x AS w, sum(e.w) AS c`). ORACLE: the same query through a
 * `WITH a, e, b, abs(1) AS one` (the general path), compared as a multiset. The fixture has null and missing
 * arguments, a STRING argument (a `sum` over it declines at run time), a self-loop, a multi-label edge, and
 * labelled ends.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (withString: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let e = 0; e < 120; e += 1) {
    const i = e % 30;
    const props: Record<string, unknown> = { x: e % 7 };

    if (e % 11 === 4) {
      props.w = null;
    } else if (e % 13 !== 6) {
      props.w = (e * 5) % 9;
    }

    if (withString && e === 40) {
      props.w = 'nine';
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

const g = build(false);
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH a, e, b, abs(1) AS one RETURN ');
const run = (graph: Graph, text: string): string => {
  try {
    return JSON.stringify([...query(graph, text)].map((r) => JSON.stringify(r)).sort());
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

describe('a relationship-keyed aggregate over the relationship (item 3541)', () => {
  for (const text of [
    'MATCH (a)-[e:E]->(b) RETURN e.x AS w, sum(e.w) AS c',
    'MATCH (a)-[e:E]->(b) RETURN e.x AS w, avg(e.w) AS c',
    'MATCH (a)-[e:E]->(b) RETURN e.x AS w, min(e.w) AS c',
    'MATCH (a)-[e:E]->(b) RETURN max(e.w) AS c, e.x AS w',
    'MATCH (a)-[e:E]->(b) RETURN e.x AS w, count(e.w) AS c',
    'MATCH (a:Q)-[e:E]->(b) RETURN e.x % 3 AS w, sum(e.w) AS c',
    'MATCH (a)<-[e:F]-(b:Q) RETURN e.x AS w, sum(e.w) AS c',
    'MATCH (a)-[e:E]->(b) RETURN e.w AS w, sum(e.x) AS c',
  ]) {
    test(text, () => {
      const got = run(g, text);

      expect(got).toBe(run(g, oracleOf(text)));
      expect(got.startsWith('raised')).toBe(false);
    });
  }

  test('a STRING argument: the rung declines at run time and the general path answers alike', () => {
    const withString = build(true);

    for (const text of [
      'MATCH (a)-[e:E]->(b) RETURN e.x AS w, sum(e.w) AS c',
      'MATCH (a)-[e:E]->(b) RETURN e.x AS w, max(e.w) AS c',
    ]) {
      expect(run(withString, text)).toBe(run(withString, oracleOf(text)));
    }
  });

  test('THE ROUTE: the shape takes the grouped-fold slot; its oracle does not', () => {
    const slot = (text: string): unknown =>
      (
        compileLinear(
          (parse(text) as never as { parts: readonly never[] }).parts[0],
        ) as unknown as {
          chainGroupedFoldLevels: unknown;
        }
      ).chainGroupedFoldLevels;

    expect(slot('MATCH (a)-[e:E]->(b) RETURN e.x AS w, sum(e.w) AS c')).toBeTypeOf('function');
    expect(
      slot('MATCH (a)-[e:E]->(b) RETURN e.x AS w, max(e.w) AS c ORDER BY c DESC LIMIT 2'),
    ).toBeTypeOf('function');
    expect(slot(oracleOf('MATCH (a)-[e:E]->(b) RETURN e.x AS w, sum(e.w) AS c'))).toBeFalsy();
  });
});
