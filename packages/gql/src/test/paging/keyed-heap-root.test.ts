import { describe, expect, test } from 'bun:test';

/**
 * Item 3535: `boundedTopKeyed` overwrites its root in place (item, arrival and its own keys array) and compares with an
 * index loop. The fixture's keys ASCEND with arrival, so a DESCENDING page replaces its root on nearly every row, and
 * they repeat, so the arrival tiebreak decides which tied rows make the page. ORACLE: the same query through a
 * `WITH n, abs(1) AS one` (three clauses: the general path), compared by `validPage` and, for a page whose rows are
 * distinguishable only by arrival, exactly.
 */
import { Graph } from '@lenke/core';

import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 400; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 2 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: Math.floor(i / 5), n: i, m: i % 3 },
    });
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH n, abs(1) AS one RETURN ');

const CASES = [
  'MATCH (n:P) RETURN n.k AS x ORDER BY x DESC LIMIT 5',
  'MATCH (n:P) RETURN n.k AS x ORDER BY x DESC LIMIT 23',
  'MATCH (n:Q) RETURN n.k AS x ORDER BY n.k DESC LIMIT 7',
  'MATCH (n:P) RETURN n.k AS x, n.m AS y ORDER BY x DESC, y LIMIT 9',
  'MATCH (n:P) RETURN n.k AS x ORDER BY x LIMIT 6',
];

describe('the keyed top-k heap overwrites its root in place (item 3535)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    });
  }

  test('EXACT: among tied keys the earliest arrivals are kept, in arrival order', () => {
    // `k` DESC ties five rows per value; the page cuts inside a tie, so which `n` survive is the arrival rule.
    const rows = [...query(g, 'MATCH (n:P) RETURN n.n AS n, n.k AS x ORDER BY x DESC LIMIT 8')];

    expect(rows.map((r) => r.n)).toEqual([395, 396, 397, 398, 399, 390, 391, 392]);
  });
});
