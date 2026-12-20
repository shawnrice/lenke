// Owner ruling Q1 (item 3727): Gremlin's `sum` / `mean` / `min` / `max` over an EMPTY stream emit NO ROW, and over a
// stream of only nulls emit `null` — TinkerPop 3.7.3 probed for both (`g.V().values('nope').sum()` is `[]`,
// `g.inject(null).sum()` is `[null]`). `count` stays `[0]`.
//
// THE ORACLE IS THE RULE ITSELF, not a second route: the TS engine has no switch that turns its shortcuts off, and
// several dozen of them answered the empty case on their own (`[null]`), each by its own reasoning. So every shape
// below runs over three graphs that differ ONLY in the reduced key — ABSENT everywhere (no row), a stored NULL
// everywhere (`null`), and numbers (an answer) — and is checked against what the rule says. 300 vertices, so the
// dense-table routes that switch on past 256 (`DENSE_AFTER`) take part.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  as_,
  choose,
  coalesce,
  constant,
  count,
  group,
  has,
  hasLabel,
  local,
  max,
  mean,
  min,
  optional,
  out,
  outE,
  project,
  select,
  sum,
  toArray,
  traversal,
  union,
  V,
  values,
} from '../../index.js';

type Fill = 'absent' | 'null' | 'num';

const build = (fill: Fill): Graph => {
  const g = new Graph();
  const n = 300;
  const vs = [];

  for (let i = 0; i < n; i += 1) {
    const props: Record<string, unknown> = { k: i % 3 };

    if (fill !== 'absent') {
      props.n = fill === 'null' ? null : i % 7;
    }

    vs.push(g.addVertex({ id: `v${i}`, labels: [i % 2 === 0 ? 'P' : 'Q'], properties: props }));
  }

  for (let i = 0; i < n; i += 1) {
    for (const d of [1, 7]) {
      const props: Record<string, unknown> = {};

      if (fill !== 'absent') {
        props.w = fill === 'null' ? null : (i + d) % 5;
      }

      g.addEdge({
        id: `e${i}-${d}`,
        from: vs[i],
        to: vs[(i + d) % n],
        labels: ['E'],
        properties: props,
      });
    }
  }

  return g;
};

const GRAPHS = { absent: build('absent'), null: build('null'), num: build('num') };

type Reducer = typeof sum;

const REDUCERS: [string, Reducer][] = [
  ['sum', sum],
  ['mean', mean],
  ['min', min],
  ['max', max],
];

/** Shapes whose whole answer is ONE reduced value: `[]` over nothing, `[null]` over only nulls. */
const SCALAR = (r: Reducer): [string, ReturnType<typeof traversal>][] => [
  ['V().values(n)', traversal(V(), values('n'), r())],
  ['hasLabel(P).values(n)', traversal(V(), hasLabel('P'), values('n'), r())],
  ['has(k, 1).values(n)', traversal(V(), has('k', 1), values('n'), r())],
  ['out(E).values(n)', traversal(V(), out('E'), values('n'), r())],
  ['out(E).out(E).values(n)', traversal(V(), out('E'), out('E'), values('n'), r())],
  ['outE(E).values(w)', traversal(V(), outE('E'), values('w'), r())],
  [
    'coalesce(values(n), values(m))',
    traversal(V(), coalesce(traversal(values('n')), traversal(values('m'))), r()),
  ],
  [
    'local(out(E).values(n).max())',
    traversal(V(), local(traversal(out('E'), values('n'), max())), r()),
  ],
  [
    'local(outE(E).values(w).sum())',
    traversal(V(), local(traversal(outE('E'), values('w'), sum())), r()),
  ],
  [
    'as(t).out(E).select(t).values(n)',
    traversal(V(), as_('t'), out('E'), select('t'), values('n'), r()),
  ],
  [
    'choose(has(k,1), values(n), values(n))',
    traversal(
      V(),
      choose(traversal(has('k', 1)), traversal(values('n')), traversal(values('n'))),
      r(),
    ),
  ],
  [
    'union(values(n), values(n))',
    traversal(V(), union(traversal(values('n')), traversal(values('n'))), r()),
  ],
];

