/**
 * Item 3738: `V().hasLabel(L).has(k, p).values(n)` walks L's bucket with the filter fused. Answer-preserving by design,
 * so the route is asserted directly (`labelHasValuesShortcut` returns a walk or `undefined`) and the answer against an
 * `identity()` oracle, which no rung absorbs (item 930) — compared IN ORDER, because the pipeline seeds from the same
 * bucket and so emits the same sequence.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  labelAccessorShortcut,
  labelHasValuesResidual,
  labelHasValuesRunsForTest,
  labelHasValuesShortcut,
  unindexedHasValuesResidual,
} from '../../executor/traverse/label-has-values.js';
import {
  V,
  count,
  dedupe,
  eq,
  fold,
  gt,
  has,
  groupCount,
  hasKey,
  hasLabel,
  hasNot,
  id,
  identity,
  label,
  limit,
  lt,
  max,
  mean,
  min,
  order,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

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

/**
 * Item 3739: a trailing RESIDUAL after the labelled walk goes through `fusedProjectedResidual`, as the unlabelled scans
 * do (item 2021). Compared IN ORDER against the `identity()` oracle: the walk emits the label seed's order, so a float
 * `sum` keeps its bits too.
 */
describe('the labelled has-values walk with a residual (item 3739)', () => {
  const g = build();
  const head = (o: boolean): Parameters<typeof traversal> =>
    o ? [V(), hasLabel('T'), identity(), has('k', gt(1))] : [V(), hasLabel('T'), has('k', gt(1))];
  const tails: [string, () => Parameters<typeof traversal>][] = [
    ['values(n).sum()', () => [values('n'), sum()] as never],
    ['values(n).mean()', () => [values('n'), mean()] as never],
    ['values(n).min()', () => [values('n'), min()] as never],
    ['values(n).max()', () => [values('n'), max()] as never],
    ['values(k).dedup().count()', () => [values('k'), dedupe(), count()] as never],
    ['values(n).order().limit(3)', () => [values('n'), order(), limit(3)] as never],
    ['values(n).fold()', () => [values('n'), fold()] as never],
  ];

  for (const [name, tail] of tails) {
    test(`hasLabel(T).has(k, gt(1)).${name}`, () => {
      const fast = traversal(...head(false), ...tail());
      const slow = traversal(...head(true), ...tail());

      expect(labelHasValuesResidual(fast, g)).toBeDefined();
      expect(labelHasValuesResidual(slow, g)).toBeUndefined();

      const before = labelHasValuesRunsForTest();
      const got = JSON.stringify(toArray(fast, g));

      expect(labelHasValuesRunsForTest()).toBeGreaterThan(before);
      expect(got).toBe(JSON.stringify(toArray(slow, g)));
    });
  }

  test('a float sum over a filter that keeps nothing emits no row (Q1)', () => {
    expect(toArray(traversal(V(), hasLabel('T'), has('k', gt(99)), values('n'), sum()), g)).toEqual(
      [],
    );
  });

  test('declines with no residual (the plain rung owns that plan)', () => {
    expect(
      labelHasValuesResidual(traversal(V(), hasLabel('T'), has('k', gt(1)), values('n')), g),
    ).toBeUndefined();
  });
});

/**
 * Item 3740: the UNLABELLED `V().has(k, p).values(n)` + a residual, on its own cursor-bearing walk. The `identity()`
 * oracle walks `graph.vertices` too, so it is compared IN ORDER.
 */
