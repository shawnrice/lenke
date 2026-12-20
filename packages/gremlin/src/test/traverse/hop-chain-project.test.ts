/**
 * Item 2910 — `project(keys…).by(…)` as a hop-chain projection, for bys needing no graph or run context:
 * none / `identity` (the far vertex itself) or a property key (omitted from the row when absent).
 *
 * Oracle: `identity()` before `project(...)` declines the whole chain, so the generic `projectStep`
 * answers. Rows compare as a multiset of JSON. Also checked directly: fresh row objects, identity
 * yielding the very vertex the generic path yields, and a `by(traversal)` DECLINING the route.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { CURSOR_CHUNK } from '../../executor/routes/walk-cursor.js';
import { hopChainValuesShortcut } from '../../executor/traverse/hop-chain-values.js';
import { V, count, identity, out, project, toArray, traversal, values } from '../../index.js';

const build = (m: number, fan: readonly number[]): Graph => {
  const g = new Graph();

  for (let i = 0; i < m; i += 1) {
    const props: Record<string, unknown> = { z: i };

    if (i % 5 !== 0) {
      props.k = `k${i}`;
    }

    if (i % 7 !== 0) {
      props.n = i % 11 === 0 ? null : i;
    }

    g.addVertex({ id: `v${i}`, labels: ['A'], properties: props });
  }

  for (let i = 0; i < m; i += 1) {
    for (const d of fan) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 13 + d * 31) % m}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const small = build(66, [1, 2]);
const hops = (k: number) => Array.from({ length: k }, () => out('E'));
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('project() as a hop-chain projection (item 2910)', () => {
  const FORMS: [string, () => unknown][] = [
    ["project('a').by('k')", () => project('a').by('k')],
    ["project('a', 'b').by('k').by('n')", () => project('a', 'b').by('k').by('n')],
    ["project('a', 'v').by('n')  (v: identity)", () => project('a', 'v').by('n')],
    ["project('x', 'y').by('nope').by('z')", () => project('x', 'y').by('nope').by('z')],
    ["project('v')  (identity)", () => project('v')],
  ];

  for (const depth of [2, 3]) {
    for (const [name, make] of FORMS) {
      test(`${depth} hops, ${name}: the generic rows as a multiset`, () => {
        const fused = toArray(traversal(V(), ...hops(depth), make() as never), small);
        const generic = toArray(traversal(V(), ...hops(depth), identity(), make() as never), small);

        expect(fused.length).toBeGreaterThan(0);
        expect(bag(fused)).toStrictEqual(bag(generic));
      });
    }
  }

  test('rows are fresh objects; an absent key is OMITTED; identity is the vertex itself', () => {
    const rows = toArray(traversal(V(), ...hops(2), project('a', 'v').by('k')), small) as Record<
      string,
      unknown
    >[];

    expect(new Set(rows).size).toBe(rows.length);
    expect(rows.some((r) => !('a' in r))).toBe(true);
    expect(rows.every((r) => r.v === small.getVertexById(String((r.v as { id: string }).id)))).toBe(
      true,
    );
  });

  test('THE ROUTE: key / identity bys take the walk, a traversal by declines it', () => {
    expect(
      hopChainValuesShortcut(traversal(V(), out('E'), out('E'), project('a').by('k')), small),
    ).toBeDefined();
    expect(
      hopChainValuesShortcut(
        traversal(V(), out('E'), out('E'), project('a').by(values('k'))),
        small,
      ),
    ).toBeUndefined();
  });

  test('count over it and a run across cursor chunks match the generic path', () => {
    const large = build(300, [1, 2, 3, 4]);
    const fused = toArray(traversal(V(), ...hops(3), project('a', 'b').by('k').by('n')), large);
    const generic = toArray(
      traversal(V(), ...hops(3), identity(), project('a', 'b').by('k').by('n')),
      large,
    );

    expect(fused.length).toBeGreaterThan(CURSOR_CHUNK * 4);
    expect(bag(fused)).toStrictEqual(bag(generic));
    expect(toArray(traversal(V(), ...hops(3), project('a').by('k'), count()), large)).toStrictEqual(
      [fused.length],
    );
  });
});
