/**
 * Item 2808's `csrAfterWork` — the work-ledger gate that decides WHEN a per-row caller builds the CSR. It picks
 * between two routes that answer identically, so no answer test can see it misbehave (this repo's
 * `perf-gate-needs-its-own-test` rule): a ledger that forgot to reset on a write survived the answer oracle in
 * `two-hop-subquery-csr.test.ts`. So the policy is asserted here directly.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { csrAfterWork, csrIsBuilt } from '../../executor/csr-cache.js';

const graphOf = (n: number): Graph => {
  const g = new Graph();
  const vs = Array.from({ length: n }, (_, i) =>
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} }),
  );

  for (let i = 0; i < n; i += 1) {
    g.addEdge({ id: `e${i}`, from: vs[i], to: vs[(i + 1) % n], labels: ['T'], properties: {} });
  }

  return g;
};

describe('csrAfterWork builds only once the reported work reaches the vertex count (item 2808)', () => {
  test('below the threshold nothing is built; at it the tables are', () => {
    const g = graphOf(10);

    expect(csrAfterWork(g, false, ['T'], 4)).toBeNull();
    expect(csrAfterWork(g, false, ['T'], 5)).toBeNull();
    expect(csrIsBuilt(g, false, ['T'])).toBe(false);
    // 4 + 5 + 1 = 10 = vertexCount.
    expect(csrAfterWork(g, false, ['T'], 1)).not.toBeNull();
    expect(csrIsBuilt(g, false, ['T'])).toBe(true);
    // Once built, any report — even zero work — answers the tables.
    expect(csrAfterWork(g, false, ['T'], 0)).not.toBeNull();
  });

  test('each table shape keeps its own ledger', () => {
    const g = graphOf(10);

    expect(csrAfterWork(g, false, ['T'], 9)).toBeNull();
    expect(csrAfterWork(g, true, ['T'], 9)).toBeNull();
    expect(csrAfterWork(g, false, undefined, 9)).toBeNull();
    expect(csrAfterWork(g, false, ['T'], 1)).not.toBeNull();
    expect(csrIsBuilt(g, true, ['T'])).toBe(false);
  });

  test('a WRITE starts a new ledger: work spent on the old topology does not count', () => {
    const g = graphOf(10);

    expect(csrAfterWork(g, false, ['T'], 9)).toBeNull();

    const [a, b] = [...g.verticesById.values()];

    g.addEdge({ id: 'extra', from: a, to: b, labels: ['T'], properties: {} });

    // 9 was spent on the previous topology; one more unit must NOT reach the threshold now.
    expect(csrAfterWork(g, false, ['T'], 1)).toBeNull();
    expect(csrIsBuilt(g, false, ['T'])).toBe(false);
  });
});
