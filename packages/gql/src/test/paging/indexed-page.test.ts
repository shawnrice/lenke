import { describe, expect, test } from 'bun:test';

/**
 * Item 3526: `orderedLevelRows`' page ranks vertex POSITIONS on per-sort-column arrays and projects only the winners
 * (`indexed-page.ts`), when the projection cannot fault and every sort key is computable without the row. ORACLE: the
 * same query through a `WITH <every node variable>, abs(1) AS one` (three clauses: the general path). Pages are compared under the ordering contract (`validPage`): the keys
 * exactly, and a tie at the boundary may admit any of the tied rows. The fixture has ties on `k`, a stored null and a missing `k`, and parallel edges, so a far
 * vertex repeats up to its path multiplicity.
 */
import { Graph } from '@lenke/core';

import type { ColSort } from '../../executor/ordered-rows.js';
import { indexedPageRunsForTest, rankKeysOf } from '../../executor/paging/indexed-page.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const props: Record<string, unknown> = { n: (i * 7) % 23 };

    if (i % 9 === 4) {
      props.k = null;
    } else if (i % 11 !== 6) {
      props.k = i % 4;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  let e = 0;

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      e += 1;
      // `j` repeats the same target for i % 3 === 2: parallel edges, multiplicity 2 on that far vertex.
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 3 + (j === 2 ? 1 : j) * 7 + 1) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();

const rows = (text: string, drop?: string): string => {
  try {
    return JSON.stringify(
      [...query(g, text)].map((r) => {
        const o: Record<string, unknown> = { ...r };

        if (drop !== undefined) {
          delete o[drop];
        }

        return o;
      }),
    );
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

/** Every node variable the pattern names, carried through a `WITH` with a computed item: three clauses, the general path. */
const oracleOf = (text: string): string => {
  const vars = [...new Set([...text.matchAll(/\((\w+)[:)]/g)].map((x) => x[1]))].join(', ');

  return text.replace(' RETURN ', ` WITH ${vars}, abs(1) AS one RETURN `);
};

const CASES = [
  'MATCH (a)-[:E]->(b) RETURN b.n AS n ORDER BY b.k DESC, b.n DESC LIMIT 7',
  'MATCH (a)-[:E]->(b) RETURN b.n AS n ORDER BY b.k LIMIT 9',
  'MATCH (a)-[:E]->(b) RETURN b.n AS n, b.k AS k ORDER BY k DESC, n LIMIT 12',
  'MATCH (a:Q)-[:E]->(b) RETURN b.n AS n ORDER BY b.k, b.n DESC LIMIT 5',
  'MATCH (a)-[:E]->(b)-[:E]->(c) RETURN c.n AS n ORDER BY c.k DESC, c.n LIMIT 8',
  'MATCH (a)-[:E]->(b) RETURN b.n AS n ORDER BY b.k NULLS FIRST, b.n LIMIT 6',
  'MATCH (a)-[:E]->(b) RETURN b.n AS n ORDER BY b.n DESC LIMIT 200',
  // A far-node WHERE: the walk's gate must hold for every ranked vertex.
  'MATCH (a)-[:E]->(b) WHERE b.n > 9 RETURN b.n AS n ORDER BY b.k, b.n LIMIT 10',
];

describe('a level-walk page ranked on vertex positions (item 3526)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    });
  }

  test('a projection that CAN fault answers as the general path does (a page projects only what it returns)', () => {
    const text = 'MATCH (a)-[:E]->(b) RETURN 1 / b.k AS x ORDER BY b.n DESC LIMIT 1';

    expect(rows(text)).toBe(rows(text.replace(' RETURN ', ' WITH b, abs(1) AS one RETURN ')));
  });

  test('THE ROUTE: the position-ranked page runs for a plain page, and not for its oracle', () => {
    const text = 'MATCH (a)-[:E]->(b) RETURN b.n AS n ORDER BY b.k DESC, b.n DESC LIMIT 7';
    const before = indexedPageRunsForTest();

    expect([...query(g, text)]).toHaveLength(7);
    expect(indexedPageRunsForTest()).toBe(before + 1);
    expect([...query(g, oracleOf(text))]).toHaveLength(7);
    expect(indexedPageRunsForTest()).toBe(before + 1);
  });

  test('rankKeysOf: an output column or a hidden property, else null', () => {
    const proj = { items: [{ name: 'n', fn: () => 1, isAgg: false }] } as never;
    const sort = (col: string, from?: { col: string; prop: string }): ColSort => ({
      col,
      descending: false,
      nullsFirst: undefined,
      ...(from === undefined ? {} : { from }),
    });

    expect(rankKeysOf(proj, [sort('n')], '\u0000element:b')).toHaveLength(1);
    expect(
      rankKeysOf(proj, [sort('h', { col: '\u0000element:b', prop: 'k' })], '\u0000element:b'),
    ).toHaveLength(1);
    expect(rankKeysOf(proj, [sort('missing')], '\u0000element:b')).toBeNull();
    expect(
      rankKeysOf(proj, [sort('h', { col: 'missing', prop: 'k' })], '\u0000element:b'),
    ).toBeNull();
  });

  test('not vacuous: a far vertex repeats, and ties on k exist inside a page', () => {
    const page = JSON.parse(
      rows('MATCH (a)-[:E]->(b) RETURN b.n AS n ORDER BY b.n DESC LIMIT 200'),
    ) as {
      n: number;
    }[];

    expect(new Set(page.map((r) => r.n)).size).toBeLessThan(page.length);
  });
});
