import { describe, expect, test } from 'bun:test';

/**
 * Item 3439: `varLengthCount`'s per-source arms ask the far test once per vertex SLOT (a per-query memo), where they
 * asked it on every visit. The fixture makes the memo load-bearing: THREE gated sources (inside
 * `PER_SOURCE_MIN_RATIO`, with an unreachable ring raising `perSourceBudget`, so the per-source arms run AND finish)
 * fan into a small, densely re-reached middle, so the same far vertex, passing or failing, is visited many times. ORACLE: the same query with a READ path variable, which every
 * count rung refuses.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 64; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i < 3 ? ['S', 'P'] : ['P'],
      properties: { k: i % 4, g: i < 3 ? 1 : 0 },
    });
  }

  let e = 0;
  const edge = (a: number, b: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels: ['E'],
      properties: {},
    });
  };

  // Every source reaches the same ten middles, and every middle the same twelve ends: each end (passing or failing
  // `k = 1`) is visited from every source, many times over.
  for (let s = 0; s < 3; s += 1) {
    for (let m = 3; m < 13; m += 1) {
      edge(s, m);
    }
  }

  for (let m = 3; m < 13; m += 1) {
    for (let z = 13; z < 25; z += 1) {
      edge(m, z);
    }

    edge(m, m === 12 ? 3 : m + 1);
  }

  edge(5, 5);

  // UNREACHABLE filler: `perSourceBudget` scales with the graph, and on 64 vertices the fan above blows it, so the arms
  // hand back `undefined` and the level recurrence (no memo) answers. A ring the sources never reach raises the budget.
  for (let i = 0; i < 3000; i += 1) {
    g.addVertex({ id: `f${i}`, labels: ['P'], properties: { k: i % 4, g: 0 } });
  }

  for (let i = 0; i < 3000; i += 1) {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`f${i}`)!,
      to: g.getVertexById(`f${(i + 1) % 3000}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  return g;
};

const g = build();
const one = (text: string): unknown => Object.values(query(g, text)[0])[0];
const oracleOf = (text: string): string =>
  text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' AND path_length(p) >= 1 RETURN');

const CASES = [
  'MATCH (a:S WHERE a.g = 1)-[:E]->{1,2}(b) WHERE b.k = 1 RETURN count(*) AS c',
  'MATCH WALK (a:S WHERE a.g = 1)-[:E]->{1,3}(b) WHERE b.k = 1 RETURN count(*) AS c',
  'MATCH (a:S WHERE a.g = 1)-[:E]->{1,3}(b) WHERE b.k <> 1 RETURN count(*) AS c',
  'MATCH WALK (a:S WHERE a.g = 1)-[:E]->{2,4}(b) WHERE b.k = 2 RETURN count(*) AS c',
];

describe('the far test asked once per vertex slot (item 3439)', () => {
  for (const text of CASES) {
    test(text, () => {
      const want = one(oracleOf(text));

      expect(want).toBeGreaterThan(0);
      expect(one(text)).toBe(want);
    });
  }

  test('the weighted sum (item 3435) over the same memo', () => {
    const text =
      'MATCH p = (a:S WHERE a.g = 1)-[:E]->{1,3}(b) WHERE b.k = 1 RETURN sum(path_length(p)) AS s';
    const oracle = text.replace(' RETURN', ' AND path_length(p) >= 1 RETURN');

    expect(one(text)).toBe(one(oracle));
  });
});
