// Item 3595: a `coalesce` whose every option is one `values(k)` or one `constant(c)` is picked per traverser without a
// sub-plan (`pickedCoalesce`). ORACLE: the same options with an `identity()` appended to each, which the picked arm
// refuses (two steps), so the general per-option sub-plan runs. Compared as the full rows AND the paths, in order. The
// fixture has vertices missing keys, a stored null, edges with and without the key; non-element traversers
// are refused statically (`assertFrontierTypes`), so they cannot reach the arm.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { pickedCoalescesForTest } from '../../executor/iteration.js';
import {
  E,
  V,
  coalesce,
  constant,
  groupCount,
  gt,
  identity,
  is,
  path,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 20; i += 1) {
  const properties: Record<string, unknown> = { n: i };

  if (i % 3 !== 0) {
    properties.k = i % 4;
  }

  if (i % 5 === 0) {
    properties.b = i === 10 ? null : `b${i}`;
  }

  // A STORED undefined: `values(u)` yields it (`u in props`), so `coalesce` stops there.
  if (i % 7 === 0) {
    properties.u = undefined;
  }

  g.addVertex({ id: `v${i}`, labels: ['P'], properties });
}

for (let e = 0; e < 15; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e}`)!,
    to: g.getVertexById(`v${(e * 3 + 1) % 20}`)!,
    labels: ['E'],
    properties: e % 2 === 0 ? { k: e } : {},
  });
}

type Opt = readonly ['v', string] | readonly ['c', unknown];

const optionPlans = (opts: readonly Opt[], oracle: boolean): ReturnType<typeof traversal>[] =>
  opts.map(([kind, x]) => {
    const step = kind === 'v' ? values(x) : constant(x);

    return oracle ? traversal(step, identity()) : traversal(step);
  });

const json = (rows: unknown[]): string =>
  JSON.stringify(rows, (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));

const CASES: [string, (c: ReturnType<typeof coalesce>) => ReturnType<typeof traversal>, Opt[]][] = [
  [
    'V().coalesce(values(k), constant(-1))',
    (c) => traversal(V(), c),
    [
      ['v', 'k'],
      ['c', -1],
    ],
  ],
  // Item 3628: over `V()` this shape is answered by `pickedCoalesceReduce` (its own test); `E()` keeps the step's
  // picked arm reached under a groupCount.
  [
    'E().coalesce(values(b), values(k), constant(x)).groupCount()',
    (c) => traversal(E(), c, groupCount()),
    [
      ['v', 'b'],
      ['v', 'k'],
      ['c', 'x'],
    ],
  ],
  [
    'V().coalesce(values(b), values(k))',
    (c) => traversal(V(), c),
    [
      ['v', 'b'],
      ['v', 'k'],
    ],
  ],
  [
    'V().coalesce(constant(7), values(k))',
    (c) => traversal(V(), c),
    [
      ['c', 7],
      ['v', 'k'],
    ],
  ],
  [
    'V().coalesce(values(z), constant(null))',
    (c) => traversal(V(), c),
    [
      ['v', 'z'],
      ['c', null],
    ],
  ],
  [
    'V().coalesce(values(k), constant(0)).sum() [another rung]',
    (c) => traversal(V(), c, sum()),
    [
      ['v', 'k'],
      ['c', 0],
    ],
  ],
  [
    'E().coalesce(values(k), constant(-1))',
    (c) => traversal(E(), c),
    [
      ['v', 'k'],
      ['c', -1],
    ],
  ],
  [
    'V().coalesce(values(k), constant(-1)).path()',
    (c) => traversal(V(), c, path()),
    [
      ['v', 'k'],
      ['c', -1],
    ],
  ],
];

CASES.push([
  'V().coalesce(values(u), constant(-1)) (stored undefined)',
  (c) => traversal(V(), c),
  [
    ['v', 'u'],
    ['c', -1],
  ],
]);

describe('coalesce over values / constant options, picked (item 3595)', () => {
  test('a multi-key values option declines the arm (it fans out per key)', () => {
    const before = pickedCoalescesForTest();
    const rows = toArray(
      traversal(V(), coalesce(traversal(values('b', 'k')), traversal(constant(0)))),
      g,
    );
    const expected = toArray(
      traversal(V(), coalesce(traversal(values('b', 'k'), identity()), traversal(constant(0)))),
      g,
    );

    expect(JSON.stringify(rows)).toBe(JSON.stringify(expected));
    expect(rows.length).toBeGreaterThan(20);
    expect(pickedCoalescesForTest()).toBe(before);
  });

  test('a two-step option declines the arm (values(k).is(gt(1)) filters)', () => {
    const before = pickedCoalescesForTest();
    const rows = toArray(
      traversal(V(), coalesce(traversal(values('k'), is(gt(1))), traversal(constant(0)))),
      g,
    );
    const expected = [...g.verticesById.values()].map((v) => {
      const { k } = v.properties;

      return typeof k === 'number' && k > 1 ? k : 0;
    });

    expect(rows).toEqual(expected);
    expect(pickedCoalescesForTest()).toBe(before);
  });

  for (const [name, wrap, opts] of CASES) {
    test(name, () => {
      const expected = json(toArray(wrap(coalesce(...optionPlans(opts, true))), g));
      const before = pickedCoalescesForTest();

      expect(json(toArray(wrap(coalesce(...optionPlans(opts, false))), g))).toBe(expected);

      // One shape is answered by an earlier rung, which never reaches `coalesceStep`: answer-checked only.
      if (!name.endsWith('[another rung]')) {
        expect(pickedCoalescesForTest()).toBeGreaterThan(before);
      }
    });
  }
});
