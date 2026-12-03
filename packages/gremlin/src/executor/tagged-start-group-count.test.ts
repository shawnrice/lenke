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

import {
  V,
  as_,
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
} from '../index.js';
import { taggedStartGroupCount } from './tagged-start-group-count.js';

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

  test('min/max: strings under the total order, and a -0 / 0 tie keeps the first-seen value', () => {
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
      const [got] = taggedStartGroupCount(fused, t) ?? [];
      const [want] = toArray(generic, t);

      expect(Object.is(got, want)).toBe(true);
    }
  });

  test('min/max decline a list value (values(k) of a list is not one value); the pipeline still answers', () => {
    const fused = traversal(V(), as_('t'), out('E'), select('t'), values('k'), min());
    const generic = traversal(V(), identity(), as_('t'), out('E'), select('t'), values('k'), min());

    expect(taggedStartGroupCount(fused, g)).toBeUndefined();
    expect(JSON.stringify(toArray(fused, g))).toBe(JSON.stringify(toArray(generic, g)));
  });

  test('dedup().count() declines a dedup with a by or labels, and a local count', () => {
    for (const plan of [
      traversal(V(), as_('t'), out('E'), select('t'), dedupe().by('k'), count()),
      traversal(V(), as_('t'), out('E'), select('t'), dedupe(), count(Scope.local)),
    ]) {
      expect(taggedStartGroupCount(plan, g)).toBeUndefined();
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
      // A group whose value-by is not a bare count() is not a groupCount.
      traversal(
        V(),
        as_('a'),
        out('E'),
        select('a'),
        group()
          .by('k')
          .by(traversal(values('k'), count())),
      ),
    ]) {
      expect(taggedStartGroupCount(plan, g)).toBeUndefined();
    }
  });
});
