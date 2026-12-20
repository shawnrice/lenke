/**
 * Item 3533: `V().hasLabel(L).values(k)` scans the label's own BUCKET (`labelBucketValues`), with a generator, `drain`
 * and a cursor, and `scanValuesResidual` admits the three-step prefix, so its residuals (`sum`, a capped `order`,
 * `fold`, `count`, `groupCount`) ride the scan instead of the label-seeded traverser pipeline. ORACLE: an `identity()`
 * after `values(k)`. The fixture carries vertices with the label among others, missing and stored-null values, and a
 * label bucket larger than one cursor buffer.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { nodeValuesShortcut, scanValuesResidual } from '../../executor/routes/node-values.js';
import { CURSOR_CHUNK, drainCursor } from '../../executor/routes/walk-cursor.js';
import {
  Order,
  V,
  count,
  fold,
  groupCount,
  hasLabel,
  identity,
  limit,
  order,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N = CURSOR_CHUNK * 3;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const labels = ['P'];

    if (i % 2 === 0) {
      labels.push('A');
    }

    if (i % 3 === 0) {
      labels.push('B');
    }

    const props: Record<string, unknown> = {};

    if (i % 7 === 3) {
      // absent
    } else if (i % 11 === 5) {
      props.k = null;
    } else {
      props.k = (i * 37) % 501;
    }

    g.addVertex({ id: `v${i}`, labels, properties: props });
  }

  return g;
};

const g = build();
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const RESIDUALS: [string, (label: string, o: boolean) => ReturnType<typeof traversal>][] = [
  ['values(k)', (l, o) => traversal(V(), hasLabel(l), values('k'), ...gap(o))],
  ['sum()', (l, o) => traversal(V(), hasLabel(l), values('k'), ...gap(o), sum())],
  [
    'order().limit(6)',
    (l, o) => traversal(V(), hasLabel(l), values('k'), ...gap(o), order(), limit(6)),
  ],
  [
    'order(desc).limit(4)',
    (l, o) => traversal(V(), hasLabel(l), values('k'), ...gap(o), order().by(Order.desc), limit(4)),
  ],
  ['fold()', (l, o) => traversal(V(), hasLabel(l), values('k'), ...gap(o), fold())],
  ['count()', (l, o) => traversal(V(), hasLabel(l), values('k'), ...gap(o), count())],
];

describe('V().hasLabel(L).values(k) from the label bucket (item 3533)', () => {
  for (const label of ['A', 'B', 'P']) {
    for (const [name, mk] of RESIDUALS) {
      test(`hasLabel(${label}).${name} answers as its oracle`, () => {
        expect(JSON.stringify(toArray(mk(label, false), g))).toBe(
          JSON.stringify(toArray(mk(label, true), g)),
        );
      });
    }

    test(`hasLabel(${label}).values(k).groupCount() answers as its oracle (entries in order)`, () => {
      const entries = (t: ReturnType<typeof traversal>) =>
        JSON.stringify([...(toArray(t, g)[0] as Map<unknown, number>)]);

      expect(entries(traversal(V(), hasLabel(label), values('k'), groupCount()))).toBe(
        entries(traversal(V(), hasLabel(label), values('k'), identity(), groupCount())),
      );
    });
  }

  test('THE ROUTE: the label scan answers the prefix and the residual split, with a resuming cursor', () => {
    const walk = nodeValuesShortcut(traversal(V(), hasLabel('A'), values('k')), g)!;

    expect(walk.cursor).toBeDefined();

    const viaCursor = drainCursor(walk.cursor!());

    expect(viaCursor.length).toBeGreaterThan(CURSOR_CHUNK);
    expect(viaCursor).toEqual([...walk]);
    expect(viaCursor).toEqual(walk.drain!());
    expect(
      scanValuesResidual(traversal(V(), hasLabel('A'), values('k'), sum()), g)?.rest,
    ).toHaveLength(1);
  });

  test('declines: two labels', () => {
    expect(nodeValuesShortcut(traversal(V(), hasLabel('A', 'B'), values('k')), g)).toBeUndefined();
  });

  test('not vacuous: the labels select different vertices', () => {
    expect(toArray(traversal(V(), hasLabel('A'), values('k'), count()), g)).not.toEqual(
      toArray(traversal(V(), hasLabel('B'), values('k'), count()), g),
    );
  });
});
