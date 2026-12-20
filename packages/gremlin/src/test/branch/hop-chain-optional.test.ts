/**
 * Item 2917 — `optional(values(key))` as a hop-chain projection: the far vertex's value at `key` when the
 * key is in its bag, otherwise THE VERTEX ITSELF.
 *
 * Oracle: `identity()` before the `optional` declines the whole chain, so `optionalStep` answers. Rows
 * compare as a multiset (vertices serialize as id + labels + properties). Checked directly: the fallback
 * row IS the vertex object, a stored `null` and a stored `undefined` are both IN the bag and so are emitted,
 * not replaced by the vertex (item 2916's open question is about `present` gates, and this fusion does not
 * use one), and the route declines anything but one single-key `values`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { hopChainValuesShortcut } from '../../executor/traverse/hop-chain-values.js';
import {
  V,
  count,
  identity,
  optional,
  out,
  pipe,
  is,
  gt,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();
const M = 50;

const propsOf = (i: number): Record<string, unknown> => {
  switch (i % 4) {
    case 0:
      return { z: i };
    case 1:
      return { z: null };
    case 2:
      return { z: undefined };
    default:
      return { other: i };
  }
};

for (let i = 0; i < M; i += 1) {
  g.addVertex({ id: `v${i}`, labels: ['T'], properties: propsOf(i) });
}

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + d * 3) % M}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const hops = (k: number) => Array.from({ length: k }, () => out('E'));
const bag = (rows: readonly unknown[]): string[] =>
  rows.map((r) => (r === undefined ? 'UNDEFINED' : JSON.stringify(r))).toSorted();

describe('optional(values(key)) as a hop-chain projection (item 2917)', () => {
  for (const depth of [2, 3]) {
    test(`${depth} hops: rows and count match the generic path`, () => {
      const fused = toArray(traversal(V(), ...hops(depth), optional(values('z'))), g);
      const generic = toArray(traversal(V(), ...hops(depth), identity(), optional(values('z'))), g);

      expect(bag(fused)).toStrictEqual(bag(generic));
      expect(
        toArray(traversal(V(), ...hops(depth), optional(values('z')), count()), g),
      ).toStrictEqual([generic.length]);
    });
  }

  test('the fallback row is the vertex itself; a stored null is a value, a written undefined is absent', () => {
    const rows = toArray(traversal(V(), ...hops(2), optional(values('z'))), g);
    const vertices = rows.filter((r) => r !== null && typeof r === 'object');

    expect(vertices.length).toBeGreaterThan(0);
    expect(vertices.every((v) => g.getVertexById((v as { id: string }).id) === v)).toBe(true);
    expect(rows).toContain(null);
    // A `z` written as `undefined` is ABSENT since item 3696 (owner ruling 2026-12-09): the vertex falls back to itself.
    expect(rows).not.toContain(undefined);
  });

  test('THE ROUTE: only one single-key values', () => {
    const route = (step: unknown) =>
      hopChainValuesShortcut(traversal(V(), out('E'), out('E'), step as never), g);

    expect(route(optional(values('z')))).toBeDefined();
    expect(route(optional(values('z', 'other')))).toBeUndefined();
    expect(route(optional(out('E')))).toBeUndefined();
    expect(route(optional(pipe(values('z'), is(gt(3)))))).toBeUndefined();
  });
});
