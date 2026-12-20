/**
 * Item 3516: `E()[.hasLabel(L…)].<edge tests>+.count()` in one pass over the edges (`edgeSourceTestCount`). ORACLE: an
 * `identity()` after the source, which the rung (and item 3515's normalization) declines. The fixture has three edge
 * labels, edges carrying two of them, self-loops, and a missing and a stored-null `w`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeSourceTestCount } from '../../executor/aggregate/edge-step-reduce.js';
import { run } from '../../executor/index.js';
import {
  E,
  count,
  eq,
  gt,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  toArray,
  traversal,
  values,
} from '../../index.js';

const labelsOf = (e: number): string[] => {
  if (e % 8 === 0) {
    return ['E', 'F'];
  }

  if (e % 5 === 1) {
    return ['G'];
  }

  return [e % 3 === 0 ? 'F' : 'E'];
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
  }

  for (let e = 0; e < 90; e += 1) {
    const props: Record<string, unknown> = {};

    if (e % 7 !== 3) {
      props.w = e % 11 === 5 ? null : e % 5;
    }

    const from = e % 25;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${e % 13 === 0 ? from : (e * 7 + 3) % 25}`)!,
      labels: labelsOf(e),
      properties: props,
    });
  }

  return g;
};

const g = build();

const TAILS: [string, () => never[]][] = [
  ['has(w, eq(0))', () => [has('w', eq(0))] as never[]],
  ['has(w, gt(2))', () => [has('w', gt(2))] as never[]],
  ['hasKey(w)', () => [hasKey('w')] as never[]],
  ['hasNot(w)', () => [hasNot('w')] as never[]],
  // The SECOND test narrows (`hasKey(w)` alone keeps every non-missing `w`).
  ['hasKey(w).has(w, eq(0))', () => [hasKey('w'), has('w', eq(0))] as never[]],
];

const HEADS: [string, (o: boolean) => never[]][] = [
  ['E()', (o) => [E(), ...(o ? [identity()] : [])] as never[]],
  ['E().hasLabel(F)', (o) => [E(), ...(o ? [identity()] : []), hasLabel('F')] as never[]],
  ['E().hasLabel(E, F)', (o) => [E(), ...(o ? [identity()] : []), hasLabel('E', 'F')] as never[]],
];

describe('an E() source with edge tests counted in one pass (item 3516)', () => {
  for (const [hn, head] of HEADS) {
    for (const [tn, tail] of TAILS) {
      test(`${hn}.${tn}.count()`, () => {
        const fast = traversal(...head(false), ...tail(), count());
        const slow = traversal(...head(true), ...tail(), count());
        const want = toArray(slow, g);

        expect(edgeSourceTestCount(fast, g)).toEqual(want);
        expect(edgeSourceTestCount(slow, g)).toBeUndefined();
        expect(toArray(fast, g)).toEqual(want);
      });
    }
  }

  test('THE ROUTE: run answers the unlabelled spelling through it', () => {
    const plan = traversal(E(), has('w', eq(0)), count());

    expect([...run(plan as never, g)]).toEqual(edgeSourceTestCount(plan, g)!);
  });

  test('declines: no test, a non-test step, a non-count end', () => {
    for (const plan of [
      traversal(E(), count()),
      traversal(E(), values('w'), count()),
      traversal(E(), has('w', eq(0))),
    ]) {
      expect(edgeSourceTestCount(plan, g)).toBeUndefined();
    }
  });

  test('not vacuous: the labels and the tests change the counts', () => {
    const n = (t: ReturnType<typeof traversal>) => toArray(t, g)[0];

    expect(n(traversal(E(), hasLabel('E', 'F'), hasKey('w'), count()))).not.toBe(
      n(traversal(E(), hasKey('w'), count())),
    );
    expect(n(traversal(E(), has('w', gt(0)), hasKey('w'), count()))).not.toBe(
      n(traversal(E(), hasKey('w'), count())),
    );
  });
});