describe('the unlabelled has-values walk with a residual (item 3740)', () => {
  const g = build();
  const tails: [string, () => Parameters<typeof traversal>][] = [
    ['values(n).sum()', () => [values('n'), sum()]],
    ['values(n).mean()', () => [values('n'), mean()]],
    ['values(n).max()', () => [values('n'), max()]],
    ['values(k).dedup().count()', () => [values('k'), dedupe(), count()]],
    ['values(n).order().limit(3)', () => [values('n'), order(), limit(3)]],
    ['values(n).fold()', () => [values('n'), fold()]],
  ];

  for (const [name, tail] of tails) {
    test(`has(k, gt(1)).${name}`, () => {
      const fast = traversal(V(), has('k', gt(1)), ...tail());
      const slow = traversal(V(), identity(), has('k', gt(1)), ...tail());

      expect(unindexedHasValuesResidual(fast, g)).toBeDefined();
      expect(unindexedHasValuesResidual(slow, g)).toBeUndefined();

      const before = labelHasValuesRunsForTest();
      const got = JSON.stringify(toArray(fast, g));

      expect(labelHasValuesRunsForTest()).toBeGreaterThan(before);
      expect(got).toBe(JSON.stringify(toArray(slow, g)));
    });
  }

  test('declines: no residual, an id source, an INDEXED key, a two-key projection', () => {
    expect(
      unindexedHasValuesResidual(traversal(V(), has('k', gt(1)), values('n')), g),
    ).toBeUndefined();
    expect(
      unindexedHasValuesResidual(traversal(V('v1'), has('k', gt(1)), values('n'), sum()), g),
    ).toBeUndefined();
    expect(
      unindexedHasValuesResidual(traversal(V(), has('k', gt(1)), values('n', 'k'), sum()), g),
    ).toBeUndefined();

    const indexed = build();

    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });
    expect(
      unindexedHasValuesResidual(traversal(V(), has('k', gt(1)), values('n'), sum()), indexed),
    ).toBeUndefined();
  });

  // The CURSOR is what the residual folds read first (item 2900); `drain` and the lazy iterator are the other two
  // consumers. All three must yield the same sequence, for both walks.
  test('cursor, drain and iterator agree, labelled and unlabelled', () => {
    const read = (c: (buf: unknown[]) => number): unknown[] => {
      const out: unknown[] = [];
      const buf: unknown[] = Array.from({ length: 3 }, () => undefined);

      for (let m = c(buf); m > 0; m = c(buf)) {
        out.push(...buf.slice(0, m));
      }

      return out;
    };
    const walks = [
      labelHasValuesShortcut(traversal(V(), hasLabel('T'), has('k', lt(3)), values('n')), g)!,
      unindexedHasValuesResidual(traversal(V(), has('k', lt(3)), values('n'), sum()), g)!.values,
    ];

    for (const w of walks) {
      const drained = JSON.stringify(w.drain!());

      expect(drained.length).toBeGreaterThan(2);
      expect(JSON.stringify(read(w.cursor!()))).toBe(drained);
      expect(JSON.stringify([...w])).toBe(drained);
    }
  });
});

/**
 * Item 3741: `V().hasLabel(L).id()` / `.label()` from the bucket; residual shapes are answer-checked only. The `identity()` oracle
 * leaves the label seed but takes the generic accessor; compared IN ORDER (the seed walks the same bucket).
 */
describe('the labelled accessor walk (item 3741)', () => {
  const g = build();
  const shapes: [string, () => Parameters<typeof traversal>][] = [
    ['id()', () => [id()]],
    ['label()', () => [label()]],
    ['id().order().limit(3)', () => [id(), order(), limit(3)]],
    ['label().dedup().count()', () => [label(), dedupe(), count()]],
    ['label().groupCount()', () => [label(), groupCount()]],
    ['id().fold()', () => [id(), fold()]],
    // Two residual steps whose FIRST matters: dropping `dedup` leaves every vertex's label in the list.
    ['label().dedup().fold()', () => [label(), dedupe(), fold()]],
  ];
  const json = (rows: unknown[]): string =>
    JSON.stringify(rows, (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));

  for (const lbl of ['T', 'U']) {
    for (const [name, tail] of shapes) {
      test(`hasLabel(${lbl}).${name}`, () => {
        const fast = traversal(V(), hasLabel(lbl), ...tail());
        const slow = traversal(V(), hasLabel(lbl), identity(), ...tail());

        // The bare accessor is this rung's; a residual shape is answer-only (no residual form, see the rung).
        if (tail().length === 1) {
          expect(labelAccessorShortcut(fast, g)).toBeDefined();
          expect(labelAccessorShortcut(slow, g)).toBeUndefined();

          const before = labelHasValuesRunsForTest();

          toArray(fast, g);
          expect(labelHasValuesRunsForTest()).toBeGreaterThan(before);
        } else {
          expect(labelAccessorShortcut(fast, g)).toBeUndefined();
        }

        expect(json(toArray(fast, g))).toBe(json(toArray(slow, g)));
      });
    }
  }

  test('a multi-labelled vertex reports the label labelOf reports, on every face', () => {
    // `U`'s bucket holds pure `U` vertices and `['T', 'U']` ones (`labelsOf`), so `label()` reports two distinct values.
    const walk = labelAccessorShortcut(traversal(V(), hasLabel('U'), label()), g)!;
    const drained = walk.drain!();
    const read: unknown[] = [];
    const next = walk.cursor!();
    const buf: unknown[] = Array.from({ length: 3 }, () => undefined);

    for (let m = next(buf); m > 0; m = next(buf)) {
      read.push(...buf.slice(0, m));
    }

    expect(new Set(drained).size).toBeGreaterThan(1);
    expect(read).toEqual(drained);
    expect([...walk]).toEqual(drained);
  });

  test('declines: two labels, an id source, no label, a values projection', () => {
    expect(labelAccessorShortcut(traversal(V(), hasLabel('T', 'U'), id()), g)).toBeUndefined();
    expect(labelAccessorShortcut(traversal(V('v1'), hasLabel('T'), id()), g)).toBeUndefined();
    expect(labelAccessorShortcut(traversal(V(), id()), g)).toBeUndefined();
    expect(labelAccessorShortcut(traversal(V(), hasLabel('T'), values('n')), g)).toBeUndefined();
  });
});

