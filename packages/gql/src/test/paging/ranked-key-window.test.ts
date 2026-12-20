import { describe, expect, test } from 'bun:test';

/**
 * Item 3536: the node scan's deferred-key sort (`keyRowSortedNodeWalk`), for a LITERAL window, ranks vertex positions on
 * one array per key (`rankedWindow`) instead of building a key row per vertex. ORACLE: the same query through a
 * `WITH n, abs(1) AS one` (the general path), compared by `validPage`, and exactly where only the arrival tiebreak
 * separates the rows. Every key is still evaluated per vertex, so a key that faults still raises.
 */
import { Graph } from '@lenke/core';

import { rankedWindowRunsForTest } from '../../executor/node-scan.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 300; i += 1) {
    const props: Record<string, unknown> = { n: i };

    if (i % 13 === 4) {
      props.k = null;
    } else if (i % 17 !== 9) {
      props.k = Math.floor(i / 6) % 11;
    }

    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH n, abs(1) AS one RETURN ');

const CASES = [
  'MATCH (n:P) RETURN n.n AS x ORDER BY n.k DESC, x DESC LIMIT 5',
  'MATCH (n:P) RETURN n.n AS x ORDER BY n.k LIMIT 9',
  'MATCH (n:P) RETURN n.n AS x ORDER BY n.k DESC LIMIT 40',
  'MATCH (n:P) RETURN n.n AS x ORDER BY n.k NULLS FIRST, x LIMIT 7',
  'MATCH (n:Q) RETURN n.n AS x ORDER BY n.k + 1 DESC, x LIMIT 6',
  'MATCH (n:P) RETURN n.n AS x ORDER BY n.k DESC, x SKIP 3 LIMIT 5',
  'MATCH (n:P) RETURN n.n AS x ORDER BY n.k LIMIT 1000',
];

describe('the deferred-key window ranks positions (item 3536)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    });
  }

  test('EXACT: a page cut inside a tie keeps the earliest arrivals, in arrival order', () => {
    // `k` 10 is carried by six consecutive `n` per block; the page cuts inside it.
    const rows = [...query(g, 'MATCH (n:P) RETURN n.n AS x ORDER BY n.k DESC LIMIT 8')];
    const want = [...query(g, oracleOf('MATCH (n:P) RETURN n.n AS x ORDER BY n.k DESC LIMIT 8'))];

    expect(rows).toEqual(want);
  });

  test('THE ROUTE: the ranked window runs for a literal window, and not for a parameterized one', () => {
    const before = rankedWindowRunsForTest();

    expect([...query(g, 'MATCH (n:P) RETURN n.n AS x ORDER BY n.k DESC LIMIT 4')]).toHaveLength(4);
    expect(rankedWindowRunsForTest()).toBe(before + 1);
    expect([
      ...query(g, 'MATCH (n:P) RETURN n.n AS x ORDER BY n.k DESC LIMIT $n', { n: 4 }),
    ]).toHaveLength(4);
    expect(rankedWindowRunsForTest()).toBe(before + 1);
  });

  test('a KEY that faults still raises (every key is evaluated per vertex)', () => {
    const run = (text: string): string => {
      try {
        return JSON.stringify([...query(g, text)]);
      } catch (error) {
        return `raised ${(error as Error).message}`;
      }
    };

    expect(run('MATCH (n:P) RETURN n.n AS x ORDER BY 1 / (n.n - 150) LIMIT 3')).toStartWith(
      'raised',
    );
  });
});
