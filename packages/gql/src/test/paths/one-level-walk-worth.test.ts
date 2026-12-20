import { describe, expect, test } from 'bun:test';

/**
 * Item 3126: `oneLevelWalkWorth`, the run-time policy for a ONE-level recurrence over a lone labelled `count(*)`. A route
 * choice is answer-equivalent, so the policy's arithmetic gets its own test (`perf-gate-needs-its-own-test`): at least
 * two edges per vertex, AND a built CSR or a second ask. The answers are checked too, on both sides of the policy.
 */
import { Graph } from '@lenke/core';

import { oneLevelWalkWorth } from '../../executor/chain-shape.js';
import { csrFor } from '../../executor/csr-cache.js';
import { query } from '../../index.js';

const build = (fanout: number): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  g.addVertex({ id: 'x', labels: ['X'], properties: {} });

  for (let e = 0; e < 30 * fanout; e += 1) {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${e % 30}`)!,
      to: g.getVertexById(`v${(e * 7 + 3 + Math.floor(e / 30) * 11) % 30}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  return g;
};

const level = { type: 'E', forward: true, label: 'Q' } as const;

describe('oneLevelWalkWorth (item 3126)', () => {
  test('fewer than two edges per vertex: never, even with the CSR built', () => {
    const g = build(1);

    csrFor(g, false, ['E']);
    expect(oneLevelWalkWorth(g, level)).toBe(false);
  });

  test('dense, cold: the FIRST ask declines and a later one admits', () => {
    const g = build(4);

    expect(oneLevelWalkWorth(g, level)).toBe(false);
    expect(oneLevelWalkWorth(g, level)).toBe(true);
  });

  test('dense, with the CSR built: admits at once', () => {
    const g = build(4);

    csrFor(g, false, ['E']);
    expect(oneLevelWalkWorth(g, level)).toBe(true);
  });

  test('the answer is the same on both sides of the policy', () => {
    const g = build(4);
    const text = 'MATCH (a:P)-[:E]->(z:Q) RETURN count(*) AS c';
    const oracle = 'MATCH (a:P)-[r:E]->(z:Q) WHERE r IS NOT NULL RETURN count(*) AS c';
    const want = JSON.stringify(query(g, oracle));

    // First ask: the tally; second and third: the recurrence.
    expect(JSON.stringify(query(g, text))).toBe(want);
    expect(JSON.stringify(query(g, text))).toBe(want);
    expect(JSON.stringify(query(g, text))).toBe(want);
  });
});