/**
 * Item 3744: the walks take a PRESENCE filter (`has(k)`, which is `hasKey(k)`) and an ABSENCE one (`hasNot(k)`), one key
 * each. The fixture stores a NULL on some vertices (present), omits `k` on others (absent) and holds a string, so both
 * tests are exercised for real. Compared IN ORDER against the `identity()` oracle.
 */
describe('presence and absence filters on the has-values walks (item 3744)', () => {
  const g = build();
  const shapes: [string, () => Parameters<typeof traversal>, boolean][] = [
    ['has(k).values(n).sum()', () => [V(), has('k'), values('n'), sum()], false],
    ['hasKey(k).values(n).max()', () => [V(), hasKey('k'), values('n'), max()], false],
    ['hasNot(k).values(n).sum()', () => [V(), hasNot('k'), values('n'), sum()], false],
    ['hasNot(k).values(n).fold()', () => [V(), hasNot('k'), values('n'), fold()], false],
    ['hasLabel(T).has(k).values(n)', () => [V(), hasLabel('T'), has('k'), values('n')], true],
    ['hasLabel(T).hasNot(k).values(n)', () => [V(), hasLabel('T'), hasNot('k'), values('n')], true],
    [
      'hasLabel(T).hasNot(k).values(n).sum()',
      () => [V(), hasLabel('T'), hasNot('k'), values('n'), sum()],
      true,
    ],
  ];

  for (const [name, steps, labelled] of shapes) {
    test(name, () => {
      const fast = traversal(...steps());
      const [head, ...rest] = steps();
      const slow = traversal(head, identity(), ...rest);
      const before = labelHasValuesRunsForTest();
      const got = JSON.stringify(toArray(fast, g));

      // `run()` reaches a has-values walk (the labelled rung, its residual, or the unlabelled residual).
      expect(labelHasValuesRunsForTest()).toBeGreaterThan(before);
      expect(got).toBe(JSON.stringify(toArray(slow, g)));

      if (labelled && rest.length === 3) {
        expect(labelHasValuesShortcut(fast, g)).toBeDefined();
      }
    });
  }

  test('not vacuous: presence keeps a stored null, absence keeps only the vertices without k, and they partition', () => {
    const all = toArray(traversal(V(), values('n')), g).length;
    const present = toArray(traversal(V(), has('k'), values('n')), g).length;
    const absent = toArray(traversal(V(), hasNot('k'), values('n')), g).length;
    const nullK = [...g.vertices].filter(
      (v) => v.properties.k === null && 'n' in v.properties,
    ).length;

    expect(nullK).toBeGreaterThan(0);
    expect(absent).toBeGreaterThan(0);
    expect(present + absent).toBe(all);
  });

  test('declines a two-key hasKey / hasNot', () => {
    expect(
      unindexedHasValuesResidual(traversal(V(), hasKey('k', 'n'), values('n'), sum()), g),
    ).toBeUndefined();
    expect(
      unindexedHasValuesResidual(traversal(V(), hasNot('k', 'n'), values('n'), sum()), g),
    ).toBeUndefined();
  });
});
