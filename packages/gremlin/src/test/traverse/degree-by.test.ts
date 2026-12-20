import { describe, expect, test } from 'bun:test';

/**
 * Item 2988: `by(out|in|both(labels).count())` over a vertex answered as its DEGREE from the adjacency buckets, in
 * `evalBy`, so `groupCount().by(…)`, `order().by(…)`, `project().by(…)` and the rest stop running a sub-traversal per
 * element. ORACLE: `by(<hop>, identity(), count())`, which is not exactly a hop then `count()`.
 */
import { Graph } from '@lenke/core';

import {
  Order,
  Scope,
  eq,
  gt,
  is,
  local,
  lt,
  sum,
  where,
  V,
  both,
  count,
  E,
  group,
  groupCount,
  hasId,
  identity,
  in_ as inV,
  out,
  order,
  project,
  toArray,
  traversal,
  values,
} from '../../index.js';

/** Uneven degrees, self-loops and a parallel pair; `twoType` adds edges carrying TWO types. */
const build = (twoType: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i, k: i % 4 },
    });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 7 + 3) % 20, ['E']);

    if (i % 3 !== 0) {
      edge(i, (i * i + 5) % 20, i % 2 === 0 ? ['F'] : ['E']);
    }
  }

  edge(4, 4, ['E']);
  edge(9, 9, ['F']);
  edge(6, 11, ['E']);
  edge(6, 11, ['E']);

  if (twoType) {
    edge(10, 12, ['E', 'F']);
    edge(13, 13, ['E', 'F']);
  }

  return g;
};

type Hop = ReturnType<typeof out>;

const hops: [string, () => Hop][] = [
  ['out(E)', () => out('E')],
  ['in(E)', () => inV('E')],
  ['both(E)', () => both('E')],
  ['out(F)', () => out('F')],
  ['out()', () => out()],
  ['in()', () => inV()],
  ['both()', () => both()],
  ['out(E, F)', () => out('E', 'F')],
  ['both(E, F)', () => both('E', 'F')],
];

for (const twoType of [false, true]) {
  describe(`degree by() over vertices (item 2988), ${twoType ? 'WITH' : 'without'} two-type edges`, () => {
    const g = build(twoType);

    for (const [name, hop] of hops) {
      const fast = traversal(hop(), count());
      const slow = traversal(hop(), identity(), count());

      test(`groupCount().by(${name}.count())`, () => {
        expect(toArray(traversal(V(), groupCount().by(fast)), g)).toEqual(
          toArray(traversal(V(), groupCount().by(slow)), g),
        );
      });

      test(`order().by(${name}.count(), desc).by(n)`, () => {
        expect(
          toArray(traversal(V(), order().by(fast, Order.desc).by('n'), values('n')), g),
        ).toEqual(toArray(traversal(V(), order().by(slow, Order.desc).by('n'), values('n')), g));
      });

      test(`project(d).by(${name}.count())`, () => {
        expect(toArray(traversal(V(), project('d', 'n').by(fast).by('n')), g)).toEqual(
          toArray(traversal(V(), project('d', 'n').by(slow).by('n')), g),
        );
      });

      test(`group().by(k).by(${name}.count()) — a by() over a non-vertex value takes the sub-plan`, () => {
        expect(toArray(traversal(V(), group().by('k').by(fast)), g)).toEqual(
          toArray(traversal(V(), group().by('k').by(slow)), g),
        );
      });
    }

    // Item 2989: the same degree behind `where(… .is(pred))` and `local(…)`.
    for (const [name, hop] of hops) {
      for (const [pname, pred] of [
        ['gt(1)', () => gt(1)],
        ['eq(0)', () => eq(0)],
        ['lt(3)', () => lt(3)],
      ] as const) {
        test(`where(${name}.count().is(${pname}))`, () => {
          expect(
            toArray(traversal(V(), where(traversal(hop(), count(), is(pred()))), values('n')), g),
          ).toEqual(
            toArray(
              traversal(V(), where(traversal(hop(), identity(), count(), is(pred()))), values('n')),
              g,
            ),
          );
        });
      }

      test(`local(${name}.count()) rows and sum`, () => {
        expect(toArray(traversal(V(), local(traversal(hop(), count()))), g)).toEqual(
          toArray(traversal(V(), local(traversal(hop(), identity(), count()))), g),
        );
        expect(toArray(traversal(V(), local(traversal(hop(), count())), sum()), g)).toEqual(
          toArray(traversal(V(), local(traversal(hop(), identity(), count())), sum()), g),
        );
      });
    }

    test('over EDGES (not vertices) the sub-plan still runs', () => {
      expect(toArray(traversal(E(), project('d').by(traversal(out(), count()))), g)).toEqual(
        toArray(traversal(E(), project('d').by(traversal(out(), identity(), count()))), g),
      );
    });
  });
}

