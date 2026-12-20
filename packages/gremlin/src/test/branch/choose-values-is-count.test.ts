/**
 * Item 3289: `<hops>.choose(values(k).is(P)[.is(Q)], A[, B]).count()` takes item 3258's weighted arm count, reading the
 * test as `hasKey(k)` + `has(k, P)`. ORACLE: the same test with an `identity()` appended (the route declines it). The
 * ROUTE's own value is compared, and the full run. The fixture has the key missing, a stored null, strings and numbers,
 * and the `neq` that a missing key satisfies under `has` but not under `values(k).is`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { chooseArmCount } from '../../executor/branch/choose-arm-count.js';
import { denseWeights } from '../../executor/branch/degree-where-count.js';
import {
  V,
  choose,
  constant,
  count,
  gt,
  identity,
  in_,
  is,
  lt,
  neq,
  out,
  toArray,
  traversal,
  values,
  within,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const N_OF = [5, null, 'b', 12, 0, 7, 'a', 12, 3];

  for (let i = 0; i < 27; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 4 !== 1) {
      props.n = N_OF[i % N_OF.length];
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  let e = 0;

  for (let i = 0; i < 27; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 2) % 27}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const t = traversal;

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const testOf = (o: boolean, ...preds: Parameters<typeof is>[0][]) =>
  t(values('n'), ...preds.map((p) => is(p)), ...(o ? [identity()] : []));

const SHAPES: [string, Mk][] = [
  [
    'gt, out / in',
    (o) => t(V(), out('E'), choose(testOf(o, gt(4)), t(out('E')), t(in_('E'))), count()),
  ],
  [
    'neq (a missing key must NOT take then)',
    (o) => t(V(), out('E'), choose(testOf(o, neq(12)), t(out('E')), t(constant(0))), count()),
  ],
  [
    'within, no else',
    (o) =>
      t(V(), out('E'), out('E'), choose(testOf(o, within(['a', 0, 12])), t(out('E'))), count()),
  ],
  [
    'two is steps',
    (o) => t(V(), choose(testOf(o, gt(2), lt(12)), t(values('n')), t(out('E'))), count()),
  ],
];

describe('a choose on values(k).is(P) as a weighted arm count (item 3289)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const want = toArray(mk(true), g);

      expect(chooseArmCount(mk(false), g, denseWeights)).toEqual(want);
      expect(chooseArmCount(mk(true), g, denseWeights)).toBeUndefined();
      expect(toArray(mk(false), g)).toEqual(want);
    });
  }

  test('not vacuous: neq takes then on some and else on others, and a missing key is reached', () => {
    const yes = toArray(t(V(), out('E'), values('n'), is(neq(12)), count()), g)[0] as number;
    const all = toArray(t(V(), out('E'), count()), g)[0] as number;
    const keyed = toArray(t(V(), out('E'), values('n'), count()), g)[0] as number;

    expect(yes).toBeGreaterThan(0);
    expect(keyed).toBeLessThan(all);
  });

  test('declines: a prototype key, a values with two keys', () => {
    for (const plan of [
      t(V(), out('E'), choose(t(values('toString'), is(neq(1))), t(out('E'))), count()),
      t(V(), out('E'), choose(t(values('n', 'm'), is(gt(1))), t(out('E'))), count()),
    ]) {
      expect(chooseArmCount(plan, g, denseWeights)).toBeUndefined();
    }
  });
});
