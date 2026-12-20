/**
 * Item 3258: `<hops>.choose(<vertex filters>, A[, B]).count()` as a walk-weighted count of each arm's per-vertex
 * results. ORACLE: an `identity()` after the hops (not a hop, so the route declines and `chooseStep` runs per
 * traverser). The fixture has a self-loop and a parallel edge (`both()` / `out()` yield once per edge), missing keys
 * and a second label.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { chooseArmCount } from '../../executor/branch/choose-arm-count.js';
import { denseWeights } from '../../executor/branch/degree-where-count.js';
import {
  V,
  both,
  choose,
  constant,
  count,
  has,
  hasLabel,
  hasNot,
  identity,
  in_,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 3 !== 0) {
      props.k = i % 2;
    }

    if (i % 4 !== 1) {
      props.n = i;
    }

    g.addVertex({ id: `v${i}`, labels: i % 4 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  const edge = (id: string, a: number, b: number): void => {
    g.addEdge({
      id,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels: ['E'],
      properties: {},
    });
  };

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      edge(`e${i}-${j}`, i, (i * 7 + j * 11 + 1) % 40);
    }
  }

  edge('loop', 3, 3);
  edge('par-a', 5, 9);
  edge('par-b', 5, 9);

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const t = traversal;

const SHAPES: [string, Mk][] = [
  [
    'out().choose(has(k), out(), constant(0)).count()',
    (o) => t(V(), out('E'), ...id(o), choose(t(has('k')), t(out('E')), t(constant(0))), count()),
  ],
  [
    'out().choose(hasLabel(Q), in(), values(n)).count() (a missing n yields nothing)',
    (o) =>
      t(V(), out('E'), ...id(o), choose(t(hasLabel('Q')), t(in_('E')), t(values('n'))), count()),
  ],
  [
    'out().choose(has(k, 1), both()).count() (no else: passes through; a self-loop twice)',
    (o) => t(V(), out('E'), ...id(o), choose(t(has('k', 1)), t(both('E'))), count()),
  ],
  [
    'out().out().choose(has(k), values(k), out()).count()',
    (o) =>
      t(
        V(),
        out('E'),
        out('E'),
        ...id(o),
        choose(t(has('k')), t(values('k')), t(out('E'))),
        count(),
      ),
  ],
  [
    'out().choose(hasNot(k), out(), constant(x)).count() (an unlabeled-hop-free arm, a string constant)',
    (o) =>
      t(V(), out('E'), ...id(o), choose(t(hasNot('k')), t(out('E')), t(constant('x'))), count()),
  ],
];

describe('a choose with per-vertex arms under a count (item 3258)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      const want = toArray(oracle, g);

      // The ROUTE's own value (an earlier rung may answer `toArray(plan)`), and the full run.
      expect(chooseArmCount(plan, g, denseWeights)).toEqual(want);
      expect(chooseArmCount(oracle, g, denseWeights)).toBeUndefined();
      expect(toArray(plan, g)).toEqual(want);
    });
  }

  test('V().choose(has(k), out(), constant(0)).count() (zero hops) agrees with the generic step', () => {
    const plan = t(V(), choose(t(has('k')), t(out('E')), t(constant(0))), count());
    const oracle = t(V(), identity(), choose(t(has('k')), t(out('E')), t(constant(0))), count());

    expect(chooseArmCount(plan, g, denseWeights)).toEqual(toArray(oracle, g));
    expect(toArray(plan, g)).toEqual(toArray(oracle, g));
  });

  test('the per-vertex walk (no dense tables: an unlabeled hop over a multi-label edge) agrees too', () => {
    const multi = build();

    multi.addEdge({
      id: 'two-labels',
      from: multi.getVertexById('v7')!,
      to: multi.getVertexById('v8')!,
      labels: ['E', 'F'],
      properties: {},
    });

    const mk = (o: boolean): ReturnType<typeof traversal> =>
      t(V(), out(), out(), ...id(o), choose(t(has('k')), t(constant(1)), t(values('n'))), count());

    expect(denseWeights(multi, undefined, [{ kind: 'out', labels: [] }] as never)).toBeUndefined();
    expect(chooseArmCount(mk(false), multi, denseWeights)).toEqual(toArray(mk(true), multi));
  });

  test('declines: a two-hop arm, a non-gate test, and a sum', () => {
    for (const plan of [
      t(V(), out('E'), choose(t(has('k')), t(out('E'), out('E')), t(constant(0))), count()),
      t(V(), out('E'), choose(t(out('E')), t(constant(1)), t(constant(0))), count()),
      t(V(), out('E'), choose(t(has('k')), t(constant(1)), t(constant(0))), sum()),
    ]) {
      expect(chooseArmCount(plan, g, denseWeights)).toBeUndefined();
    }
  });
});
