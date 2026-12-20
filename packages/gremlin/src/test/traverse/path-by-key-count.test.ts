/**
 * Item 3301: `<pure element prefix>.path().by(k)….count()` is normalized to `path().count()`. ORACLE: an `identity()`
 * before the `count` (the pass declines it). The fixture has entries MISSING the key and storing null (both map to null
 * and keep the traverser), parallel edges, a self-loop and edges, so a `by` that dropped a traverser would show.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizePathByKeyCount } from '../../executor/traverse/path-by-key-count.js';
import {
  V,
  both,
  count,
  fold,
  hasLabel,
  identity,
  out,
  outE,
  path,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 4 === 1) {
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
      labels: ['E'],
      properties: e % 3 === 0 ? {} : { n: e },
    });
  };

  for (let i = 0; i < 20; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      edge(i, (i * 7 + j * 5 + 1) % 20);
    }
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const t = traversal;

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const end = (o: boolean): never[] => (o ? [identity(), count()] : [count()]) as never[];

const SHAPES: [string, Mk][] = [
  ['out().path().by(n)', (o) => t(V(), out('E'), path().by('n'), ...end(o))],
  [
    'out().out().path().by(n).by(k)',
    (o) => t(V(), out('E'), out('E'), path().by('n').by('k'), ...end(o)),
  ],
  [
    'hasLabel(Q).both().path().by(n)',
    (o) => t(V(), hasLabel('Q'), both('E'), path().by('n'), ...end(o)),
  ],
  ['outE().path().by(n) (edge entries)', (o) => t(V(), outE('E'), path().by('n'), ...end(o))],
];

describe('path().by(k).count() is path().count() (item 3301)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);
      const want = toArray(oracle, g);

      expect(normalizePathByKeyCount(plan)).not.toBe(plan);
      expect(normalizePathByKeyCount(oracle)).toBe(oracle);
      expect(toArray(plan, g)).toEqual(want);
    });
  }

  test('not vacuous: some paths carry a null from a missing or stored-null key', () => {
    const rows = toArray(t(V(), out('E'), path().by('n')), g) as unknown[][];

    expect(rows.some((p) => p.includes(null))).toBe(true);
  });

  test('declines: a values prefix, a traversal by, no by, a non-count end', () => {
    for (const plan of [
      t(V(), out('E'), values('n'), path().by('n'), count()),
      t(V(), out('E'), path().by(t(out('E'), count())), count()),
      t(V(), out('E'), path(), count()),
      // Not a count: the `by` values ARE the answer.
      t(V(), out('E'), path().by('n'), fold()),
    ]) {
      expect(normalizePathByKeyCount(plan)).toBe(plan);
    }
  });
});
