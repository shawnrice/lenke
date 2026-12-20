/**
 * Item 3511: `E()[.hasLabel(L)].values(k).<sum|mean|min|max>()` as one fold over the edges (`edgeSourceReduce`).
 * ORACLE: an `identity()` before the reducer, which the rung declines, so the generic pipeline answers. The fold runs
 * in the generic walk's own edge order. The fixture has two labels and a multi-label edge, a missing `w`, a stored
 * null, integers that differ by label and -0; a second graph holds a STRING `w`, which must decline and raise as the
 * generic path does. A FRACTIONAL value declines (`folder`'s exactness rule) and still answers generically.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeSourceReduce } from '../../executor/aggregate/edge-step-reduce.js';
import { folder } from '../../executor/aggregate/walk-count-reduce.js';
import { run } from '../../executor/index.js';
import {
  E,
  V,
  hasLabel,
  identity,
  inE,
  max,
  mean,
  min,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (bad: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
  }

  for (let e = 0; e < 60; e += 1) {
    const props: Record<string, unknown> = {};

    if (e % 7 === 3) {
      // absent
    } else if (e % 11 === 5) {
      props.w = null;
    } else if (e === 17) {
      props.w = -0;
    } else if (bad && e === 22) {
      props.w = 'x';
    } else {
      // Integers that differ by label (`folder` declines a non-integer: item 3300's exactness rule), so the label
      // narrows every extremum.
      props.w = e % 3 === 0 ? e % 5 : e % 13;
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${e % 20}`)!,
      to: g.getVertexById(`v${(e * 7 + 3) % 20}`)!,
      labels: e % 9 === 0 ? ['E', 'F'] : [e % 3 === 0 ? 'F' : 'E'],
      properties: props,
    });
  }

  return g;
};

const g = build(false);
const bad = build(true);

type Mk = (o: boolean) => ReturnType<typeof traversal>;
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  ['E().values(w).sum()', (o) => traversal(E(), values('w'), ...gap(o), sum())],
  ['E().values(w).mean()', (o) => traversal(E(), values('w'), ...gap(o), mean())],
  [
    'E().hasLabel(F).values(w).max()',
    (o) => traversal(E(), hasLabel('F'), values('w'), ...gap(o), max()),
  ],
  [
    'E().hasLabel(E).values(w).min()',
    (o) => traversal(E(), hasLabel('E'), values('w'), ...gap(o), min()),
  ],
  [
    'E().hasLabel(E).values(w).sum() (the string sits on an E edge)',
    (o) => traversal(E(), hasLabel('E'), values('w'), ...gap(o), sum()),
  ],
  [
    'E().values(nope).sum() (no value at all)',
    (o) => traversal(E(), values('nope'), ...gap(o), sum()),
  ],
];

const outcome = (graph: Graph, t: ReturnType<typeof traversal>): string => {
  try {
    return JSON.stringify(toArray(t, graph));
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

describe('an E() source reduced in one fold over the edges (item 3511)', () => {
  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(edgeSourceReduce(mk(false), g)).toBeDefined();
      expect(edgeSourceReduce(mk(true), g)).toBeUndefined();
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });

    test(`${name} with a string w raises as the generic path does`, () => {
      expect(outcome(bad, mk(false))).toBe(outcome(bad, mk(true)));
    });
  }

  test('V().inE(E).values(w).sum() (normalized to an E() source) answers as its oracle', () => {
    expect(toArray(traversal(V(), inE('E'), values('w'), sum()), g)).toEqual(
      toArray(traversal(V(), inE('E'), values('w'), identity(), sum()), g),
    );
  });

  test('a two-label hasLabel declines (one bucket would miss the other label) and still answers', () => {
    const plan = traversal(E(), hasLabel('E', 'F'), values('w'), sum());

    expect(edgeSourceReduce(plan, g)).toBeUndefined();
    expect(toArray(plan, g)).toEqual(
      toArray(traversal(E(), hasLabel('E', 'F'), values('w'), identity(), sum()), g),
    );
  });

  test('a fractional value declines (folder keeps its folds exact) and the answer is the generic one', () => {
    const f = new Graph();
    const a = f.addVertex({ id: 'a', labels: ['P'], properties: {} });

    f.addEdge({ id: 'x', from: a, to: a, labels: ['E'], properties: { w: 0.5 } });
    f.addEdge({ id: 'y', from: a, to: a, labels: ['E'], properties: { w: 2 } });

    expect(edgeSourceReduce(traversal(E(), values('w'), sum()), f)).toBeUndefined();
    expect(toArray(traversal(E(), values('w'), sum()), f)).toEqual([2.5]);
  });

  test('folder declines once the total magnitude REACHES 2^53 (item 3521: 2^53 + 1 rounds back to 2^53)', () => {
    const f = folder('w', 'sum');

    expect(f.add({ w: 2 ** 52 }, 1)).toBe(true);
    expect(f.add({ w: 2 ** 52 - 1 }, 1)).toBe(true);
    expect(f.add({ w: 1 }, 1)).toBe(false);
  });

  test('not vacuous: the string really reaches the sum, and the label narrows the max', () => {
    expect(outcome(bad, traversal(E(), values('w'), sum()))).toStartWith('raised');
    expect(toArray(traversal(E(), hasLabel('F'), values('w'), max()), g)).not.toEqual(
      toArray(traversal(E(), values('w'), max()), g),
    );
    expect(edgeSourceReduce(traversal(E(), values('w'), sum()), g)).toEqual([
      ...run(traversal(E(), values('w'), identity(), sum()) as never, g),
    ]);
  });
});