test('not vacuous: degrees vary, and a self-loop counts twice under both()', () => {
  const g = build(false);
  const degrees = toArray(traversal(V(), project('d').by(traversal(both('E'), count()))), g) as {
    d: number;
  }[];

  expect(new Set(degrees.map((r) => r.d)).size).toBeGreaterThan(2);
  // v4 has an E self-loop: both(E) meets it from each side, as the walk does.
  const [row] = toArray(
    traversal(V(), hasId('v4'), project('d').by(traversal(both('E'), count()))),
    g,
  ) as { d: number }[];

  const [walked] = toArray(traversal(V(), hasId('v4'), both('E'), count()), g) as number[];

  expect(row.d).toBe(walked);
});

describe('what the degree path must NOT take (item 2988)', () => {
  const g = build(false);

  // `count(local)` counts inside each traverser's value, not the traversers: not a degree.
  test('by(out().count(local))', () => {
    expect(
      toArray(traversal(V(), project('d').by(traversal(out('E'), count(Scope.local)))), g),
    ).toEqual(
      toArray(
        traversal(V(), project('d').by(traversal(out('E'), identity(), count(Scope.local)))),
        g,
      ),
    );
  });

  // A NON-ELEMENT value: the walk decides what `out()` of a number does (raise or nothing), not a bucket read.
  test('by(out().count()) over numbers', () => {
    const run = (sub: ReturnType<typeof traversal>): string => {
      try {
        return JSON.stringify(toArray(traversal(V(), values('n'), project('d').by(sub)), g));
      } catch (error) {
        return `raised: ${String(error)}`;
      }
    };

    expect(run(traversal(out('E'), count()))).toBe(run(traversal(out('E'), identity(), count())));
  });
});

describe('where / local over non-vertex values take the sub-plan (item 2989)', () => {
  const g = build(false);

  // A step AFTER the `is` (a second `is`) is not the degree test's shape: the whole plan must run.
  // v6 has out-degree 3 (an E edge and a parallel pair), so `lt(3)` excludes something the first `is` keeps.
  test('where(out.count().is(gt(1)).is(lt(3)))', () => {
    expect(
      toArray(
        traversal(V(), where(traversal(out('E'), count(), is(gt(1)), is(lt(3)))), values('n')),
        g,
      ),
    ).toEqual(
      toArray(
        traversal(
          V(),
          where(traversal(out('E'), identity(), count(), is(gt(1)), is(lt(3)))),
          values('n'),
        ),
        g,
      ),
    );
  });

  test('where(out().count().is(eq(0))) and local(out().count()) over numbers', () => {
    const run = (t: ReturnType<typeof traversal>): string => {
      try {
        return JSON.stringify(toArray(t, g));
      } catch (error) {
        return `raised: ${String(error)}`;
      }
    };

    expect(
      run(traversal(V(), values('n'), where(traversal(out('E'), count(), is(eq(0)))), count())),
    ).toBe(
      run(
        traversal(
          V(),
          values('n'),
          where(traversal(out('E'), identity(), count(), is(eq(0)))),
          count(),
        ),
      ),
    );
    expect(run(traversal(V(), values('n'), local(traversal(out('E'), count())), sum()))).toBe(
      run(traversal(V(), values('n'), local(traversal(out('E'), identity(), count())), sum())),
    );
  });
});