/** `group().by(k).by(<reducer>)`: every group dropped over nothing, every group `null` over only nulls. */
const GROUPED = (r: Reducer): [string, ReturnType<typeof traversal>][] => [
  [
    'group by(k) by(values(n))',
    traversal(
      V(),
      group()
        .by('k')
        .by(traversal(values('n'), r())),
    ),
  ],
  [
    'group by(k) by(out(E).values(n))',
    traversal(
      V(),
      group()
        .by('k')
        .by(traversal(out('E'), values('n'), r())),
    ),
  ],
  [
    'group by(k) by(outE(E).values(w))',
    traversal(
      V(),
      group()
        .by('k')
        .by(traversal(outE('E'), values('w'), r())),
    ),
  ],
  [
    'out(E).group by(k) by(values(n))',
    traversal(
      V(),
      out('E'),
      group()
        .by('k')
        .by(traversal(values('n'), r())),
    ),
  ],
];

describe('owner ruling Q1: an empty Gremlin reducer emits no row, an all-null one null', () => {
  for (const [rn, r] of REDUCERS) {
    for (const [name, plan] of SCALAR(r)) {
      test(`${name}.${rn}()`, () => {
        expect(toArray(plan, GRAPHS.absent)).toEqual([]);
        expect(toArray(plan, GRAPHS.null)).toEqual([null]);

        const answered = toArray(plan, GRAPHS.num);

        expect(answered).toHaveLength(1);
        expect(typeof answered[0]).toBe('number');
      });
    }

    for (const [name, plan] of GROUPED(r)) {
      test(`${name}.${rn}()`, () => {
        const [none] = toArray(plan, GRAPHS.absent) as Map<unknown, unknown>[];
        const [nulls] = toArray(plan, GRAPHS.null) as Map<unknown, unknown>[];

        expect(none.size).toBe(0);
        expect(nulls.size).toBe(3);
        expect([...nulls.values()].every((v) => v === null)).toBe(true);
      });
    }

    test(`local(out(E).values(n).${rn}()) emits nothing for a vertex with no value`, () => {
      const plan = traversal(V(), local(traversal(out('E'), values('n'), r())));

      expect(toArray(plan, GRAPHS.absent)).toEqual([]);
      expect(toArray(plan, GRAPHS.null)).toEqual(Array.from({ length: 300 }, () => null));
    });

    test(`project(s).by(out(E).values(n).${rn}()) omits the key over nothing`, () => {
      const plan = traversal(V(), project('s').by(traversal(out('E'), values('n'), r())));

      expect(
        toArray(plan, GRAPHS.absent).every((row) => Object.keys(row as object).length === 0),
      ).toBe(true);
      expect(toArray(plan, GRAPHS.null).every((row) => (row as { s: unknown }).s === null)).toBe(
        true,
      );
    });
  }

  test('coalesce(values(n), constant(0)).sum(): only nulls is null, nothing falls back to 0', () => {
    // Every vertex's X yields a stored null, so no fallback `0` joins the stream: the sum is `null`. With `n` absent
    // every vertex falls back, so it is `0`. (A split that summed X alone cannot tell the first case from a mix.)
    const plan = traversal(V(), coalesce(traversal(values('n')), traversal(constant(0))), sum());

    expect(toArray(plan, GRAPHS.null)).toEqual([null]);
    expect(toArray(plan, GRAPHS.absent)).toEqual([0]);
  });

  test('count is not one of them: [0] over nothing', () => {
    expect(toArray(traversal(V(), values('n'), count()), GRAPHS.absent)).toEqual([0]);
  });

  test('an optional() whose body is a reducer may now emit nothing, so its fallback is live', () => {
    // Before Q1 the body "always produced" (`bodyAlwaysProduces`), so the branch took a NUMBER frontier and `out()`
    // after it was rejected statically. Over nothing the body is empty and the vertex passes through.
    const plan = traversal(
      V(),
      hasLabel('P'),
      optional(traversal(values('n'), sum())),
      out('E'),
      count(),
    );

    expect(toArray(plan, GRAPHS.absent)).toEqual([300]);
  });
});
