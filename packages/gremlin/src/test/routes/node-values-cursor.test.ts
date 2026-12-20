/**
 * Item 3532: `nodeValuesShortcut`'s value scan offers a CURSOR (item 2900's protocol), which the cursor-first consumers
 * (top-k, the folds, `groupCount`) take instead of the generator. The fixture is larger than one cursor buffer
 * (`CURSOR_CHUNK`), so the cursor must RESUME across calls, and carries missing and stored-null values. ORACLE: an
 * `identity()` after `values(k)`, which no scan rung takes.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { nodeValuesShortcut } from '../../executor/routes/node-values.js';
import { CURSOR_CHUNK, drainCursor } from '../../executor/routes/walk-cursor.js';
import {
  Order,
  V,
  fold,
  groupCount,
  identity,
  limit,
  max,
  order,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N = CURSOR_CHUNK * 2 + 1808;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 7 === 3) {
      // absent
    } else if (i % 11 === 5) {
      props.k = null;
    } else {
      props.k = (i * 37) % 1001;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  return g;
};

const g = build();

describe('the value scan cursor (item 3532)', () => {
  test("the cursor yields the iterator's values, in order, across several buffers", () => {
    const walk = nodeValuesShortcut(traversal(V(), values('k')), g)!;

    expect(walk.cursor).toBeDefined();

    const viaCursor = drainCursor(walk.cursor!());

    expect(viaCursor.length).toBeGreaterThan(CURSOR_CHUNK);
    expect(viaCursor).toEqual([...walk]);
    expect(viaCursor).toContain(null);
  });

  const SHAPES: [string, (o: boolean) => ReturnType<typeof traversal>][] = [
    [
      'order().limit(5)',
      (o) =>
        traversal(V(), values('k'), ...((o ? [identity()] : []) as never[]), order(), limit(5)),
    ],
    [
      'order(desc).limit(7)',
      (o) =>
        traversal(
          V(),
          values('k'),
          ...((o ? [identity()] : []) as never[]),
          order().by(Order.desc),
          limit(7),
        ),
    ],
    ['sum()', (o) => traversal(V(), values('k'), ...((o ? [identity()] : []) as never[]), sum())],
    ['max()', (o) => traversal(V(), values('k'), ...((o ? [identity()] : []) as never[]), max())],
    ['fold()', (o) => traversal(V(), values('k'), ...((o ? [identity()] : []) as never[]), fold())],
  ];

  for (const [name, mk] of SHAPES) {
    test(`V().values(k).${name} answers as its oracle`, () => {
      expect(JSON.stringify(toArray(mk(false), g))).toBe(JSON.stringify(toArray(mk(true), g)));
    });
  }

  test('V().values(k).groupCount() answers as its oracle (entries in order)', () => {
    const entries = (t: ReturnType<typeof traversal>) =>
      JSON.stringify([...(toArray(t, g)[0] as Map<unknown, number>)]);

    expect(entries(traversal(V(), values('k'), groupCount()))).toBe(
      entries(traversal(V(), values('k'), identity(), groupCount())),
    );
  });
});
