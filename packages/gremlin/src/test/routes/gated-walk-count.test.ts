/**
 * Item 3292: vertex gates BETWEEN hops folded into the dense per-level walk weights. ORACLE: an `identity()` after the
 * first hop (the route declines it). The ROUTE's own value is compared, and the full run. The fixture has the key
 * missing, a stored null, two labels, parallel edges and a self-loop; the second graph carries a two-label edge, where
 * an untyped hop must decline.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { denseWeights } from '../../executor/branch/degree-where-count.js';
import { gatedWalkCount } from '../../executor/routes/gated-walk-count.js';
import {
  V,
  both,
  count,
  gt,
  has,
  hasKey,
  hasLabel,
  hasNot,
  identity,
  in_,
  out,
  toArray,
  traversal,
} from '../../index.js';

const build = (multi: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 26; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 5 === 1) {
      props.n = null;
    } else if (i % 3 !== 2) {
      props.n = i;
    }

    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: multi && e === 4 ? ['E', 'F'] : ['E'],
      properties: {},
    });
  };

  for (let i = 0; i < 26; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      edge(i, (i * 7 + j * 5 + 1) % 26);
    }
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const t = traversal;

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out.hasKey.out.hasKey',
    (o) => t(V(), out('E'), ...id(o), hasKey('n'), out('E'), hasKey('n'), count()),
  ],
  [
    'out.has(gt).out.out',
    (o) => t(V(), out('E'), ...id(o), has('n', gt(9)), out('E'), out('E'), count()),
  ],
  ['in.hasNot.both', (o) => t(V(), in_('E'), ...id(o), hasNot('n'), both('E'), count())],
  [
    'hasLabel(Q) start, out.hasLabel(Q).hasKey.in',
    (o) => t(V(), hasLabel('Q'), out('E'), ...id(o), hasLabel('Q'), hasKey('n'), in_('E'), count()),
  ],
  ['untyped out.hasKey.out', (o) => t(V(), out(), ...id(o), hasKey('n'), out(), count())],
  // Item 3335: an END-ONLY property gate from a LABELLED start (the end-filtered routes were slow there).
  [
    'hasLabel(Q) start, out.has(gt) at the end',
    (o) => t(V(), hasLabel('Q'), out('E'), ...id(o), has('n', gt(9)), count()),
  ],
  [
    'hasLabel(Q) start, out.out.hasKey at the end',
    (o) => t(V(), hasLabel('Q'), out('E'), out('E'), ...id(o), hasKey('n'), count()),
  ],
  [
    'hasLabel(P) start, in.hasNot.has(gt) at the end',
    (o) => t(V(), hasLabel('P'), in_('E'), ...id(o), hasNot('n'), count()),
  ],
];

describe('vertex gates between hops as dense walk weights (item 3292)', () => {
  for (const multi of [false, true]) {
    const g = build(multi);

    for (const [name, mk] of SHAPES) {
      test(`${name}${multi ? ' [multi-label graph]' : ''}`, () => {
        const want = toArray(mk(true), g);
        const got = gatedWalkCount(mk(false), g, denseWeights);
        // Item 2987's refusal: an untyped hop on the multi-label graph declines, there only.
        const mayDecline = multi && name.startsWith('untyped');

        expect(gatedWalkCount(mk(true), g, denseWeights)).toBeUndefined();
        expect(mayDecline ? (got ?? want) : got).toEqual(want);
        expect(toArray(mk(false), g)).toEqual(want);
      });
    }
  }

  test('not vacuous: the mid-walk gate changes the count', () => {
    const g = build(false);
    const [gated] = toArray(SHAPES[0][1](true), g) as number[];
    const [endOnly] = toArray(t(V(), out('E'), out('E'), hasKey('n'), count()), g) as number[];

    expect(gated).toBeGreaterThan(0);
    expect(gated).toBeLessThan(endOnly);
  });

  test('declines: an end gate only (unlabelled start, or a label gate at the end), a leading gate, one hop, a non-gate step', () => {
    const g = build(false);

    for (const plan of [
      t(V(), out('E'), out('E'), hasKey('n'), count()),
      t(V(), hasKey('n'), out('E'), out('E'), count()),
      t(V(), out('E'), hasKey('n'), count()),
      t(V(), out('E'), hasKey('n'), identity(), out('E'), count()),
      // Item 3335: a LABEL gate at the end keeps item 3134's mask, alone or beside a property gate.
      t(V(), hasLabel('Q'), out('E'), hasLabel('Q'), count()),
      t(V(), hasLabel('Q'), out('E'), hasKey('n'), hasLabel('Q'), count()),
    ]) {
      expect(gatedWalkCount(plan, g, denseWeights)).toBeUndefined();
    }
  });
});
