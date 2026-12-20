/*
 * Item 2786 — `chainGroupedLevels` keyed on ANY node of the chain, not only the start.
 *
 * Per vertex at the key's position the count is (label-satisfying walks from a start TO it) x (walks FROM it to
 * an end). The ORACLE is the general path: `sum(1)` is the same count, but this rung takes only `count(*)`, so the
 * oracle never reaches it. The routes are asserted too, so a test that passed by declining would fail.
 *
 * The fixture is built to trip a wrong recurrence: a label that is NOT vacuous at every position (some vertices are
 * `Q`), self-loops, parallel edges, a key that is NULL or absent on some vertices, and mixed edge directions.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

/** The fast routes a query compiles to — `chain-grouped-levels-2632.test.ts`'s own helper. */
const routesFor = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

const fixture = (): Graph => {
  const g = new Graph();
  const n = 24;

  for (let i = 0; i < n; i += 1) {
    const props: Record<string, unknown> = { n: i };

    if (i % 7 === 3) {
      props.k = null;
    } else if (i % 5 !== 1) {
      props.k = i % 4;
    }

    g.addVertex({ id: `v${String(i)}`, labels: [i % 6 === 5 ? 'Q' : 'L'], properties: props });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    g.addEdge({
      id: `e${String(e)}`,
      from: g.getVertexById(`v${String(from)}`)!,
      to: g.getVertexById(`v${String(to)}`)!,
      labels: ['R'],
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < n; i += 1) {
    edge(i, (i * 5 + 1) % n);
    edge(i, (i * 7 + 3) % n);

    if (i % 3 === 0) {
      edge(i, (i * 5 + 1) % n); // a parallel edge
    }
  }

  edge(4, 4); // self-loops
  edge(9, 9);

  return g;
};

const bag = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort())).sort();

describe('chainGroupedLevels keyed on any chain position (item 2786)', () => {
  const g = fixture();
  const shapes = [
    // two hops: middle and far keys, with and without labels
    'MATCH (a:L)-[:R]->(x:L)-[:R]->(z:L) RETURN x.k AS g, %AGG% AS c',
    'MATCH (a:L)-[:R]->(x:L)-[:R]->(z:L) RETURN z.k AS g, %AGG% AS c',
    'MATCH (a)-[:R]->(x)-[:R]->(z) RETURN x.k AS g, %AGG% AS c',
    'MATCH (a:L)-[:R]->(x:Q)-[:R]->(z) RETURN x.k AS g, %AGG% AS c',
    'MATCH (a:Q)-[:R]->(x)-[:R]->(z:L) RETURN z.k AS g, %AGG% AS c',
    // three hops: both middle positions and the far end; mixed directions
    'MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L)-[:R]->(d:L) RETURN b.k AS g, %AGG% AS c',
    'MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L)-[:R]->(d:L) RETURN c.k AS g, %AGG% AS c',
    'MATCH (a:L)-[:R]->(b:L)<-[:R]-(c:L)-[:R]->(d) RETURN c.k AS g, %AGG% AS c',
    'MATCH (a)<-[:R]-(b:L)-[:R]->(c)<-[:R]-(d:L) RETURN d.k AS g, %AGG% AS c',
    // the start key still works
    'MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L) RETURN a.k AS g, %AGG% AS c',
    // Item 3044: a LIST and a MAP key, which must merge by VALUE. The rung keys its groups by `objectKeyInterner`,
    // not a `valueKey` string per vertex; keyed by the raw value, every vertex's fresh list would be its own group.
    'MATCH (a:L)-[:R]->(x:L)-[:R]->(z:L) RETURN [z.k] AS g, %AGG% AS c',
    'MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L)-[:R]->(d:L) RETURN {k: c.k} AS g, %AGG% AS c',
  ];

  for (const shape of shapes) {
    test(shape.replace('%AGG%', 'count(*)'), () => {
      const text = shape.replace('%AGG%', 'count(*)');
      const oracle = shape.replace('%AGG%', 'sum(1)');

      expect(routesFor(text)).toContain('chainGroupedLevels');
      expect(routesFor(oracle)).not.toContain('chainGroupedLevels');
      expect(bag(query(g, text))).toEqual(bag(query(g, oracle)));
    });
  }

  test('a chain that REPEATS a variable is an equality the recurrence cannot see — answered correctly', () => {
    for (const shape of [
      'MATCH (a:L)-[:R]->(x:L)-[:R]->(a) RETURN x.k AS g, %AGG% AS c',
      'MATCH (a:L)-[:R]->(x)-[:R]->(x) RETURN x.k AS g, %AGG% AS c',
    ]) {
      const text = shape.replace('%AGG%', 'count(*)');

      expect(bag(query(g, text))).toEqual(bag(query(g, shape.replace('%AGG%', 'sum(1)'))));
    }
  });
});
