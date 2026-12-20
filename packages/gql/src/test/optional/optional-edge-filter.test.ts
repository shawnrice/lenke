import { describe, expect, test } from 'bun:test';

/**
 * Item 2993: `MATCH (a) OPTIONAL MATCH (a)-[r:T]->(b) WHERE <reads only r> RETURN <key>, count(…)` — item 2123's
 * optional grouped hop count with an EDGE filter. A start whose every edge fails keeps its one null-padded row. Each
 * shape must equal the general path as a MULTISET, reached by an optional `WHERE` that also reads `b`, which the rung
 * refuses.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear);
};

const build = (): Graph => {
  const g = new Graph();

  // v26..v29 have no edges; `k` repeats, with a stored null and some absent.
  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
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
      // Weights with repeats, a stored null and some absent: a filter fails all of some starts' edges.
      properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : e % 5 },
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);

    if (i % 2 === 0) {
      edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('an optional grouped hop count with an edge filter (item 2993)', () => {
  const g = build();
  const anchors = ['MATCH (a:P)', 'MATCH (a:Q)', 'MATCH (a)'];
  const hops = ['(a)-[r:E]->(b)', '(a)-[r:E]->(b:Q)', '(a)<-[r:E]-(b)', '(a)-[r:F]->(b)'];
  const wheres = ['r.w > 2', 'r.w IS NULL', 'r.w = 1 OR r.w = 3'];
  const rets = [
    'a.k AS k, count(b) AS c',
    'a.k AS k, count(*) AS c',
    'count(b) AS c, a AS k',
    'b.k AS k, count(*) AS c',
  ];

  for (const anchor of anchors) {
    for (const hop of hops) {
      for (const where of wheres) {
        for (const ret of rets) {
          const text = `${anchor} OPTIONAL MATCH ${hop} WHERE ${where} RETURN ${ret}`;

          test(text, () => {
            const oracle = `${anchor} OPTIONAL MATCH ${hop} WHERE (${where}) AND (b.n IS NULL OR b.n IS NOT NULL) RETURN ${ret}`;

            expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
          });
        }
      }
    }
  }

  test('not vacuous: the filter changes the counts, and some starts keep only the null-padded row', () => {
    const run = (where: string) =>
      [
        ...query(
          g,
          `MATCH (a:P) OPTIONAL MATCH (a)-[r:E]->(b) ${where} RETURN a AS k, count(b) AS c`,
        ),
      ] as { c: number }[];
    const filtered = run('WHERE r.w > 2');

    expect(bag(filtered)).not.toEqual(bag(run('')));
    expect(filtered.some((r) => r.c === 0)).toBe(true);
    expect(filtered.some((r) => r.c > 0)).toBe(true);
  });

  test('the route: an edge-only WHERE takes the rung; one reading b, or a rel named like an end, does not', () => {
    const q = (where: string, rel = 'r') =>
      `MATCH (a:P) OPTIONAL MATCH (a)-[${rel}:E]->(b) WHERE ${where} RETURN a.k AS k, count(b) AS c`;

    expect(routes(q('r.w > 2')).optionalGroupedHopCount).not.toBeNull();
    expect(routes(q('r.w > b.n')).optionalGroupedHopCount).toBeNull();
    expect(routes(q('b.w > 2', 'b')).optionalGroupedHopCount).toBeNull();
  });
});
