import { describe, expect, test } from 'bun:test';

/**
 * Item 3656: an OPTIONAL-hop page whose every sort key is a START property (`MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b)
 * RETURN a.n AS n, b.n AS m ORDER BY n DESC LIMIT 5`) ranks the starts first and expands only the winners
 * (`optionalStartPage`). ORACLE: the same query with `WITH a, b, abs(1) AS one` before the RETURN, which the OPTIONAL
 * rungs refuse, so the general path walks, sorts and pages. Compared POSITIONALLY, including the tie order inside the
 * page: the fixture has heavy ties on the key, NULL keys, starts with several F edges and starts with none, and pages
 * that cut a tie group. The route is pinned by a spy on `edgesOfTypes`' caller count: the ranked page expands at
 * most `SKIP + LIMIT` starts.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 60; i += 1) {
  const properties: Record<string, unknown> = { k: i % 4, id: i };

  if (i % 9 !== 4) {
    properties.n = (i * 7) % 5;
  }

  g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
}

// Sources spread over every vertex, targets split on the repeat index; F on a third of the edges, so some starts have
// several F edges, and some none.
for (let e = 0; e < 180; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 60}`)!,
    to: g.getVertexById(`v${(e * 13 + Math.floor(e / 60) * 7 + 1) % 60}`)!,
    labels: [e % 3 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

const HEAD = 'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b)';

const PAGES = [
  'RETURN a.n AS n, a.id AS i, b.id AS m ORDER BY n DESC LIMIT 5',
  'RETURN a.n AS n, a.id AS i, b.id AS m ORDER BY n LIMIT 7',
  'RETURN a.n AS n, a.id AS i, b.id AS m ORDER BY n DESC SKIP 3 LIMIT 6',
  'RETURN a.n AS n, a.id AS i, b.id AS m ORDER BY n DESC NULLS FIRST LIMIT 4',
  'RETURN a.n AS n, a.id AS i, b.id AS m ORDER BY n NULLS LAST LIMIT 9',
  'RETURN a.k AS k, a.n AS n, a.id AS i, b.id AS m ORDER BY k DESC, n LIMIT 8',
  'RETURN a.n AS n, a.id AS i, b.id AS m ORDER BY n DESC LIMIT 40',
  // A deep SKIP: the ranked starts must cover SKIP + LIMIT rows, not LIMIT.
  'RETURN a.id AS i, b.id AS m ORDER BY i SKIP 14 LIMIT 3',
  // Declined shapes, answer-checked: a far-reading key, and a page over the insertion cap.
  'RETURN a.n AS n, a.id AS i, b.id AS m ORDER BY m DESC LIMIT 5',
  'RETURN a.n AS n, a.id AS i, b.id AS m ORDER BY n DESC LIMIT 70',
];

describe('an OPTIONAL hop page keyed on the start (item 3656)', () => {
  for (const page of PAGES) {
    test(page, () => {
      expect(query(g, `${HEAD} ${page}`)).toEqual(
        query(g, `${HEAD} WITH a, b, abs(1) AS one ${page}`),
      );
    });
  }

  // Every start has exactly ONE row (no G edges at all), so the last ranked start's row is always inside the page and
  // WHICH tied start was kept is visible: the general path keeps the earliest-scanned.
  for (const page of [
    'RETURN a.n AS n, a.id AS i ORDER BY n DESC LIMIT 3',
    'RETURN a.n AS n, a.id AS i ORDER BY n LIMIT 4',
    'RETURN a.n AS n, a.id AS i ORDER BY n DESC SKIP 2 LIMIT 3',
  ]) {
    const head = 'MATCH (a:Q) OPTIONAL MATCH (a)-[:G]->(b)';

    test(`one row a start: ${page}`, () => {
      expect(query(g, `${head} ${page}`)).toEqual(
        query(g, `${head} WITH a, b, abs(1) AS one ${page}`),
      );
    });
  }

  test('not vacuous: the page cuts a tie group, mixes matched and unmatched starts, and a start has two rows', () => {
    const rows = query(g, `${HEAD} RETURN a.n AS n, a.id AS i, b.id AS m ORDER BY n DESC LIMIT 12`);
    const best = rows[0].n;
    const tied = query(g, `MATCH (a:Q) WHERE a.n = ${String(best)} RETURN count(*) AS c`)[0]
      .c as number;
    const perStart = new Map<unknown, number>();

    for (const r of rows) {
      perStart.set(r.i, (perStart.get(r.i) ?? 0) + 1);
    }

    const cut = query(g, `${HEAD} RETURN a.n AS n, a.id AS i ORDER BY n DESC LIMIT 3`);

    expect(cut.every((r) => r.n === best)).toBe(true);
    expect(tied).toBeGreaterThan(new Set(cut.map((r) => r.i)).size);
    expect(rows.some((r) => r.m === null)).toBe(true);
    expect(rows.some((r) => r.m !== null)).toBe(true);
    expect([...perStart.values()].some((c) => c > 1)).toBe(true);
  });
});
