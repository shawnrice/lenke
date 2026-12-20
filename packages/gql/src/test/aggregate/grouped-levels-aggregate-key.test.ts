/**
 * Item 2935 — a WRONG ANSWER item 2926 shipped, pinned. `chainGroupedLevels` takes the one non-`count(*)` item as
 * its GROUP KEY, and item 2926 widened that key from a property read to any expression reading one chain node. An
 * AGGREGATE reading one node qualified: `RETURN sum(z.n) AS s, count(*) AS c` — no grouping at all — was answered
 * as `GROUP BY s`, one row per value of `z.n` with its walk count, where the general path answers ONE row.
 *
 * Each shape here is compared against the general path (forced by a conjunct reading two variables) and must
 * not take `chainGroupedLevels`. The non-vacuity check is the row count: one.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const g = new Graph();
const M = 30;

for (let i = 0; i < M; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['P'], properties: { n: (i * 7) % 11 } });
}

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + d * 13) % M}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

const CHAINS = [
  'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) ',
  'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) ',
];
const GENERAL = 'WHERE (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) ';

describe("an aggregate is never chainGroupedLevels' group key (item 2935)", () => {
  for (const chain of CHAINS) {
    for (const ret of [
      'sum(z.n) AS s, count(*) AS c',
      'count(*) AS c, max(a.n) AS m',
      'sum(z.n) + 1 AS s, count(*) AS c',
      'min(b.n) AS m, count(*) AS c',
    ]) {
      test(`${chain}RETURN ${ret}: one row, the general path's`, () => {
        const text = `${chain}RETURN ${ret}`;
        const rows = query(g as never, text);

        expect(routes(text)).not.toContain('chainGroupedLevels');
        expect(rows).toHaveLength(1);
        expect(rows).toStrictEqual(query(g as never, `${chain}${GENERAL}RETURN ${ret}`));
      });
    }
  }
});
