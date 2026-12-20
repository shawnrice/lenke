/**
 * Item 3306: `<hops>.choose(values(k).is(P)[.is(Q)], A, B).sum()` takes item 3225's weighted arm sum, its test read as
 * item 3289's `hasKey(k)` + `has(k, P)` gates. ORACLE: the same test with an `identity()` appended (declined). The ROUTE's
 * own value is compared, and the full run. The fixture has the key missing, a stored null, strings, and the `neq` that a
 * missing key satisfies under `has` but not under `values(k).is`.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { chooseArmSum } from '../../executor/branch/choose-arm-sum.js';
import {
  V,
  choose,
  constant,
  gt,
  identity,
  is,
  lt,
  neq,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const K_OF = [5, null, 'b', 12, 0, 7, 'a', 12, 3];

  for (let i = 0; i < 27; i += 1) {
    const props: Record<string, unknown> = { n: (i * 7) % 11 };

    if (i % 4 !== 1) {
      props.k = K_OF[i % K_OF.length];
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
  t(values('k'), ...preds.map((p) => is(p)), ...(o ? [identity()] : []));

const SHAPES: [string, Mk][] = [
  [
    'lt, values / constant',
    (o) => t(V(), out('E'), choose(testOf(o, lt(10)), t(values('n')), t(constant(0))), sum()),
  ],
  [
    'neq (a missing key must take else)',
    (o) => t(V(), out('E'), choose(testOf(o, neq(12)), t(values('n')), t(constant(1))), sum()),
  ],
  [
    'two is steps, two hops',
    (o) =>
      t(
        V(),
        out('E'),
        out('E'),
        choose(testOf(o, gt(1), lt(12)), t(constant(3)), t(values('n'))),
        sum(),
      ),
  ],
];

describe('a choose on values(k).is(P) as a weighted arm sum (item 3306)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const want = toArray(mk(true), g);

      expect(chooseArmSum(mk(true), g)).toBeUndefined();
      expect(chooseArmSum(mk(false), g)).toEqual(want);
      expect(toArray(mk(false), g)).toEqual(want);
    });
  }

  test('not vacuous: some reached vertices lack k and some fail the test', () => {
    const [all] = toArray(t(V(), out('E'), values('n'), sum()), g) as number[];
    const [some] = toArray(SHAPES[0][1](true), g) as number[];

    expect(some).toBeGreaterThan(0);
    expect(some).toBeLessThan(all);
  });
});
