import { describe, expect, test } from 'bun:test';

/**
 * Item 3181: an undirected one-hop count with a LABELLED start and an unconstrained far end sums the start bucket's
 * degrees, less self-loops (emitted once), when that bucket is smaller than the type's edges. ORACLE: the same count
 * with `WHERE z IS NOT NULL`, which goes to `undirectedTally` (the per-direction tally) — an independent route. The
 * fixture has SELF loops (two on one vertex), PARALLEL edges, two types, and edges carrying BOTH types (where per-type
 * sums are unsound and the arm must decline).
 */
import { Graph } from '@lenke/core';

import { startDegreeSum } from '../../executor/match/undirected-start-degree.js';
import { query } from '../../index.js';

const build = (multiType: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 10 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const add = (from: number, to: number, labels: string[]): void => {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < 1 + (i % 4); j += 1) {
      add(i, (i * 7 + j * 11 + 3) % 60, ['E']);
    }

    if (i % 10 === 0) {
      add(i, i, ['E']);
    }

    if (i === 20) {
      add(i, i, ['E']);
      add(i, (i + 1) % 60, ['E']);
      add(i, (i + 1) % 60, ['E']);
    }

    if (i % 15 === 0) {
      add(i, (i + 5) % 60, multiType ? ['E', 'F'] : ['F']);
    }
  }

  return g;
};

const SHAPES = [
  'MATCH (a:Q)-[:E]-(z) RETURN count(*) AS c',
  'MATCH (a:Q)-[:F]-(z) RETURN count(*) AS c',
  'MATCH (a:Q)-[:E|F]-(z) RETURN count(*) AS c',
  'MATCH (z)-[:E]-(a:Q) RETURN count(*) AS c',
  'MATCH (a:Q)-[:E]-(z:Q) RETURN count(*) AS c',
  'MATCH (a:P)-[:E]-(z) RETURN count(*) AS c',
];

describe('undirected labelled-start count from start degrees (item 3181)', () => {
  for (const multiType of [false, true]) {
    const g = build(multiType);

    for (const text of SHAPES) {
      test(`${multiType ? '[multi-type] ' : ''}${text}`, () => {
        const oracle = text.replace(' RETURN ', ' WHERE z IS NOT NULL RETURN ');

        expect(oracle).not.toBe(text);
        expect(query(g, text)).toEqual(query(g, oracle));
      });
    }
  }

  test('the route: answers a small start bucket, declines a large one, a far label, and unsound sums', () => {
    const g = build(false);
    const q = { kind: 'label', name: 'Q' } as const;
    const p = { kind: 'label', name: 'P' } as const;

    expect(startDegreeSum(g, ['E'], q, undefined, true)).toBeDefined();
    // Sixty starts against fewer F edges: the edge pass is cheaper, so the arm declines.
    expect(startDegreeSum(g, ['F'], p, undefined, true)).toBeUndefined();
    expect(startDegreeSum(g, ['E'], q, q, true)).toBeUndefined();
    expect(startDegreeSum(g, ['E', 'F'], q, undefined, false)).toBeUndefined();
  });
});
