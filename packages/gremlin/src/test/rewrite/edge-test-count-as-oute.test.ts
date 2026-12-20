/**
 * Item 3515: an edge-filtered count spelled `V().outE|inE(L)` or `E()[.hasLabel(L)]` is normalized to the spelling
 * with a fast rung (`edgeTestCountAsOutE`): `V().outE(L)` for ONE label, `E()[.hasLabel(…)]` for none or several. ORACLE: an `identity()` right after the edge step, which
 * the pass declines, so each spelling is answered by its own route. The fixture has two edge labels, edges carrying
 * BOTH, self-loops, a missing and a stored-null `w`, and vertices with no edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeTestCountAsOutE } from '../../executor/index.js';
import {
  E,
  V,
  bothE,
  count,
  eq,
  gt,
  has,
  hasKey,
  hasLabel,
  hasNot,
  effectivePlan,
  identity,
  inE,
  inV,
  outE,
  toArray,
  traversal,
} from '../../index.js';

/** A third label `G`, so that a two-label `hasLabel(E, F)` really narrows `E()`. */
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
    // Every 13th edge is a self-loop.
    const to = e % 13 === 0 ? from : (e * 7 + 3) % 25;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: labelsOf(e),
      properties: props,
    });
  }

  return g;
};

const g = build();

type Tail = [string, () => never[]];

const TAILS: Tail[] = [
  ['has(w, eq(0))', () => [has('w', eq(0))] as never[]],
  ['has(w, gt(2))', () => [has('w', gt(2))] as never[]],
  ['hasKey(w)', () => [hasKey('w')] as never[]],
  ['hasNot(w)', () => [hasNot('w')] as never[]],
  ['has(w, gt(0)).hasKey(w)', () => [has('w', gt(0)), hasKey('w')] as never[]],
];

/** The source kind the rewrite must produce: `V` (`outE`) for one label, `E` otherwise. */
type Head = [string, (gap: boolean) => never[], 'V' | 'E'];
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const HEADS: Head[] = [
  ['V().inE(E)', (o) => [V(), inE('E'), ...gap(o)] as never[], 'V'],
  ['V().inE()', (o) => [V(), inE(), ...gap(o)] as never[], 'E'],
  ['V().inE(E, F)', (o) => [V(), inE('E', 'F'), ...gap(o)] as never[], 'E'],
  ['V().outE()', (o) => [V(), outE(), ...gap(o)] as never[], 'E'],
  ['V().outE(E, F)', (o) => [V(), outE('E', 'F'), ...gap(o)] as never[], 'E'],
  ['E()', (o) => [E(), ...gap(o)] as never[], 'E'],
  ['E().hasLabel(F)', (o) => [E(), hasLabel('F'), ...gap(o)] as never[], 'V'],
  ['E().hasLabel(E, F)', (o) => [E(), hasLabel('E', 'F'), ...gap(o)] as never[], 'E'],
];

describe('an edge-filtered count spelled from heads or E() is the outE count (item 3515)', () => {
  for (const [hn, head, target] of HEADS) {
    for (const [tn, tail] of TAILS) {
      test(`${hn}.${tn}.count()`, () => {
        const fast = traversal(...head(false), ...tail(), count());
        const slow = traversal(...head(true), ...tail(), count());

        expect(edgeTestCountAsOutE(fast).steps[0].kind).toBe(target);
        expect(toArray(fast, g)).toEqual(toArray(slow, g));
      });
    }
  }

  test('the planner applies it (a route choice is answer-equivalent, so it needs its own pin)', () => {
    const kinds = (t: ReturnType<typeof traversal>) =>
      effectivePlan(t, g, false).steps.map((s) => s.kind);

    expect(kinds(traversal(V(), inE('E'), has('w', eq(0)), count()))).not.toContain('inE');
    expect(kinds(traversal(V(), outE(), has('w', eq(0)), count()))[0]).toBe('E');
  });

  test('the rewrite keeps the labels and the tests', () => {
    const many = edgeTestCountAsOutE(traversal(V(), inE('E', 'F'), has('w', eq(0)), count()));
    const one = edgeTestCountAsOutE(traversal(E(), hasLabel('F'), hasKey('w'), count()));

    expect(many.steps.map((s) => s.kind)).toEqual(['E', 'hasLabel', 'has', 'count']);
    expect((many.steps[1] as unknown as { labels: string[] }).labels).toEqual(['E', 'F']);
    expect(one.steps.map((s) => s.kind)).toEqual(['V', 'outE', 'hasKey', 'count']);
    expect((one.steps[1] as unknown as { labels: string[] }).labels).toEqual(['F']);
  });

  test('declines: bothE, a move step, no test, V(ids), a non-count end, and the target spellings', () => {
    const declined = [
      traversal(V(), bothE('E'), has('w', eq(0)), count()),
      traversal(V(), inE('E'), has('w', eq(0)), inV(), count()),
      traversal(V(), inE('E'), count()),
      traversal(V('v1'), inE('E'), has('w', eq(0)), count()),
      traversal(V(), inE('E'), has('w', eq(0))),
      // Already the target spelling: returned as is.
      traversal(V(), outE('E'), has('w', eq(0)), count()),
      traversal(E(), has('w', eq(0)), count()),
      traversal(E(), hasLabel('E', 'F'), has('w', eq(0)), count()),
    ];

    for (const plan of declined) {
      expect(edgeTestCountAsOutE(plan)).toBe(plan);
    }
  });

  test('not vacuous: the labels and the tests change the counts', () => {
    const n = (t: ReturnType<typeof traversal>) => toArray(t, g)[0];

    expect(n(traversal(E(), hasLabel('E', 'F'), hasKey('w'), count()))).not.toBe(
      n(traversal(E(), hasKey('w'), count())),
    );

    expect(n(traversal(E(), hasLabel('F'), has('w', eq(0)), count()))).not.toBe(
      n(traversal(E(), has('w', eq(0)), count())),
    );
    expect(n(traversal(V(), inE('E'), hasNot('w'), count()))).not.toBe(
      n(traversal(V(), inE('E'), hasKey('w'), count())),
    );
  });
});
