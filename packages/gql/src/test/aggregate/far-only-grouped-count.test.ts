import { describe, expect, test } from 'bun:test';

/**
 * Item 3287: a START-keyed grouped hop count whose clause `WHERE` reads ONLY the far end evaluates the test once per far
 * vertex (memoized) and adds each start's passing count once. Compared POSITIONALLY (first-seen group order is the
 * tally's contract) against two oracles: the same test with `AND a = a` appended, which reads both ends and so keeps
 * the per-edge arm, and the general path through `WITH a, b`. A genuine two-end test is in the grid too, so a mutant
 * that memoizes it is caught. The fixture has repeated keys, a stored null and absent values, strings and numbers,
 * a self-loop, parallel edges, a second edge type, and starts with no passing edge.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: (i * 37) % 23 };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    if (i % 6 === 1) {
      properties.s = null;
    } else if (i % 7 !== 3) {
      properties.s = `x${i}`;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * 5 + 1) % 26, ['E']);

    if (i % 2 === 0) {
      edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

describe('a far-only WHERE on a start-keyed grouped hop count (item 3287)', () => {
  const g = build();
  const anchors = ['(a:P)', '(a:Q)', '(a)', '(a:P {k: 1})'];
  const hops = ['-[:E]->(b)', '-[:E]->(b:Q)', '<-[:E]-(b)', '-[:F]->(b)'];
  const wheres = ["b.s ENDS WITH '1'", 'b.s IS NULL', 'b.n > 10', 'b.n > 100', 'a.n < b.n'];
  const rets = ['a.k AS k, count(*) AS c', 'count(*) AS c, a.k AS k'];

  for (const anchor of anchors) {
    for (const hop of hops) {
      for (const where of wheres) {
        for (const ret of rets) {
          const head = `MATCH ${anchor}${hop}`;
          const text = `${head} WHERE ${where} RETURN ${ret}`;

          test(text, () => {
            const perEdge = query(g, `${head} WHERE (${where}) AND a = a RETURN ${ret}`);
            const general = query(g, `${head} WITH a, b WHERE ${where} RETURN ${ret}`);
            const got = query(g, text);

            expect(got).toEqual(perEdge);
            expect(got).toEqual(general);
          });
        }
      }
    }
  }

  test('not vacuous: the far test keeps some edges and drops others for one start', () => {
    const kept = query(g, "MATCH (a:P)-[:E]->(b) WHERE b.s ENDS WITH '1' RETURN count(*) AS c")[0]
      .c as number;
    const all = query(g, 'MATCH (a:P)-[:E]->(b) RETURN count(*) AS c')[0].c as number;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(all);
  });
});
