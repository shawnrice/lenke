/**
 * Item 3255: `values(k).is(P)` is normalized to `has(k, P).values(k)`. ORACLE: an `identity()` between the two steps,
 * which the pass does not fold, so the generic `is` runs. The fixture has missing keys, stored nulls, strings and
 * numbers, on vertices and edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeValuesIsToHas } from '../../executor/traverse/values-is-has.js';
import {
  V,
  count,
  E,
  gt,
  identity,
  inject,
  is,
  lt,
  max,
  neq,
  out,
  outE,
  path,
  sum,
  toArray,
  traversal,
  values,
  within,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 5 === 1) {
      props.n = null;
    } else if (i % 5 === 2) {
      props.n = `s${i}`;
    } else if (i % 5 !== 0) {
      props.n = i;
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
        properties: i % 2 === 0 ? { w: i } : {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().values(n).is(gt(10)).sum()',
    (o) => traversal(V(), out('E'), values('n'), ...id(o), is(gt(10)), sum()),
  ],
  [
    'values(n).is(neq(3)) (missing keys, nulls)',
    (o) => traversal(V(), values('n'), ...id(o), is(neq(3))),
  ],
  [
    'values(n).is(within(null, s2, 4))',
    (o) => traversal(V(), values('n'), ...id(o), is(within(null, 's2', 4))),
  ],
  [
    'values(n).is(gt(3)).is(lt(20)).count() (two folds)',
    (o) => traversal(V(), values('n'), ...id(o), is(gt(3)), ...id(o), is(lt(20)), count()),
  ],
  [
    'outE().values(w).is(gt(5)).max() (edges)',
    (o) => traversal(V(), outE('E'), values('w'), ...id(o), is(gt(5)), max()),
  ],
  ['E().values(w).is(lt(9))', (o) => traversal(E(), values('w'), ...id(o), is(lt(9)))],
];

describe('values(k).is(P) as has(k, P).values(k) (item 3255)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(normalizeValuesIsToHas(plan)).not.toBe(plan);
      expect(normalizeValuesIsToHas(oracle)).toBe(oracle);
      expect(JSON.stringify(toArray(plan, g))).toBe(JSON.stringify(toArray(oracle, g)));
    });
  }

  test('an injected (non-element) frontier raises the same error either way', () => {
    const err = (o: boolean): string => {
      try {
        toArray(traversal(inject(new Map([['a', 2]])), values('a'), ...id(o), is(gt(1))), g);
      } catch (e) {
        return String(e);
      }

      return 'no error';
    };

    expect(err(false)).toContain('values()');
    expect(err(false)).toBe(err(true));
  });

  test('declines: two keys, and a path-reading plan', () => {
    for (const plan of [
      traversal(V(), values('n', 'm'), is(gt(1))),
      traversal(V(), values('n'), is(gt(1)), path()),
    ]) {
      expect(normalizeValuesIsToHas(plan)).toBe(plan);
    }
  });
});
