import { describe, expect, test } from 'bun:test';

/**
 * Item 2943: `V()[.hasLabel(L)].as(a).<hops>.select(a).groupCount().by(k)` from WALK COUNTS (948 -> 3.4 ms at
 * three hops). Every path from a start selects that start, so the answer is the start's key counted once per walk.
 *
 * ORACLE: the same traversal with an `identity()` between two hops, which the shape refuses, so it runs the
 * generic pipeline with real paths. Compared as ARRAYS of the Map's entries (first-seen order included). The
 * fixture holds two edge types, a second vertex label on some vertices, absent / null / list / look-alike keys,
 * and DEAD-END starts (no walk of the full length), which must contribute no bucket.
 */
import { Graph } from '@lenke/core';

import { taggedStartGroupCount } from '../../executor/branch/tagged-start-group-count.js';
import {
  V,
  as_,
  both,
  count,
  group,
  groupCount,
  hasLabel,
  identity,
  dedupe,
  in_ as inV,
  max,
  mean,
  min,
  out,
  Scope,
  select,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const KEYS: unknown[] = [1, 2, null, 'x', [1, 2], '[n1,n2,]', 2, true];
const M = 29;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < M; i += 1) {
    const properties: Record<string, unknown> = {};
    const k = KEYS[i % KEYS.length];

    if (i % 5 !== 4) {
      properties.k = Array.isArray(k) ? [...k] : k;
    }

    // Item 2948's summed property: negative and positive integers, a stored null, some absent.
    if (i % 6 === 5) {
      properties.n = null;
    } else if (i % 4 !== 3) {
      properties.n = i * 3 - 40;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  // Vertices 25-28 have no out-edge at all: dead-end starts.
  for (let i = 0; i < 25; i += 1) {
    for (const [d, label] of [
      [1, 'E'],
      [4, 'E'],
      [7, 'F'],
    ] as const) {
      g.addEdge({
        id: `e${i}-${d}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 3 + d) % M}`)!,
        labels: [label],
        properties: {},
      });
    }
  }

  return g;
};

/** Any result as JSON, a Map as its entries in order (item 2951's regression spans scalar and Map tails). */
const json = (g: Graph, plan: Parameters<typeof toArray>[0]): string =>
  JSON.stringify(toArray(plan, g), (_k, v: unknown) => (v instanceof Map ? [...v] : v));

const entries = (g: Graph, plan: Parameters<typeof toArray>[0]): string => {
  const [m] = toArray(plan, g) as Map<unknown, number>[];

  return JSON.stringify([...m]);
};

