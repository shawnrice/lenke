/**
 * Item 3221: `map(P)` is `local(P)` when `P` emits AT MOST one value (a bare one-key `values(k)`, then only `is`), and a
 * rewritten plan's `kinds` mask now carries its NEW steps' bits (`withSteps`), without which the `local` rungs never saw
 * the rewritten plan. ORACLE: an `identity()` after the `values` inside the `map`, which `atMostOne` refuses, so the
 * generic `map` runs. The fixture has a MISSING key, a stored NULL, a LIST value, strings, and edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeMapOneToLocal } from '../../executor/aggregate/map-one-to-local.js';
import {
  KIND_BITS,
  V,
  count,
  gt,
  identity,
  is,
  map,
  max,
  normalizePlanForRun,
  out,
  outE,
  properties,
  sum,
  toArray,
  traversal,
  value,
  values,
  withSteps,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 5 === 1) {
      props.n = null;
    } else if (i % 5 === 2) {
      props.n = [i, i + 1];
    } else if (i % 5 === 3) {
      props.n = i * 2 - 30;
      props.s = `s${i % 7}`;
    } else if (i % 5 === 4) {
      props.n = i;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 11 + j * 3 + 1) % 40}`)!,
        labels: ['E'],
        properties: j === 1 ? {} : { w: i - j },
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const inner = (o: boolean, ...rest: unknown[]): ReturnType<typeof traversal> =>
  traversal(...((o ? [rest[0], identity(), ...rest.slice(1)] : rest) as never[]));

const SHAPES: [string, Mk][] = [
  [
    'out().map(values(n)).count()',
    (o) => traversal(V(), out('E'), map(inner(o, values('n'))), count()),
  ],
  ['V().map(values(s)).max()', (o) => traversal(V(), map(inner(o, values('s'))), max())],
  [
    'out().map(values(n).is(gt(0))).sum()',
    (o) => traversal(V(), out('E'), map(inner(o, values('n'), is(gt(0)))), sum()),
  ],
  [
    'outE().map(values(w)).sum() (edges)',
    (o) => traversal(V(), outE('E'), map(inner(o, values('w'))), sum()),
  ],
  ['V().map(values(n)) (the stream itself)', (o) => traversal(V(), map(inner(o, values('n'))))],
];

describe('map(<at most one value>) is local (item 3221)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(normalizeMapOneToLocal(plan)).not.toBe(plan);
      expect(normalizeMapOneToLocal(oracle)).toBe(oracle);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('NOT folded: two keys (up to two values per element)', () => {
    const plan = traversal(V(), map(traversal(values('n', 's'))), count());

    expect(normalizeMapOneToLocal(plan)).toBe(plan);
  });
});

describe('a rewritten plan carries its new steps in `kinds` (item 3221)', () => {
  test('withSteps ORs in the new steps’ bits', () => {
    const plan = traversal(V(), out('E'));
    const local = withSteps(plan, [...plan.steps, { kind: 'local', plan: traversal(values('n')) }]);

    expect(plan.kinds & KIND_BITS.local).toBe(0);
    expect(local.kinds & KIND_BITS.local).toBe(KIND_BITS.local);
  });

  test('the map -> local and properties -> values rewrites set their bits', () => {
    const mapped = normalizePlanForRun(
      traversal(V(), out('E'), map(traversal(values('n'))), sum()),
    );
    const props = normalizePlanForRun(traversal(V(), properties('n'), value(), is(gt(1)), count()));

    expect(mapped.kinds & KIND_BITS.local).toBe(KIND_BITS.local);
    expect(props.kinds & KIND_BITS.values).toBe(KIND_BITS.values);
  });
});
