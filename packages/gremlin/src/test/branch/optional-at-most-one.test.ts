/**
 * Item 3267: `<pure element prefix>.optional(<at-most-one body>).count()` drops the `optional`. ORACLE: an `identity()`
 * between the `optional` and the `count`, which the pass does not fold. The fixture has missing keys, stored nulls
 * and a second label, so each body yields one result for some traversers and none for others.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeOptionalAtMostOneBeforeCount } from '../../executor/branch/optional-at-most-one.js';
import {
  E,
  V,
  count,
  gt,
  has,
  hasLabel,
  hasNot,
  identity,
  inject,
  is,
  optional,
  out,
  outE,
  path,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 4 === 1) {
      props.k = null;
    } else if (i % 4 !== 0) {
      props.k = i;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 1) % 30}`)!,
        labels: ['E'],
        properties: i % 2 === 0 ? { w: i } : {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const t = traversal;

const end = (o: boolean): never[] => (o ? [identity(), count()] : [count()]) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().optional(values(k)).count()',
    (o) => t(V(), out('E'), optional(t(values('k'))), ...end(o)),
  ],
  [
    'out().optional(hasLabel(Q)).count()',
    (o) => t(V(), out('E'), optional(t(hasLabel('Q'))), ...end(o)),
  ],
  [
    'V().optional(has(k).values(k).is(gt(10))).count()',
    (o) => t(V(), optional(t(has('k'), values('k'), is(gt(10)))), ...end(o)),
  ],
  [
    'outE().optional(values(w)).count() (edges)',
    (o) => t(V(), outE('E'), optional(t(values('w'))), ...end(o)),
  ],
  ['E().optional(hasNot(w)).count()', (o) => t(E(), optional(t(hasNot('w'))), ...end(o))],
];

describe('optional(<at most one>) before a count is dropped (item 3267)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);
      const folded = normalizeOptionalAtMostOneBeforeCount(plan);

      expect(folded.steps.some((s) => s.kind === 'optional')).toBe(false);
      expect(normalizeOptionalAtMostOneBeforeCount(oracle)).toBe(oracle);
      expect(toArray(folded, g)).toEqual(toArray(oracle, g));
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('not vacuous: the body yields nothing for some traversers', () => {
    const all = toArray(t(V(), out('E'), count()), g);
    const some = toArray(t(V(), out('E'), values('k'), count()), g);

    expect(some).not.toEqual(all);
  });

  test('declines: a fanning body, two values, a has after values, a scalar frontier, a path, no count', () => {
    for (const plan of [
      t(V(), optional(t(out('E'))), count()),
      t(V(), optional(t(values('k', 'n'))), count()),
      t(V(), optional(t(values('k'), has('k'))), count()),
      t(V(), values('k'), optional(t(values('k'))), count()),
      t(inject(1), optional(t(values('k'))), count()),
      t(V(), optional(t(values('k'))), path(), count()),
      t(V(), optional(t(values('k')))),
      // A non-count tail reads the optional's VALUES, which differ from the traverser's.
      t(V(), optional(t(values('k'))), sum()),
    ]) {
      expect(normalizeOptionalAtMostOneBeforeCount(plan)).toBe(plan);
    }
  });
});
