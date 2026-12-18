/**
 * Item 3738: `V().hasLabel(L).has(k, p).values(n)` walks L's bucket with the filter fused. Answer-preserving by design,
 * so the route is asserted directly (`labelHasValuesShortcut` returns a walk or `undefined`) and the answer against an
 * `identity()` oracle, which no rung absorbs (item 930) — compared IN ORDER, because the pipeline seeds from the same
 * bucket and so emits the same sequence.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { V, eq, gt, has, hasLabel, identity, lt, toArray, traversal, values } from '../index.js';
import { labelHasValuesRunsForTest, labelHasValuesShortcut } from './label-has-values.js';

const labelsOf = (i: number): string[] => {
  if (i % 5 === 0) {
    return ['U'];
  }

  return i % 4 === 0 ? ['T', 'U'] : ['T'];
};

/** `T` on most vertices (not all, so `dropVacuousLabels` keeps the step), `k` numeric / null / absent / a string. */
const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = { n: i * 10 };

    if (i % 7 === 3) {
      properties.k = null;
    } else if (i % 11 === 5) {
      properties.k = 'x';
    } else if (i % 9 !== 4) {
      properties.k = i % 6;
    }

    // `n` absent on a few: they pass the filter and emit NO row.
    if (i % 13 === 6) {
      delete properties.n;
    }

    g.addVertex({
      id: `v${i}`,
      labels: labelsOf(i),
      properties,
    });
  }

  return g;
};

describe('the labelled has-values walk (item 3738)', () => {
  const g = build();
  const shapes: [string, () => Parameters<typeof traversal>, () => Parameters<typeof traversal>][] =
    [
      [
        'hasLabel(T).has(k, gt(2)).values(n)',
        () => [V(), hasLabel('T'), has('k', gt(2)), values('n')],
        () => [V(), hasLabel('T'), identity(), has('k', gt(2)), values('n')],
      ],
      [
        'has(k, gt(2)).hasLabel(T).values(n)',
        () => [V(), has('k', gt(2)), hasLabel('T'), values('n')],
        () => [V(), has('k', gt(2)), identity(), hasLabel('T'), values('n')],
      ],
      [
        'hasLabel(T).has(k, 3).values(n)',
        () => [V(), hasLabel('T'), has('k', 3), values('n')],
        () => [V(), hasLabel('T'), identity(), has('k', 3), values('n')],
      ],
      [
        'hasLabel(T).has(k, eq(null)).values(n)',
        () => [V(), hasLabel('T'), has('k', eq(null)), values('n')],
        () => [V(), hasLabel('T'), identity(), has('k', eq(null)), values('n')],
      ],
      [
        'hasLabel(T).has(k, lt(3)).values(k)',
        () => [V(), hasLabel('T'), has('k', lt(3)), values('k')],
        () => [V(), hasLabel('T'), identity(), has('k', lt(3)), values('k')],
      ],
      [
        'hasLabel(T).has(k, lt(3)).values(n) (a passing vertex lacks n)',
        () => [V(), hasLabel('T'), has('k', lt(3)), values('n')],
        () => [V(), hasLabel('T'), identity(), has('k', lt(3)), values('n')],
      ],
      [
        'hasLabel(NOPE).has(k, gt(2)).values(n)',
        () => [V(), hasLabel('NOPE'), has('k', gt(2)), values('n')],
        () => [V(), hasLabel('NOPE'), identity(), has('k', gt(2)), values('n')],
      ],
    ];

  for (const [name, fast, slow] of shapes) {
    test(name, () => {
      // `hasLabel(NOPE)` is cut to a leading empty label by item 3732's pass before any rung sees it, so the route is
      // asserted on the raw plan; the answer goes through `toArray` either way.
      const walk = labelHasValuesShortcut(traversal(...fast()), g);

      expect(walk).toBeDefined();
      // The LAZY iterator (the early-exit path) yields exactly what `drain` (the `toArray` path) does.
      expect(JSON.stringify([...walk!])).toBe(JSON.stringify(walk!.drain!()));
      expect(labelHasValuesShortcut(traversal(...slow()), g)).toBeUndefined();
      expect(JSON.stringify(toArray(traversal(...fast()), g))).toBe(
        JSON.stringify(toArray(traversal(...slow()), g)),
      );
    });
  }

  test('not vacuous: the filter keeps some rows and drops others, and a missing projected key emits nothing', () => {
    const all = toArray(traversal(V(), hasLabel('T'), values('n')), g).length;
    const kept = toArray(traversal(V(), hasLabel('T'), has('k', gt(2)), values('n')), g).length;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(all);
    // A vertex that passes `lt(3)` but lacks the projected `n`: the walk must emit nothing for it.
    const lacking = [...g.vertices].filter(
      (v) =>
        v.labels.has('T') &&
        typeof v.properties.k === 'number' &&
        v.properties.k < 3 &&
        !('n' in v.properties),
    );

    expect(lacking.length).toBeGreaterThan(0);
  });

  test('run() takes this rung', () => {
    const before = labelHasValuesRunsForTest();

    toArray(traversal(V(), hasLabel('T'), has('k', gt(2)), values('n')), g);
    expect(labelHasValuesRunsForTest()).toBe(before + 1);
  });

  test('an early exit reads lazily', () => {
    const walk = labelHasValuesShortcut(
      traversal(V(), hasLabel('T'), has('k', gt(2)), values('n')),
      g,
    )!;
    const it = walk[Symbol.iterator]();

    expect(it.next().done).toBe(false);
  });

  test('declines: two labels, an id source, an INDEXED key, a second filter, a two-key projection', () => {
    expect(
      labelHasValuesShortcut(traversal(V(), hasLabel('T', 'U'), has('k', gt(2)), values('n')), g),
    ).toBeUndefined();
    expect(
      labelHasValuesShortcut(
        traversal(V('v1', 'v2'), hasLabel('T'), has('k', gt(2)), values('n')),
        g,
      ),
    ).toBeUndefined();
    expect(
      labelHasValuesShortcut(
        traversal(V(), hasLabel('T'), has('k', gt(2)), has('n', gt(0)), values('n')),
        g,
      ),
    ).toBeUndefined();
    expect(
      labelHasValuesShortcut(traversal(V(), hasLabel('T'), has('k', gt(2)), values('n', 'k')), g),
    ).toBeUndefined();

    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });
    expect(
      labelHasValuesShortcut(traversal(V(), hasLabel('T'), has('k', gt(2)), values('n')), indexed),
    ).toBeUndefined();
  });
});
