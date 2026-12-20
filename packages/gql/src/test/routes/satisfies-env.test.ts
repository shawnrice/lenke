import { describe, expect, test } from 'bun:test';

/**
 * Item 3528: `satisfies` caches its `EvalEnv` on the binding, rebuilding it when the params or the graph differ. A
 * stale env would evaluate a WHERE against the previous query's params or graph, so both are pinned here directly, on
 * one binding reused across calls. The query-level tests cover the hot loops (one env per binding per query).
 */
import { Graph } from '@lenke/core';

import { compilePredicate } from '../../executor/core.js';
import { satisfies } from '../../executor/predicates.js';
import { query } from '../../index.js';
import { parsePredicate } from '../../parser.js';

describe('satisfies reuses its env only for the same params and graph (item 3528)', () => {
  const g = new Graph();
  const v = g.addVertex({ id: 'a', labels: ['P'], properties: { k: 3 } });
  const pred = compilePredicate(undefined, parsePredicate('_v.k = $want + 0'), '_v');
  const binding = new Map<string, unknown>([['_v', v]]);

  test('a different params object is read, not the cached one', () => {
    expect(satisfies(v, pred, binding, { want: 3 }, g)).toBe(true);
    expect(satisfies(v, pred, binding, { want: 4 }, g)).toBe(false);
    expect(satisfies(v, pred, binding, { want: 3 }, g)).toBe(true);
  });

  test('a different graph is used, not the cached one', () => {
    const graphPred = compilePredicate(undefined, parsePredicate('size(labels(_v)) + 0 = 1'), '_v');
    const h = new Graph();

    expect(satisfies(v, graphPred, binding, {}, g)).toBe(true);
    expect(satisfies(v, graphPred, binding, {}, h)).toBe(true);
  });

  test('queries with a non-lifted WHERE answer as before, across parameter values', () => {
    for (let i = 0; i < 20; i += 1) {
      g.addVertex({
        id: `n${i}`,
        labels: ['P'],
        properties: { k: i % 5, s: `${'ab'[i % 2]}${i}` },
      });
    }

    const run = (text: string, params: Record<string, unknown> = {}) =>
      [...query(g, text, params)][0];

    expect(run("MATCH (n:P) WHERE n.s STARTS WITH 'a' RETURN count(*) AS c")).toEqual({ c: 10 });
    expect(run('MATCH (n:P) WHERE n.k + 0 = $k RETURN count(*) AS c', { k: 3 })).toEqual({ c: 5 });
    expect(run('MATCH (n:P) WHERE n.k + 0 = $k RETURN count(*) AS c', { k: 1 })).toEqual({ c: 4 });
  });
});
