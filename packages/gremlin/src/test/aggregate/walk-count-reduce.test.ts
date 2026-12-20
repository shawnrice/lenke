import { describe, expect, test } from 'bun:test';

/**
 * Item 2951: a `both` / multi-label hop chain under a global `values(k)` reducer, from forward walk counts.
 *
 * ORACLE: the same traversal with an `identity()` between the first two hops, which the shape refuses, so the
 * generic pipeline runs. Compared as the EXACT double (`Object.is`), because the rung's claim is bit-identity
 * under its exactness gate, not item 2401's precision contract.
 */
import { Graph } from '@lenke/core';

import { walkCountReduce } from '../../executor/aggregate/walk-count-reduce.js';
import {
  Scope,
  V,
  as_,
  both,
  bothE,
  dedupe,
  hasLabel,
  identity,
  inE,
  in_ as inV,
  max,
  mean,
  min,
  out,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const M = 31;

const build = (twoLabelEdge: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < M; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 6 === 5) {
      properties.n = null;
    } else if (i % 4 !== 3) {
      properties.n = i * 5 - 70;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    g.addEdge({
      id: `e${(e += 1)}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      // Item 2954's summed EDGE property: integers (negative too), a stored null, some absent.
      properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : (e % 11) - 4 },
    });
  };

  // Vertices 27-30 are isolated: dead ends in both directions.
  for (let i = 0; i < 27; i += 1) {
    edge(i, (i * 3 + 1) % 27, ['E']);
    edge(i, (i * 5 + 2) % 27, i % 2 === 0 ? ['E'] : ['F']);
  }

  // A self-loop (both() emits it twice), a parallel pair, and an edge carrying TWO labels.
  edge(4, 4, ['E']);
  edge(7, 9, ['E']);
  edge(7, 9, ['E']);

  if (twoLabelEdge) {
    edge(11, 12, ['E', 'F']);
  }

  return g;
};

const exact = (a: unknown, b: unknown): boolean =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  a.length === b.length &&
  a.every((x, i) => Object.is(x, b[i]));

describe('both / multi-label hop chains under a values reducer, from walk counts (item 2951)', () => {
  const g = build(false);
  const multi = build(true);
  const chains = [
    ['both x2', () => [both('E'), both('E')]],
    ['both x3', () => [both('E'), both('E'), both('E')]],
    ['out.both', () => [out('E'), both('E')]],
    ['both.in', () => [both('E'), inV('E')]],
    ['both(E,F) x2', () => [both('E', 'F'), both('E', 'F')]],
    ['out(E,F).out(E,F)', () => [out('E', 'F'), out('E', 'F')]],
    ['both() unlabeled x2', () => [both(), both()]],
    // Item 3030: PLAIN vertex chains, which the fused values walk used to own exclusively.
    ['out x2', () => [out('E'), out('E')]],
    ['out x3', () => [out('E'), out('E'), out('E')]],
    ['out.in', () => [out('E'), inV('E')]],
    ['in.out(F)', () => [inV('E'), out('F')]],
    // Item 3121: ONE directed hop, which the fused values walk owned until the counts proved 30x cheaper.
    ['out (one hop)', () => [out('E')]],
    ['in (one hop)', () => [inV('E')]],
  ] as const;
  const reducers = [
    ['sum', () => sum()],
    ['mean', () => mean()],
    ['min', () => min()],
    ['max', () => max()],
  ] as const;

  for (const [chainName, chain] of chains) {
    for (const [reducerName, reducer] of reducers) {
      for (const label of [undefined, 'Q']) {
        test(`${label === undefined ? '' : `hasLabel(${label}) `}${chainName} values(n).${reducerName}()`, () => {
          const head = label === undefined ? [V()] : [V(), hasLabel(label)];
          const [first, ...others] = chain();
          const fused = traversal(...head, first, ...others, values('n'), reducer());
          const generic = traversal(...head, first, identity(), ...others, values('n'), reducer());
          const got = walkCountReduce(fused, g);
          const want = toArray(generic, g);

          expect(got).not.toBeUndefined();
          expect(exact(got, want)).toBe(true);
          expect(exact(toArray(fused, g), want)).toBe(true);
        });
      }
    }
  }

  // Item 2954: an EDGE hop last, whose `values(w)` reads the edges.
  const vertexHops = [
    ['out', () => [out('E')]],
    ['both', () => [both('E')]],
    ['out.in', () => [out('E'), inV('E')]],
    ['out(E,F)', () => [out('E', 'F')]],
  ] as const;
  const edgeHops = [
    ['outE(E)', () => outE('E')],
    ['inE(E)', () => inE('E')],
    ['bothE(E)', () => bothE('E')],
    ['bothE()', () => bothE()],
    ['outE(E,F)', () => outE('E', 'F')],
  ] as const;

  for (const [vName, vHops] of vertexHops) {
    for (const [eName, eHop] of edgeHops) {
      for (const [reducerName, reducer] of reducers) {
        test(`${vName}.${eName}.values(w).${reducerName}()`, () => {
          const fused = traversal(V(), ...vHops(), eHop(), values('w'), reducer());
          const generic = traversal(V(), ...vHops(), identity(), eHop(), values('w'), reducer());
          const got = walkCountReduce(fused, g);
          const want = toArray(generic, g);

          expect(got).not.toBeUndefined();
          expect(exact(got, want)).toBe(true);
          expect(exact(toArray(fused, g), want)).toBe(true);
        });
      }
    }
  }

  // Item 3341: ZERO vertex hops from a LABELLED start — the edge tail runs on the label's own vertices.
  for (const [eName, eHop] of edgeHops) {
    for (const [reducerName, reducer] of reducers) {
      test(`hasLabel(Q).${eName}.values(w).${reducerName}() (no vertex hop)`, () => {
        const fused = traversal(V(), hasLabel('Q'), eHop(), values('w'), reducer());
        const generic = traversal(V(), hasLabel('Q'), identity(), eHop(), values('w'), reducer());
        const got = walkCountReduce(fused, g);
        const want = toArray(generic, g);

        expect(got).not.toBeUndefined();
        expect(exact(got, want)).toBe(true);
        expect(exact(toArray(fused, g), want)).toBe(true);
      });
    }
  }

  test('a zero-hop labelled edge tail on the two-label graph: a multi-label edge hop declines; answers equal generic', () => {
    for (const [eName, eHop] of edgeHops) {
      const fused = traversal(V(), hasLabel('Q'), eHop(), values('w'), sum());
      const generic = traversal(V(), hasLabel('Q'), identity(), eHop(), values('w'), sum());
      const multiLabel = eName === 'bothE()' || eName.includes('E,F');

      expect(`${eName} ${walkCountReduce(fused, multi) === undefined}`).toBe(
        `${eName} ${multiLabel}`,
      );
      expect(exact(toArray(fused, multi), toArray(generic, multi))).toBe(true);
    }
  });

  test('edge tail on the two-label graph: a multi-label edge hop declines; every answer equals generic', () => {
    for (const [eName, eHop] of edgeHops) {
      const fused = traversal(V(), out('E'), eHop(), values('w'), sum());
      const generic = traversal(V(), out('E'), identity(), eHop(), values('w'), sum());
      const multiLabel = eName === 'bothE()' || eName.includes('E,F');

      expect(`${eName} ${walkCountReduce(fused, multi) === undefined}`).toBe(
        `${eName} ${multiLabel}`,
      );
      expect(exact(toArray(fused, multi), toArray(generic, multi))).toBe(true);
    }
  });

  // Item 2957: a bare `dedup()` after the vertex hops — each reached vertex counts once.
  for (const [chainName, chain] of [
    ['out', () => [out('E')]],
    ['out x3', () => [out('E'), out('E'), out('E')]],
    ['both x2', () => [both('E'), both('E')]],
    ['out.in', () => [out('E'), inV('E')]],
    ['out(E,F) x2', () => [out('E', 'F'), out('E', 'F')]],
  ] as const) {
    for (const [reducerName, reducer] of reducers) {
      for (const label of [undefined, 'Q']) {
        test(`${label === undefined ? '' : `hasLabel(${label}) `}${chainName}.dedup().values(n).${reducerName}()`, () => {
          const head = label === undefined ? [V()] : [V(), hasLabel(label)];
          const fused = traversal(...head, ...chain(), dedupe(), values('n'), reducer());
          const generic = traversal(
            ...head,
            ...chain(),
            identity(),
            dedupe(),
            values('n'),
            reducer(),
          );
          const got = walkCountReduce(fused, g);
          const want = toArray(generic, g);

          expect(got).not.toBeUndefined();
          expect(exact(got, want)).toBe(true);
        });
      }
    }
  }

  test('dedup() is not vacuous: without it the sum differs (vertices are reached more than once)', () => {
    const [withDedup] = toArray(
      traversal(V(), out('E'), out('E'), dedupe(), values('n'), sum()),
      g,
    ) as number[];
    const [without] = toArray(
      traversal(V(), out('E'), out('E'), values('n'), sum()),
      g,
    ) as number[];

    expect(withDedup).not.toBe(without);
  });

  test('dedup() declines: a by, a label, no hops, a dedup before an edge hop', () => {
    for (const [i, plan] of [
      traversal(V(), out('E'), dedupe().by('n'), values('n'), sum()),
      traversal(V(), as_('a'), out('E'), dedupe('a'), values('n'), sum()),
      traversal(V(), dedupe(), values('n'), sum()),
      traversal(V(), out('E'), dedupe(), outE('E'), values('w'), sum()),
    ].entries()) {
      expect(`${i} ${walkCountReduce(plan, g) === undefined}`).toBe(`${i} true`);
    }
  });

  test("edge tail declines a bare UNLABELLED V().outE() (the one-hop edge walks' shape; item 3341 takes a labelled one)", () => {
    expect(walkCountReduce(traversal(V(), outE('E'), values('w'), sum()), g)).toBeUndefined();
  });

  test('not vacuous: the sum is non-zero, the mean is not an integer, and the self-loop is reached', () => {
    const [s] = toArray(traversal(V(), both('E'), both('E'), values('n'), sum()), g) as number[];
    const [m] = toArray(traversal(V(), both('E'), both('E'), values('n'), mean()), g) as number[];

    expect(s).not.toBe(0);
    expect(Number.isInteger(m)).toBe(false);
  });

  test('an edge carrying TWO labels: a multi-label hop declines (it would be walked twice); answers equal generic', () => {
    for (const [chainName, chain] of chains) {
      const [first, ...others] = chain();
      const fused = traversal(V(), first, ...others, values('n'), sum());
      const generic = traversal(V(), first, identity(), ...others, values('n'), sum());
      // The chains whose hops name other than ONE label: `(E,F)` and the unlabeled `both()`.
      const multiLabel = chainName.includes('E,F') || chainName.includes('unlabeled');

      expect(`${chainName} ${walkCountReduce(fused, multi) === undefined}`).toBe(
        `${chainName} ${multiLabel}`,
      );
      expect(exact(toArray(fused, multi), toArray(generic, multi))).toBe(true);
    }
  });

  test('declines: a filter between hops, V(id), local scope, two keys', () => {
    // (Plain two-hop chains such as `out('E').out('E')` were declined here until item 3030 admitted them: its exactness
    // gate makes the weighted fold equal to the fused walk wherever it answers. They are in the matrix above now.)
    // (A ONE-hop `both` is admitted since item 3069, and a one-hop `out` / `in` since item 3121.)
    for (const plan of [
      traversal(V(), both('E'), hasLabel('Q'), both('E'), values('n'), sum()),
      traversal(V('v1'), both('E'), both('E'), values('n'), sum()),
      traversal(V(), both('E'), both('E'), values('n'), sum(Scope.local)),
      traversal(V(), both('E'), both('E'), values('n', 'm'), sum()),
    ]) {
      expect(walkCountReduce(plan, g)).toBeUndefined();
    }
  });

  test('declines where the weighted fold is not bit-identical, or the generic one raises', () => {
    const tiny = (n: unknown, m: unknown = 1): Graph => {
      const t = new Graph();

      t.addVertex({ id: 'a', labels: ['P'], properties: { n } });
      t.addVertex({ id: 'b', labels: ['P'], properties: { n: m } });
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
      traversal(V(), both('E'), both('E'), values('n'), r());

    expect(walkCountReduce(plan(sum), tiny(0.5))).toBeUndefined();
    // `2^52 + 2^52 + 2` once weighted: past 2^53, so a partial sum could round.
    expect(walkCountReduce(plan(sum), tiny(2 ** 52, 2 ** 52 + 2))).toBeUndefined();
    // Within the bound it answers, exactly.
    expect(walkCountReduce(plan(sum), tiny(2 ** 52, 1))).toEqual([2 ** 52 + 1]);
    expect(walkCountReduce(plan(sum), tiny('x'))).toBeUndefined();
    expect(() => toArray(plan(sum), tiny('x'))).toThrow();
    expect(walkCountReduce(plan(min), tiny(-0, 0))).toBeUndefined();
    expect(walkCountReduce(plan(max), tiny([1], 2))).toBeUndefined();
    // Strings are primitives: min/max over them answers, as the total order does.
    expect(walkCountReduce(plan(min), tiny('b', 'a'))).toEqual(toArray(plan(min), tiny('b', 'a')));
    // Nothing numeric answers null.
    expect(walkCountReduce(plan(sum), tiny(null, null))).toEqual([null]);
    expect(
      toArray(
        traversal(V(), both('E'), identity(), both('E'), values('n'), sum()),
        tiny(null, null),
      ),
    ).toEqual([null]);
  });

  // Item 3031: item 3030 put PLAIN chains behind this gate, so the gate is exercised on them too — a two-cycle, so
  // `out().out()` has walks from both ends. For every value case: whatever route answers agrees with the generic route
  // BIT FOR BIT (or both raise), and the gate DECLINES exactly where a weighted fold could differ.
  describe('the exactness gate on plain chains (item 3031)', () => {
    const cycle = (n: unknown, m: unknown): Graph => {
      const t = new Graph();

      t.addVertex({ id: 'a', labels: ['P'], properties: { n } });
      t.addVertex({ id: 'b', labels: ['P'], properties: { n: m } });

      for (const [id, from, to] of [
        ['ab', 'a', 'b'],
        ['ba', 'b', 'a'],
        ['ab2', 'a', 'b'],
      ] as const) {
        t.addEdge({
          id,
          from: t.getVertexById(from)!,
          to: t.getVertexById(to)!,
          labels: ['E'],
          properties: {},
        });
      }

      return t;
    };
    const outcome = (run: () => unknown): unknown => {
      try {
        return run();
      } catch (error) {
        return `raised: ${String(error)}`;
      }
    };
    const cases: [string, unknown, unknown, Record<string, boolean | 'raises'>][] = [
      // [name, n(a), n(b), which reducers must DECLINE]
      ['small ints', 3, -4, { sum: false, mean: false, min: false, max: false }],
      ['fraction', 0.1, 0.2, { sum: true, mean: true, min: false, max: false }],
      [
        'past 2^53 once weighted',
        2 ** 52,
        2 ** 52 + 2,
        { sum: true, mean: true, min: false, max: false },
      ],
      // min/max over a number and a string RAISE (owner ruling 2026-12-13, Q2): the fusion does not decline them,
      // it raises — exactly as the generic route, which the outcome comparison below checks.
      ['string', 'x', 1, { sum: true, mean: true, min: 'raises', max: 'raises' }],
      ['-0 against 0', -0, 0, { sum: false, mean: false, min: true, max: true }],
      ['a list', [1], 2, { sum: true, mean: true, min: true, max: true }],
      ['nulls', null, null, { sum: false, mean: false, min: false, max: false }],
    ];
    const reducers = [
      ['sum', sum],
      ['mean', mean],
      ['min', min],
      ['max', max],
    ] as const;

    for (const [name, n, m, declines] of cases) {
      for (const [rn, reducer] of reducers) {
        test(`${name}: out().out().values(n).${rn}()`, () => {
          const t = cycle(n, m);
          const fast = traversal(V(), out('E'), out('E'), values('n'), reducer());
          const generic = traversal(V(), out('E'), identity(), out('E'), values('n'), reducer());

          if (declines[rn] === 'raises') {
            expect(() => walkCountReduce(fast, t)).toThrow(/cannot compare across types/);
          } else {
            expect(walkCountReduce(fast, t) === undefined).toBe(declines[rn]);
          }

          // `-0` TAGGED: `JSON.stringify` writes it as `0`, which would blind the comparison to the one value the
          // min / max gate exists for.
          const show = (x: unknown): string =>
            JSON.stringify(x, (_k, v: unknown) => (Object.is(v, -0) ? '-0' : v));

          expect(show(outcome(() => toArray(fast, t)))).toBe(
            show(outcome(() => toArray(generic, t))),
          );
        });
      }
    }
  });
});
