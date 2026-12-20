/**
 * Item 3208: the grouped node count (`detectGroupedNodeCount`) takes a label EXPRESSION start. ORACLE: `sum(1)` in place
 * of `count(*)` (the same per-group value, but not a `count(*)`, so the general grouping path answers). Compared as ROW
 * MULTISETS (group order is first-seen in scan order, unspecified). The fixture has unlabelled, one-, two- and
 * three-label vertices, null / absent / list keys, and an absent label.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const LABELS: readonly string[][] = [
  [],
  ['P'],
  ['P', 'Q'],
  ['Q'],
  ['R'],
  ['P', 'R'],
  ['P', 'Q', 'R'],
];
const KEYS: readonly unknown[] = [1, 2, null, 'x', [1], 0, -0];

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 80; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: LABELS[(i * 3) % LABELS.length],
      properties: i % 9 === 4 ? { n: i } : { k: KEYS[i % KEYS.length], n: i },
    });
  }

  return g;
};

const multiset = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();

const SHAPES: readonly string[] = [
  'MATCH (a:P|Q) RETURN a.k AS k, count(*) AS c',
  'MATCH (a:P&!Q) RETURN a.k AS k, count(*) AS c',
  'MATCH (a:!R) RETURN a.k AS k, count(*) AS c',
  'MATCH (a:%) RETURN a.k AS k, count(*) AS c',
  'MATCH (a:(P|R)&!Q) WHERE a.n > 10 RETURN a.k AS k, count(*) AS c',
  'MATCH (a:Z|R) RETURN count(*) AS c, a.n % 3 AS m',
];

describe('a grouped node count over a label expression (item 3208)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      const oracle = text.replace('count(*)', 'sum(1)');

      expect(oracle).not.toBe(text);
      expect(multiset([...query(g, text)])).toEqual(multiset([...query(g, oracle)]));
    });
  }
});
