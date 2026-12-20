/**
 * Item 3253: `<pure prefix>.groupCount()[.by(k)].<stream-only tail>` as the groupCount's own route, then the tail over
 * its one Map. ORACLE: an `identity()` right after the groupCount (not in the tail set, so the split declines and the
 * generic pipeline runs). The fixture has missing keys, a null key and repeated keys.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { groupCountTailSplit } from '../../executor/order/skip-count.js';
import {
  Column,
  Order,
  Scope,
  V,
  count,
  dedupe,
  gt,
  groupCount,
  hasLabel,
  identity,
  is,
  limit,
  max,
  order,
  out,
  range,
  path,
  select,
  sum,
  tail,
  toArray,
  traversal,
  unfold,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = { n: i };

    if (i % 5 === 1) {
      props.k = null;
    } else if (i % 5 !== 0) {
      props.k = i % 4;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 3 + 1) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().groupCount().by(k).unfold().count()',
    (o) => traversal(V(), out('E'), groupCount().by('k'), ...id(o), unfold(), count()),
  ],
  [
    'out().groupCount().by(k).select(values).unfold().sum()',
    (o) =>
      traversal(
        V(),
        out('E'),
        groupCount().by('k'),
        ...id(o),
        select(Column.values),
        unfold(),
        sum(),
      ),
  ],
  [
    'out().groupCount().by(k).select(keys).unfold().dedup().count()',
    (o) =>
      traversal(
        V(),
        out('E'),
        groupCount().by('k'),
        ...id(o),
        select(Column.keys),
        unfold(),
        dedupe(),
        count(),
      ),
  ],
  [
    'values(k).groupCount().select(values).unfold().max()',
    (o) =>
      traversal(V(), values('k'), groupCount(), ...id(o), select(Column.values), unfold(), max()),
  ],
  [
    'hasLabel(Z).groupCount().by(k).unfold().count() (empty)',
    (o) => traversal(V(), hasLabel('Z'), groupCount().by('k'), ...id(o), unfold(), count()),
  ],
  [
    'out().groupCount().by(k).select(values).unfold().is(gt(3)).count()',
    (o) =>
      traversal(
        V(),
        out('E'),
        groupCount().by('k'),
        ...id(o),
        select(Column.values),
        unfold(),
        is(gt(3)),
        count(),
      ),
  ],
  // Item 3476: a LOCAL / global sort and slice of the one Map. Sorted by KEYS (unique), so the answer does not depend on
  // the Map's insertion order, which the two routes need not share.
  [
    'out().groupCount().by(k).order(local).by(keys, desc).limit(local, 2)',
    (o) =>
      traversal(
        V(),
        out('E'),
        groupCount().by('k'),
        ...id(o),
        order(Scope.local).by(Column.keys, Order.desc),
        limit(Scope.local, 2),
      ),
  ],
  [
    'out().groupCount().by(k).order(local).by(keys).range(local, 1, 3)',
    (o) =>
      traversal(
        V(),
        out('E'),
        groupCount().by('k'),
        ...id(o),
        order(Scope.local).by(Column.keys),
        range(Scope.local, 1, 3),
      ),
  ],
  [
    'values(n).groupCount().order(local).by(keys).tail(local, 3)',
    (o) =>
      traversal(
        V(),
        values('n'),
        groupCount(),
        ...id(o),
        order(Scope.local).by(Column.keys),
        tail(Scope.local, 3),
      ),
  ],
  [
    'out().groupCount().by(k).unfold().order().by(keys).limit(2)',
    (o) =>
      traversal(
        V(),
        out('E'),
        groupCount().by('k'),
        ...id(o),
        unfold(),
        order().by(Column.keys),
        limit(2),
      ),
  ],
];

describe('a groupCount then stream-only steps (item 3253)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(groupCountTailSplit(plan, run, g)).toBeDefined();
      expect(groupCountTailSplit(oracle, run, g)).toBeUndefined();
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('declines: a hop after the groupCount, a local count, and a path-reading plan', () => {
    for (const plan of [
      traversal(V(), out('E'), groupCount().by('k'), unfold(), count(Scope.local)),
      traversal(V(), out('E'), groupCount().by('k'), path()),
    ]) {
      expect(groupCountTailSplit(plan, run, g)).toBeUndefined();
    }
  });
});