describe('start-keyed groupCount from walk counts (item 2943)', () => {
  const g = build();

  for (const hop of [
    ['out(E)', () => out('E')],
    ['in(E)', () => inV('E')],
    ['out(E, F)', () => out('E', 'F')],
    // Item 2956: a `both` run (out table, then in table).
    ['both(E)', () => both('E')],
  ] as const) {
    for (const hops of [1, 2, 3]) {
      for (const label of [undefined, 'Q']) {
        test(`${label === undefined ? '' : `hasLabel(${label}) `}${hops} x ${hop[0]}`, () => {
          const head = label === undefined ? [V()] : [V(), hasLabel(label)];
          const run = Array.from({ length: hops }, () => hop[1]());
          const fused = traversal(...head, as_('a'), ...run, select('a'), groupCount().by('k'));

          expect(taggedStartGroupCount(fused, g)).not.toBeUndefined();

          if (hops > 1) {
            const generic = traversal(
              ...head,
              as_('a'),
              run[0],
              identity(),
              ...run.slice(1),
              select('a'),
              groupCount().by('k'),
            );

            expect(entries(g, fused)).toBe(entries(g, generic));
          } else {
            const generic = traversal(
              ...head,
              as_('a'),
              run[0],
              identity(),
              select('a'),
              groupCount().by('k'),
            );

            expect(entries(g, fused)).toBe(entries(g, generic));
          }
        });
      }
    }
  }

  // Item 2947: a MIDDLE tag, `pre` hops before `as(b)`. ORACLE: an `identity()` right after the head, which the
  // shape refuses (no hop and no `as` follows it), so the generic pipeline runs with real paths.
  for (const hop of [
    ['out(E)', () => out('E')],
    ['in(E)', () => inV('E')],
    ['out(E, F)', () => out('E', 'F')],
    // Item 2956: a `both` run (out table, then in table).
    ['both(E)', () => both('E')],
  ] as const) {
    for (const pre of [1, 2]) {
      for (const post of [1, 2]) {
        for (const label of [undefined, 'Q']) {
          test(`middle tag: ${label === undefined ? '' : `hasLabel(${label}) `}${pre} x ${hop[0]} as(b) ${post} x`, () => {
            const head = label === undefined ? [V()] : [V(), hasLabel(label)];
            const before = Array.from({ length: pre }, () => hop[1]());
            const after = Array.from({ length: post }, () => hop[1]());
            const fused = traversal(
              ...head,
              ...before,
              as_('b'),
              ...after,
              select('b'),
              groupCount().by('k'),
            );
            const generic = traversal(
              ...head,
              identity(),
              ...before,
              as_('b'),
              ...after,
              select('b'),
              groupCount().by('k'),
            );

            expect(taggedStartGroupCount(fused, g)).not.toBeUndefined();
            expect(entries(g, fused)).toBe(entries(g, generic));
          });
        }
      }
    }
  }

  test('middle tag: not vacuous (multiplicities above one from BOTH factors, several keys)', () => {
    const [m] = toArray(
      traversal(V(), out('E'), as_('b'), out('E'), out('E'), select('b'), groupCount().by('k')),
      g,
    ) as Map<unknown, number>[];

    expect(m.size).toBeGreaterThan(3);
    expect([...m.values()].some((c) => c > 4)).toBe(true);
    // The prefix factor varies (a middle vertex reached by several starts counts more), so not every count is S.
    expect(new Set(m.values()).size).toBeGreaterThan(1);
  });

  test('middle tag declines: mixed directions across the tag, the group(count) spelling with a traversal value', () => {
    for (const plan of [
      traversal(V(), out('E'), as_('b'), inV('E'), select('b'), groupCount().by('k')),
      traversal(V(), out('E'), as_('b'), out('F'), select('b'), groupCount().by('k')),
      traversal(V(), out('E'), as_('b'), select('b'), groupCount().by('k')),
    ]) {
      expect(taggedStartGroupCount(plan, g)).toBeUndefined();
    }
  });

  // Item 2948: `values(n).sum()` / `.mean()` after the select, start and middle tags, against the generic pipeline
  // (an `identity()` after the head). BIT-identical, so compared as strings of the exact doubles.
  for (const reducer of [
    ['sum', () => sum()],
    ['mean', () => mean()],
  ] as const) {
    for (const pre of [0, 1]) {
      for (const post of [1, 2, 3]) {
        test(`${reducer[0]}: ${pre} x out(E) as(t) ${post} x out(E) select(t).values(n)`, () => {
          const before = Array.from({ length: pre }, () => out('E'));
          const after = Array.from({ length: post }, () => out('E'));
          const fused = traversal(
            V(),
            ...before,
            as_('t'),
            ...after,
            select('t'),
            values('n'),
            reducer[1](),
          );
          const generic = traversal(
            V(),
            identity(),
            ...before,
            as_('t'),
            ...after,
            select('t'),
            values('n'),
            reducer[1](),
          );
          const got = taggedStartGroupCount(fused, g);

          expect(got).not.toBeUndefined();
          expect(String(got)).toBe(String(toArray(generic, g)));
          expect(String(toArray(fused, g))).toBe(String(toArray(generic, g)));
        });
      }
    }
  }

  test('sum: not vacuous (negatives, nulls and absent keys all reached; a non-integer mean)', () => {
    const [m] = toArray(
      traversal(V(), as_('t'), out('E'), select('t'), values('n'), mean()),
      g,
    ) as number[];

    expect(Number.isInteger(m)).toBe(false);
    expect([...g.vertices].some((v) => v.properties.n === null)).toBe(true);
    expect(
      [...g.vertices].some((v) => typeof v.properties.n === 'number' && v.properties.n < 0),
    ).toBe(true);
  });

  test('sum declines where the weighted sum would not be bit-identical, or the generic one raises', () => {
    const tiny = (n: unknown): Graph => {
      const t = new Graph();

      t.addVertex({ id: 'a', labels: ['P'], properties: { n } });
      t.addVertex({ id: 'b', labels: ['P'], properties: { n: 1 } });

      for (const [id, to] of [
        ['e1', 'b'],
        ['e2', 'b'],
      ]) {
        t.addEdge({
          id,
          from: t.getVertexById('a')!,
          to: t.getVertexById(to)!,
          labels: ['E'],
          properties: {},
        });
      }

      return t;
    };
    const plan = traversal(V(), as_('t'), out('E'), select('t'), values('n'), sum());

    // A fraction: re-association would round differently, so the rung declines and the pipeline answers.
    expect(taggedStartGroupCount(plan, tiny(0.1))).toBeUndefined();
    expect(toArray(plan, tiny(0.1))).toEqual([0.1 + 0.1]);
    // Past 2^53 once weighted (two walks from `a`).
    expect(taggedStartGroupCount(plan, tiny(2 ** 52 + 1))).toBeUndefined();
    // A string: the generic `sum` RAISES, and the rung must not answer instead.
    expect(taggedStartGroupCount(plan, tiny('x'))).toBeUndefined();
    expect(() => toArray(plan, tiny('x'))).toThrow();
    // Inside the bound it answers.
    expect(taggedStartGroupCount(plan, tiny(7))).toEqual([14]);
    // A local-scoped sum is another question.
    expect(
      taggedStartGroupCount(
        traversal(V(), as_('t'), out('E'), select('t'), values('n'), sum(Scope.local)),
        tiny(7),
      ),
    ).toBeUndefined();
  });

  test('no numeric value at all answers null, as the generic sum does', () => {
    const plan = traversal(V(), as_('t'), out('E'), select('t'), values('absent'), sum());
    const generic = traversal(
      V(),
      identity(),
      as_('t'),
      out('E'),
      select('t'),
      values('absent'),
      sum(),
    );

    expect(taggedStartGroupCount(plan, g)).toEqual(toArray(generic, g));
  });

  // Item 2949: `values(n).min()` / `.max()` and `dedup().count()` after the select, start and middle tags.
  for (const tail of [
    ['values(n).min()', () => [values('n'), min()]],
    ['values(n).max()', () => [values('n'), max()]],
    ['dedup().count()', () => [dedupe(), count()]],
  ] as const) {
    for (const pre of [0, 1]) {
      for (const post of [1, 2]) {
        test(`${tail[0]}: ${pre} x out(E) as(t) ${post} x out(E) select(t)`, () => {
          const before = Array.from({ length: pre }, () => out('E'));
          const after = Array.from({ length: post }, () => out('E'));
          const fused = traversal(V(), ...before, as_('t'), ...after, select('t'), ...tail[1]());
          const generic = traversal(
            V(),
            identity(),
            ...before,
            as_('t'),
            ...after,
            select('t'),
            ...tail[1](),
          );
          const got = taggedStartGroupCount(fused, g);

          expect(got).not.toBeUndefined();
          expect(got).toEqual(toArray(generic, g));
        });
      }
    }
  }

  // Item 3624: `dedup().count()` counts the distinct tagged vertices straight from the walk counts. Under a
  // `hasLabel(Q)` start, vertices OUTSIDE `Q` also have complete walks, so the count must test the start label.
  for (const pre of [0, 1, 2]) {
    for (const hop of [out, both]) {
      test(`dedup().count(): hasLabel(Q) ${pre} x ${hop.name}(E) as(t) ${hop.name}(E) select(t)`, () => {
        const before = Array.from({ length: pre }, () => hop('E'));
        const fused = traversal(
          V(),
          hasLabel('Q'),
          ...before,
          as_('t'),
          hop('E'),
          select('t'),
          dedupe(),
          count(),
        );
        const generic = traversal(
          V(),
          hasLabel('Q'),
          identity(),
          ...before,
          as_('t'),
          hop('E'),
          select('t'),
          dedupe(),
          count(),
        );
        const got = taggedStartGroupCount(fused, g);

        expect(got).not.toBeUndefined();
        expect(got).toEqual(toArray(generic, g));
      });
    }
  }

  test('min/max: a -0 / 0 tie keeps the first-seen value, and a number with a string RAISES on both routes', () => {
    const t = new Graph();

    for (const [id, n] of [
      ['a', 0],
      ['b', -0],
      ['c', 'zeta'],
      ['d', 'alpha'],
    ] as const) {
      t.addVertex({ id, labels: ['P'], properties: { n, m: typeof n === 'number' ? n : 1 } });
    }

    for (const [i, from] of ['a', 'b', 'c', 'd'].entries()) {
      t.addEdge({
        id: `e${i}`,
        from: t.getVertexById(from)!,
        to: t.getVertexById('a')!,
        labels: ['E'],
        properties: {},
      });
    }

    for (const [key, reducer] of [
      ['n', min],
      ['n', max],
      ['m', min],
      ['m', max],
    ] as const) {
      const fused = traversal(V(), as_('t'), out('E'), select('t'), values(key), reducer());
      const generic = traversal(
        V(),
        identity(),
        as_('t'),
        out('E'),
        select('t'),
        values(key),
        reducer(),
      );

      // `n` mixes numbers and strings: min/max over them RAISE (owner ruling 2026-12-13, Q2), from the fused fold and
      // the generic pipeline alike. `m` is numbers only, so it still answers, and its -0 / 0 tie is the point.
      if (key === 'n') {
        expect(() => taggedStartGroupCount(fused, t)).toThrow(/cannot compare across types/);
        expect(() => toArray(generic, t)).toThrow(/cannot compare across types/);
        continue;
      }

      const [got] = taggedStartGroupCount(fused, t) ?? [];
      const [want] = toArray(generic, t);

      expect(Object.is(got, want)).toBe(true);
    }
  });

  test('min/max decline a list value (values(k) of a list is not one value); the pipeline decides', () => {
    const fused = traversal(V(), as_('t'), out('E'), select('t'), values('k'), min());
    const generic = traversal(V(), identity(), as_('t'), out('E'), select('t'), values('k'), min());
    const outcome = (f: () => unknown): string => {
      try {
        return JSON.stringify(f());
      } catch (error) {
        return `RAISED ${(error as Error).message}`;
      }
    };

    // The rung must never ANSWER here: it declines on the list or, meeting the fixture's string beside a number first,
    // raises the mutual-comparability fault (owner ruling 2026-12-13, Q2) — the pipeline's outcome either way.
    // `JSON.stringify(undefined)` is `undefined`, not a string — so a decline reads back as `undefined` here.
    const rung = outcome(() => taggedStartGroupCount(fused, g)) as string | undefined;

    expect(
      rung === undefined || rung.startsWith('RAISED min()/max() cannot compare across types'),
    ).toBe(true);
    expect(outcome(() => toArray(fused, g))).toBe(outcome(() => toArray(generic, g)));
  });

  test('dedup().count() declines a dedup with a by or labels, and a local count', () => {
    for (const plan of [
      traversal(V(), as_('t'), out('E'), select('t'), dedupe().by('k'), count()),
      traversal(V(), as_('t'), out('E'), select('t'), dedupe(), count(Scope.local)),
    ]) {
      expect(taggedStartGroupCount(plan, g)).toBeUndefined();
    }
  });

  // Item 2950: `group().by(k).by(values(n).<reducer>())`, start and middle tags, against the generic pipeline.
  for (const reducer of [
    ['sum', () => sum()],
    ['mean', () => mean()],
    ['min', () => min()],
    ['max', () => max()],
    ['count', () => count()],
  ] as const) {
    for (const pre of [0, 1]) {
      for (const post of [1, 2]) {
        test(`group().by(k).by(values(n).${reducer[0]}()): ${pre} x out(E) as(t) ${post} x out(E)`, () => {
          const before = Array.from({ length: pre }, () => out('E'));
          const after = Array.from({ length: post }, () => out('E'));
          const tail = () =>
            group()
              .by('k')
              .by(traversal(values('n'), reducer[1]()));
          const fused = traversal(V(), ...before, as_('t'), ...after, select('t'), tail());
          const generic = traversal(
            V(),
            identity(),
            ...before,
            as_('t'),
            ...after,
            select('t'),
            tail(),
          );

          expect(taggedStartGroupCount(fused, g)).not.toBeUndefined();
          expect(entries(g, fused)).toBe(entries(g, generic));
        });
      }
    }
  }

  test('group(values.reducer) is not vacuous: a null bucket, an all-null-valued bucket, counts above one', () => {
    const [m] = toArray(
      traversal(
        V(),
        as_('t'),
        out('E'),
        out('E'),
        select('t'),
        group()
          .by('k')
          .by(traversal(values('n'), count())),
      ),
      g,
    ) as Map<unknown, number>[];

    expect(m.has(null)).toBe(true);
    expect([...m.values()].some((c) => c > 4)).toBe(true);
  });

  test('group(values.reducer) declines: a fraction, a string sum (the pipeline raises), a list min, a traversal key', () => {
    const tiny = (n: unknown): Graph => {
      const t = new Graph();

      t.addVertex({ id: 'a', labels: ['P'], properties: { k: 1, n } });
      t.addVertex({ id: 'b', labels: ['P'], properties: { k: 1, n: 1 } });
      t.addEdge({
        id: 'e',
        from: t.getVertexById('a')!,
        to: t.getVertexById('b')!,
        labels: ['E'],
        properties: {},
      });

      return t;
    };
    const plan = (r: () => ReturnType<typeof sum>) =>
      traversal(
        V(),
        as_('t'),
        out('E'),
        select('t'),
        group()
          .by('k')
          .by(traversal(values('n'), r())),
      );

    expect(taggedStartGroupCount(plan(sum), tiny(0.5))).toBeUndefined();
    expect(taggedStartGroupCount(plan(sum), tiny('x'))).toBeUndefined();
    expect(() => toArray(plan(sum), tiny('x'))).toThrow();
    expect(taggedStartGroupCount(plan(min), tiny([1, 2]))).toBeUndefined();
    expect(taggedStartGroupCount(plan(sum), tiny(3))).not.toBeUndefined();
    expect(
      taggedStartGroupCount(
        traversal(
          V(),
          as_('t'),
          out('E'),
          select('t'),
          group()
            .by(traversal(values('k')))
            .by(traversal(values('n'), sum())),
        ),
        tiny(3),
      ),
    ).toBeUndefined();
  });

  test('group(values.min/max): a -0 / 0 tie inside one bucket keeps the first-seen value, as generic', () => {
    const t = new Graph();

    for (const [id, n] of [
      ['a', 0],
      ['b', -0],
      ['c', -0],
      ['d', 0],
    ] as const) {
      t.addVertex({ id, labels: ['P'], properties: { k: id < 'c' ? 1 : 2, n } });
    }

    for (const [i, from] of ['a', 'b', 'c', 'd'].entries()) {
      t.addEdge({
        id: `e${i}`,
        from: t.getVertexById(from)!,
        to: t.getVertexById('a')!,
        labels: ['E'],
        properties: {},
      });
    }

    for (const reducer of [min, max]) {
      const tail = () =>
        group()
          .by('k')
          .by(traversal(values('n'), reducer()));
      const [got] = (taggedStartGroupCount(
        traversal(V(), as_('t'), out('E'), select('t'), tail()),
        t,
      ) ?? []) as Map<unknown, unknown>[];
      const [want] = toArray(
        traversal(V(), identity(), as_('t'), out('E'), select('t'), tail()),
        t,
      ) as Map<unknown, unknown>[];

      expect([...got.keys()]).toEqual([...want.keys()]);

      for (const k of want.keys()) {
        expect(Object.is(got.get(k), want.get(k))).toBe(true);
      }
    }
  });

  // ITEM 2951 FOUND A WRONG ANSWER items 2943-2950 shipped: an edge carrying TWO labels was walked twice by
  // `out()` and `out('E','F')`, because the shared table holds one copy per bucket. Every tail, on such a graph.
  test('an edge carrying two labels is walked once: every tail equals the generic pipeline', () => {
    const t = new Graph();

    for (const [i, id] of ['a', 'b', 'c'].entries()) {
      t.addVertex({ id, labels: ['P'], properties: { k: id, n: i + 1 } });
    }

    t.addEdge({
      id: 'ab',
      from: t.getVertexById('a')!,
      to: t.getVertexById('b')!,
      labels: ['E', 'F'],
      properties: {},
    });
    t.addEdge({
      id: 'bc',
      from: t.getVertexById('b')!,
      to: t.getVertexById('c')!,
      labels: ['E'],
      properties: {},
    });
    t.addEdge({
      id: 'ac',
      from: t.getVertexById('a')!,
      to: t.getVertexById('c')!,
      labels: ['F'],
      properties: {},
    });

    const tails = [
      () => [groupCount().by('k')],
      () => [group().by('k').by(count())],
      () => [values('n'), sum()],
      () => [values('n'), max()],
      () => [dedupe(), count()],
      () => [
        group()
          .by('k')
          .by(traversal(values('n'), sum())),
      ],
    ];

    for (const hop of [() => out(), () => out('E', 'F')]) {
      for (const tail of tails) {
        for (const pre of [0, 1]) {
          const before = Array.from({ length: pre }, () => hop());
          const fused = traversal(V(), ...before, as_('t'), hop(), select('t'), ...tail());
          const generic = traversal(
            V(),
            identity(),
            ...before,
            as_('t'),
            hop(),
            select('t'),
            ...tail(),
          );

          expect(json(t, fused)).toBe(json(t, generic));
        }
      }
    }
  });

  // Item 2944: `group().by(k).by(count())` is `groupCount().by(k)` (item 2939), and takes this rung too.
  test('the group().by(k).by(count()) spelling takes the rung and answers as groupCount does', () => {
    for (const hops of [1, 2, 3]) {
      const run = Array.from({ length: hops }, () => out('E'));
      const viaGroup = traversal(V(), as_('a'), ...run, select('a'), group().by('k').by(count()));
      const viaCount = traversal(V(), as_('a'), ...run, select('a'), groupCount().by('k'));
      const generic = traversal(
        V(),
        as_('a'),
        run[0],
        identity(),
        ...run.slice(1),
        select('a'),
        group().by('k').by(count()),
      );

      expect(taggedStartGroupCount(viaGroup, g)).not.toBeUndefined();
      expect(entries(g, viaGroup)).toBe(entries(g, viaCount));
      expect(entries(g, viaGroup)).toBe(entries(g, generic));
    }
  });

  test('the legacy groupCount({ by }) spelling too', () => {
    const fused = traversal(
      V(),
      as_('a'),
      out('E'),
      out('E'),
      select('a'),
      groupCount({ by: 'k' }),
    );
    const generic = traversal(
      V(),
      as_('a'),
      out('E'),
      identity(),
      out('E'),
      select('a'),
      groupCount({ by: 'k' }),
    );

    expect(entries(g, fused)).toBe(entries(g, generic));
  });

  test('not vacuous: multiplicities above one, the null bucket, the look-alikes apart, dead ends absent', () => {
    const [m] = toArray(
      traversal(V(), as_('a'), out('E'), out('E'), select('a'), groupCount().by('k')),
      g,
    ) as Map<unknown, number>[];

    expect([...m.values()].some((c) => c > 4)).toBe(true);
    expect(m.has(null)).toBe(true);
    expect([...m.keys()].filter((k) => Array.isArray(k))).toHaveLength(1);
    expect(m.has('[n1,n2,]')).toBe(true);
  });

  // Item 2943 declined this as "not a groupCount"; item 2950 admits it as a grouped `values(k).count()`.
  test('a group whose value-by is values(k).count() is now item 2950s grouped reducer, and answers as generic', () => {
    const tail = () =>
      group()
        .by('k')
        .by(traversal(values('k'), count()));
    const fused = traversal(V(), as_('a'), out('E'), select('a'), tail());
    const generic = traversal(V(), identity(), as_('a'), out('E'), select('a'), tail());

    expect(taggedStartGroupCount(fused, g)).not.toBeUndefined();
    expect(entries(g, fused)).toBe(entries(g, generic));
  });

  test('declines: mixed directions, a step between hops, another tag selected, a traversal by, V(id)', () => {
    for (const plan of [
      traversal(V(), as_('a'), out('E'), inV('E'), select('a'), groupCount().by('k')),
      traversal(V(), as_('a'), out('E'), identity(), out('E'), select('a'), groupCount().by('k')),
      traversal(V(), as_('a'), out('E'), as_('b'), out('E'), select('b'), groupCount().by('k')),
      traversal(V(), as_('a'), out('E'), select('a'), groupCount().by(traversal(out('E')))),
      traversal(V('v1'), as_('a'), out('E'), select('a'), groupCount().by('k')),
      traversal(V(), as_('a'), out('E'), out('F'), select('a'), groupCount().by('k')),
      // A tag that was never set: the generic `select` emits nothing, so the answer is an EMPTY Map. A mutant
      // dropping the tag match SURVIVED the earlier `as('b')` case, which the hop run already refused.
      traversal(V(), as_('a'), out('E'), out('E'), select('b'), groupCount().by('k')),
    ]) {
      expect(taggedStartGroupCount(plan, g)).toBeUndefined();
    }
  });
});
