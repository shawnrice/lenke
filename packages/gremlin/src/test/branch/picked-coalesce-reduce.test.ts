// Item 3627: `<starts>.coalesce(<one-step options>).sum|mean|min|max()` picked and folded per start. ORACLE: an
// `identity()` before the `coalesce`, which this rung refuses, so item 3595's picked step and the generic aggregate run.
// The fixture holds stored nulls, a stored `undefined` (present to `k in props`, as the pipeline reads it), floats
// (a re-association would change a float sum's bits), -0 / 0 ties, a vertex given its label late (the label index's
// order is not the id order) and a gate property. A string value makes `sum` / `mean` raise, which must match.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { pickedCoalesceReduceRunsForTest } from '../../executor/branch/picked-coalesce-reduce.js';
import {
  V,
  coalesce,
  constant,
  groupCount,
  has,
  hasLabel,
  identity,
  max,
  mean,
  min,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (withString: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    const properties: Record<string, unknown> = { g: i % 3 };

    if (i % 5 === 1) {
      properties.k = null;
    } else if (i % 5 === 2) {
      properties.k = undefined;
    } else if (i % 5 === 3) {
      properties.k = i % 2 === 0 ? -0 : 0;
    } else if (i % 5 === 4) {
      properties.k = i * 0.1 + 1e-9 * i;
    }

    if (i % 4 === 0) {
      properties.a = -i * 0.3;
    }

    if (withString && i === 37) {
      properties.k = 'str';
    }

    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  g.setVertexLabels(g.getVertexById('v1')!, ['P', 'Q']);

  return g;
};

type Step = Parameters<typeof traversal>[number];

const STARTS: [string, Step[]][] = [
  ['V()', []],
  ['hasLabel(Q)', [hasLabel('Q')]],
  ['has(g, 1)', [has('g', 1)]],
];
const OPTIONS: [string, () => Step][] = [
  ['values(k), constant(-1)', () => coalesce(traversal(values('k')), traversal(constant(-1)))],
  [
    'values(a), values(k), constant(0)',
    () => coalesce(traversal(values('a')), traversal(values('k')), traversal(constant(0))),
  ],
  ['values(k)', () => coalesce(traversal(values('k')))],
  ['constant(-0), values(k)', () => coalesce(traversal(constant(-0)), traversal(values('k')))],
];
const REDUCERS: [string, () => Step][] = [
  ['sum', () => sum()],
  ['mean', () => mean()],
  ['min', () => min()],
  ['max', () => max()],
  // Item 3628: a bare groupCount, tallied per picked value (null and a stored `undefined` are keys).
  ['groupCount', () => groupCount()],
];

const outcome = (run: () => unknown[]): { ok: unknown[] } | { error: string } => {
  try {
    return { ok: run() };
  } catch (e) {
    return { error: String(e) };
  }
};

const check = (g: Graph, start: Step[], pick: () => Step, reducer: () => Step): void => {
  const expected = outcome(() =>
    toArray(traversal(V(), ...start, identity(), pick(), reducer()), g),
  );
  const before = pickedCoalesceReduceRunsForTest();
  const got = outcome(() => toArray(traversal(V(), ...start, pick(), reducer()), g));

  if ('error' in expected) {
    expect(got).toEqual(expected);

    return;
  }

  expect('ok' in got).toBe(true);

  const rows = (got as { ok: unknown[] }).ok;

  // `Object.is` per element: a float sum's bits and the -0 / 0 tie.
  expect(rows.length).toBe(expected.ok.length);
  rows.forEach((x, i) => {
    const want = expected.ok[i];

    if (x instanceof Map && want instanceof Map) {
      // Entry by entry, in order: first-seen key order, the original key (-0 / 0), the count.
      const got = [...x.entries()];
      const exp = [...want.entries()];

      expect(got.length).toBe(exp.length);
      got.forEach(([k, n], j) => {
        expect(Object.is(k, exp[j][0])).toBe(true);
        expect(n).toBe(exp[j][1]);
      });

      return;
    }

    expect(Object.is(x, want)).toBe(true);
  });
  expect(pickedCoalesceReduceRunsForTest() - before).toBe(1);
};

describe('coalesce(<one-step options>) folded into a terminal reducer (item 3627)', () => {
  for (const withString of [false, true]) {
    const g = build(withString);

    for (const [sn, start] of STARTS) {
      for (const [on, pick] of OPTIONS) {
        for (const [rn, reducer] of REDUCERS) {
          test(`${withString ? '(a string value) ' : ''}${sn}.coalesce(${on}).${rn}()`, () => {
            check(g, start, pick, reducer);
          });
        }
      }
    }
  }

  // The first-seen tie DECIDES the answer: `a` is first by id but joins Q after `b`; `a` holds -0, `b` holds 0.
  test('a -0 / 0 tie across hasLabel starts keeps the pipeline (label index) order', () => {
    const t = new Graph();

    t.addVertex({ id: 'a', labels: ['P'], properties: { n: -0 } });
    t.addVertex({ id: 'b', labels: ['Q'], properties: { n: 0 } });
    t.setVertexLabels(t.getVertexById('a')!, ['Q']);

    for (const reducer of [max, min, groupCount]) {
      check(
        t,
        [hasLabel('Q')],
        () => coalesce(traversal(values('n')), traversal(constant(1))),
        reducer,
      );
    }
  });

  test('an empty start set answers as the pipeline does', () => {
    const g = build(false);

    for (const [, reducer] of REDUCERS) {
      check(g, [hasLabel('none')], OPTIONS[0][1], reducer);
    }
  });
});
