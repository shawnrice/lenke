/**
 * Item 3300: `walkCountReduce`'s edge-hop `sum` / `mean` folded inline per vertex (`edgeSumFold`), no longer through two
 * materialized arrays. The ROUTE's own value is pinned against an `identity()`-before-the-edge-hop oracle (the route
 * declines it), and its DECLINES are pinned for what `folder` declines: a fraction, a weighted magnitude past 2^53. An
 * edge set with no value answers the generic `null`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { walkCountReduce } from '../../executor/aggregate/walk-count-reduce.js';
import { V, identity, inE, mean, out, outE, sum, toArray, traversal, values } from '../../index.js';

const build = (w: (e: number) => unknown): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
  }

  for (let e = 0; e < 50; e += 1) {
    const value = w(e);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${e % 20}`)!,
      to: g.getVertexById(`v${(e * 7 + 3) % 20}`)!,
      labels: ['E'],
      properties: value === undefined ? {} : { w: value },
    });
  }

  return g;
};

const t = traversal;

const SHAPES = [
  (o: boolean) => t(V(), out('E'), ...(o ? [identity()] : []), inE('E'), values('w'), sum()),
  (o: boolean) => t(V(), out('E'), ...(o ? [identity()] : []), outE('E'), values('w'), mean()),
] as const;

describe('the inline edge sum / mean fold (item 3300)', () => {
  test('integers with nulls and absent values: the route answers the generic value', () => {
    const value = (e: number): unknown => {
      if (e % 7 === 0) {
        return null;
      }

      return e % 9 === 0 ? undefined : (e % 11) - 5;
    };
    const g = build(value);

    for (const mk of SHAPES) {
      const want = toArray(mk(true), g);

      expect(walkCountReduce(mk(true), g)).toBeUndefined();
      expect(walkCountReduce(mk(false), g)).toEqual(want);
      expect(want[0]).not.toBeNull();
    }
  });

  test('no value anywhere: NO ROW, as the generic fold answers (owner ruling Q1, item 3727)', () => {
    const g = build(() => undefined);

    for (const mk of SHAPES) {
      expect(toArray(mk(true), g)).toEqual([]);
      expect(walkCountReduce(mk(false), g)).toEqual([]);
    }
  });

  test('only NULL values: null, as the generic fold answers', () => {
    const g = build(() => null);

    for (const mk of SHAPES) {
      expect(toArray(mk(true), g)).toEqual([null]);
      expect(walkCountReduce(mk(false), g)).toEqual([null]);
    }
  });

  test('declines: a fraction, and a weighted magnitude past 2^53', () => {
    const fraction = build((e) => e + 0.5);
    const huge = build((e) => (e % 2 === 0 ? 2 ** 51 : 1));

    for (const g of [fraction, huge]) {
      for (const mk of SHAPES) {
        expect(walkCountReduce(mk(false), g)).toBeUndefined();
      }
    }
  });
});
