/**
 * Item 3196: an unconstrained `count(*)` of a label EXPRESSION, by `matchesLabel` over the smallest required bucket (or
 * every vertex). ORACLE: the same query with a vacuous `WHERE a IS NOT NULL`, which gives the node a predicate, so
 * `buildNodeCount` declines the expression to the general path. The fixture has vertices with no label, one label and
 * several, and a label that names an EMPTY / absent bucket.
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

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 70; i += 1) {
    g.addVertex({ id: `v${i}`, labels: LABELS[(i * 3) % LABELS.length], properties: {} });
  }

  return g;
};

const SHAPES: readonly string[] = [
  'MATCH (a:P&!Q) RETURN count(*) AS c',
  'MATCH (a:P) WHERE NOT a:Q RETURN count(*) AS c',
  'MATCH (a:P) WHERE a:Q RETURN count(*) AS c',
  'MATCH (a:!Q) RETURN count(*) AS c',
  'MATCH (a:P|R) RETURN count(*) AS c',
  'MATCH (a:%) RETURN count(*) AS c',
  'MATCH (a:(P&Q)&!R) RETURN count(*) AS c',
  'MATCH (a:R&Q&P) RETURN count(*) AS c',
  'MATCH (a:P&Z) RETURN count(*) AS c',
  'MATCH (a:Z|R) RETURN count(*) AS c',
];

describe('an unconstrained label-expression count (item 3196)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      const oracle = text.includes(' WHERE ')
        ? text.replace(' RETURN', ' AND a IS NOT NULL RETURN')
        : text.replace(' RETURN', ' WHERE a IS NOT NULL RETURN');

      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    });
  }
});
