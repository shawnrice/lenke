import { describe, expect, test } from 'bun:test';

/**
 * Item 3592: `MATCH (n[:L]) RETURN labels(n) AS l, count(*)` tallies one canonical label list per combination
 * (`labelsInterner` + `groupIndex.bumpCanonical`). ORACLE: the same query through `WITH n, abs(1) AS one` (the general
 * path), compared as a multiset of rows. The fixture's vertices carry no label, one label, two labels inserted in BOTH
 * orders, and three labels, so a combination split across two canonical lists would show as an extra group.
 */
import { Graph } from '@lenke/core';

import { labelsGroupRunsForTest } from '../../executor/node-scan.js';
import { query } from '../../index.js';

const LABELS: readonly (readonly string[])[] = [
  [],
  ['P'],
  ['P', 'Q'],
  ['Q', 'P'],
  ['R'],
  ['Q', 'R', 'P'],
  ['P', 'R', 'Q'],
  ['Q'],
];

const g = new Graph();

for (let i = 0; i < 64; i += 1) {
  g.addVertex({ id: `v${i}`, labels: [...LABELS[i % LABELS.length]], properties: { k: i % 3 } });
}

const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH n, abs(1) AS one RETURN ');
const run = (text: string): string => {
  try {
    return JSON.stringify([...query(g, text)].map((r) => JSON.stringify(r)).sort());
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

describe('labels(n) as the group key, interned (item 3592)', () => {
  for (const text of [
    'MATCH (n) RETURN labels(n) AS l, count(*) AS c',
    'MATCH (n) RETURN count(*) AS c, labels(n) AS l',
    'MATCH (n:P) RETURN labels(n) AS l, count(*) AS c',
    'MATCH (n) WHERE n.k = 1 RETURN labels(n) AS l, count(*) AS c',
    'MATCH (n) RETURN labels(n) AS l, count(*) AS c ORDER BY c DESC LIMIT 2',
  ]) {
    test(text, () => {
      const before = labelsGroupRunsForTest();

      expect(run(text)).toBe(run(oracleOf(text)));
      expect(labelsGroupRunsForTest()).toBeGreaterThan(before);
    });
  }

  test('not vacuous: the two orders of one combination are ONE group', () => {
    const rows = [...query(g, 'MATCH (n) RETURN labels(n) AS l, count(*) AS c')] as {
      l: string[];
      c: number;
    }[];
    const pq = rows.filter((r) => JSON.stringify(r.l) === JSON.stringify(['P', 'Q']));

    expect(pq).toHaveLength(1);
    expect(pq[0].c).toBe(16);
  });
});
