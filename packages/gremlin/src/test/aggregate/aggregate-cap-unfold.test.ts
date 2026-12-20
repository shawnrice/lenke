/**
 * Item 3256: `<pure prefix>.aggregate(x).cap(x).unfold().<stream-only tail>` is normalized to `<prefix>.<tail>`.
 * ORACLE: an `identity()` between `cap` and `unfold`, which the pass does not fold. The fixture has a list-valued
 * property (one unfold level must keep it whole), missing keys and repeated values.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeAggregateCapUnfold } from '../../executor/aggregate/aggregate-cap-unfold.js';
import {
  V,
  aggregate,
  cap,
  count,
  dedupe,
  filter,
  gt,
  hasLabel,
  identity,
  is,
  max,
  out,
  outE,
  path,
  store,
  sum,
  toArray,
  traversal,
  unfold,
  values,
  withoutBag,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = { l: [i, i + 1] };

    if (i % 4 !== 0) {
      props.n = i % 7;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % 30}`)!,
        labels: ['E'],
        properties: { w: i },
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

// Item 3260: every shape runs under `store` as well as `aggregate`.
let collect: (key: string) => ReturnType<typeof aggregate> = aggregate;

const acu = (o: boolean): never[] => [collect('x'), cap('x'), ...id(o), unfold()] as never[];

const SHAPES: [string, Mk][] = [
  ['out().aggregate.cap.unfold.count()', (o) => traversal(V(), out('E'), ...acu(o), count())],
  ['values(n) … sum()', (o) => traversal(V(), out('E'), values('n'), ...acu(o), sum())],
  ['values(n) … dedup().count()', (o) => traversal(V(), values('n'), ...acu(o), dedupe(), count())],
  ['values(l) … (list values stay whole)', (o) => traversal(V(), values('l'), ...acu(o))],
  [
    'values(l) … unfold().max() (a second unfold)',
    (o) => traversal(V(), values('l'), ...acu(o), unfold(), max()),
  ],
  [
    'outE().values(w) … is(gt(10)).count()',
    (o) => traversal(V(), outE('E'), values('w'), ...acu(o), is(gt(10)), count()),
  ],
  ['hasLabel(Z) … count() (empty)', (o) => traversal(V(), hasLabel('Z'), ...acu(o), count())],
];

describe('aggregate(x).cap(x).unfold() is dropped (item 3256)', () => {
  const g = build();

  test('declines a prefix that READS x (conservative: TS fills the bag at the barrier, so the answer agrees today)', () => {
    const plan = traversal(
      V(),
      out('E'),
      filter(withoutBag('x')),
      aggregate('x'),
      cap('x'),
      unfold(),
      count(),
    );
    const dropped = traversal(V(), out('E'), filter(withoutBag('x')), count());

    expect(normalizeAggregateCapUnfold(plan)).toBe(plan);
    // Probed: equal, because the bag is filled only once the barrier has drained the prefix. A lazily filled bag
    // (TinkerPop's per-traverser `aggregate(local)`) would not agree, which is why the reader is refused.
    expect(toArray(plan, g)).toEqual(toArray(dropped, g));
  });

  for (const [step, using] of [
    ['aggregate', aggregate],
    ['store', store],
  ] as const) {
    for (const [name, mk] of SHAPES) {
      test(`${name} [${step}]`, () => {
        collect = using;

        const plan = mk(false);
        const oracle = mk(true);

        expect(plan.steps.some((s) => s.kind === step)).toBe(true);
        expect(normalizeAggregateCapUnfold(plan)).not.toBe(plan);
        expect(normalizeAggregateCapUnfold(oracle)).toBe(oracle);
        expect(JSON.stringify(toArray(plan, g))).toBe(JSON.stringify(toArray(oracle, g)));
      });
    }
  }

  test('declines: another key capped, a path tail, and a side-effect reader in the prefix', () => {
    for (const plan of [
      traversal(V(), out('E'), aggregate('x'), cap('y'), unfold(), count()),
      traversal(V(), out('E'), aggregate('x'), cap('x'), unfold(), path()),
    ]) {
      expect(normalizeAggregateCapUnfold(plan)).toBe(plan);
    }
  });
});
