import { describe, expect, test } from 'bun:test';

/**
 * Item 3016: `<vertex hops>.where|filter(<hop>.count().is(pred)).count()` from walk weights and a degree test. ORACLE:
 * an `identity()` inside the sub-plan (`[hop, identity(), count(), is(pred)]`), which neither the degree read nor this
 * rung admits, so the generic per-traverser sub-pipeline answers — independent of both.
 */
import { Graph } from '@lenke/core';

import { degreeWhereCount } from '../../executor/branch/degree-where-count.js';
import {
  V,
  both,
  count,
  filter,
  gt,
  gte,
  effectivePlan,
  has,
  hasLabel,
  identity,
  in_,
  is,
  lt,
  max,
  mean,
  min,
  neq,
  optional,
  not,
  out,
  outE,
  sum,
  toArray,
  traversal,
  values,
  where,
  within,
} from '../../index.js';

const build = (twoType: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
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

  // Uneven in-degrees: (i * i + 5) piles several sources onto a few targets.
  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
    edge(i, (i * i + 1) % 13, ['E']);
  }

  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  if (twoType) {
    edge(10, 14, ['E', 'F']);
  }

  return g;
};

type Hop = ReturnType<typeof out>;

const chains: [string, () => Hop[]][] = [
  ['out(E)', () => [out('E')]],
  ['out(E)x2', () => [out('E'), out('E')]],
  ['in(E).out(E)', () => [in_('E'), out('E')]],
  ['both(E)', () => [both('E')]],
  // An untyped and a two-type hop: on the two-type fixture the flat tables would count the `E|F` edge twice, so the
  // dense path must decline to the order-preserving walk (its guard's mutant survived until these rows).
  ['out()', () => [out()]],
  ['out(E,F).out(E)', () => [out('E', 'F'), out('E')]],
];

const degrees: [string, () => Hop][] = [
  ['in(E)', () => in_('E')],
  ['out(E)', () => out('E')],
  ['both(E)', () => both('E')],
  ['out(E,F)', () => out('E', 'F')],
];

const preds: [string, () => ReturnType<typeof gt>][] = [
  ['gt(3)', () => gt(3)],
  ['lt(2)', () => lt(2)],
  ['neq(2)', () => neq(2)],
  ['within(0,4)', () => within(0, 4)],
  ['gte(5)', () => gte(5)],
];

describe('a hop chain count filtered by the reached vertex degree (item 3016)', () => {
  for (const twoType of [false, true]) {
    const g = build(twoType);

    // Item 3064: also with NO hop before the filter.
    for (const [cn, chain] of [['(no hop)', () => []] as [string, () => Hop[]], ...chains]) {
      for (const [dn, degree] of degrees) {
        for (const [pn, pred] of preds) {
          for (const [wn, wrap] of [
            ['where', where],
            ['filter', filter],
            ['not', not],
          ] as const) {
            test(`${twoType ? '[two-type] ' : ''}V().${cn}.${wn}(${dn}.count().is(${pn})).count()`, () => {
              const fast = traversal(
                V(),
                ...chain(),
                wrap(traversal(degree(), count(), is(pred()))),
                count(),
              );
              const slow = traversal(
                V(),
                ...chain(),
                wrap(traversal(degree(), identity(), count(), is(pred()))),
                count(),
              );

              expect(toArray(fast, g)).toEqual(toArray(slow, g));
            });
          }
        }
      }
    }
  }

  test('with a start label, and not vacuous (some pass, some do not)', () => {
    const g = build(false);
    const run = (p: ReturnType<typeof gt>) =>
      toArray(
        traversal(
          V(),
          hasLabel('Q'),
          out('E'),
          where(traversal(in_('E'), count(), is(p))),
          count(),
        ),
        g,
      )[0];
    const all = toArray(traversal(V(), hasLabel('Q'), out('E'), count()), g)[0] as number;

    expect(run(gt(3))).toEqual(
      toArray(
        traversal(
          V(),
          hasLabel('Q'),
          out('E'),
          where(traversal(in_('E'), identity(), count(), is(gt(3)))),
          count(),
        ),
        g,
      )[0],
    );
    expect(run(gt(3)) as number).toBeGreaterThan(0);
    expect(run(gt(3)) as number).toBeLessThan(all);
  });

  test('the gate: taken for the shape (and, since item 3064, with no hop); declined with another step and an unsound multi-type degree', () => {
    const g = build(false);
    const g2 = build(true);
    const shape = (...hops: Hop[]) =>
      traversal(V(), ...hops, where(traversal(in_('E', 'F'), count(), is(gt(1)))), count());

    expect(degreeWhereCount(shape(out('E')), g)).toBeDefined();
    // Item 3064 REVERSES this row: with no hop, each head vertex weighs 1 and the zero-hop branch answers.
    expect(degreeWhereCount(shape(), g)).toBeDefined();
    expect(degreeWhereCount(shape(out('E')), g2)).toBeUndefined();
    expect(
      degreeWhereCount(
        traversal(
          V(),
          out('E'),
          where(traversal(in_('E'), count(), is(gt(1)))),
          identity(),
          count(),
        ),
        g,
      ),
    ).toBeUndefined();
  });

  // Item 3028: the EXISTENCE sub-plans (items 1915 / 3010) weight the walk count too.
  const exists: [string, () => ReturnType<typeof out>[], () => ReturnType<typeof out>[]][] = [
    ['out(E)', () => [out('E')], () => [out('E'), identity()]],
    ['in(E)', () => [in_('E')], () => [in_('E'), identity()]],
    ['both(E)', () => [both('E')], () => [both('E'), identity()]],
    ['outE(E)', () => [outE('E')], () => [outE('E'), identity()]],
    [
      'out(E).has(n, gt(15))',
      () => [out('E'), has('n', gt(15))],
      () => [out('E'), identity(), has('n', gt(15))],
    ],
    [
      'in(E).has(n, lt(4))',
      () => [in_('E'), has('n', lt(4))],
      () => [in_('E'), identity(), has('n', lt(4))],
    ], // Item 3063 (the CSR pass-mask test): `both` must read BOTH directions (a vertex whose only passing neighbour is
    // INCOMING), and an untyped / two-type hop must find a multi-label edge's far end once or twice alike.
    [
      'both(E).has(n, lt(3))',
      () => [both('E'), has('n', lt(3))],
      () => [both('E'), identity(), has('n', lt(3))],
    ],
    [
      'out().has(n, gt(20))',
      () => [out(), has('n', gt(20))],
      () => [out(), identity(), has('n', gt(20))],
    ],
    [
      'out(E,F).has(n, within(14))',
      () => [out('E', 'F'), has('n', within(14))],
      () => [out('E', 'F'), identity(), has('n', within(14))],
    ],
  ];

  for (const twoType of [false, true]) {
    const g = build(twoType);

    // Item 3064: also with NO hop before the filter.
    for (const [cn, chain] of [['(no hop)', () => []] as [string, () => Hop[]], ...chains]) {
      for (const [xn, sub, subSlow] of exists) {
        for (const [wn, wrap] of [
          ['where', where],
          ['filter', filter],
          ['not', not],
        ] as const) {
          test(`${twoType ? '[two-type] ' : ''}V().${cn}.${wn}(${xn}).count()`, () => {
            const fast = traversal(V(), ...chain(), wrap(traversal(...sub())), count());
            const slow = traversal(V(), ...chain(), wrap(traversal(...subSlow())), count());

            // A `not` after a hop is not this rung's shape (only the zero-hop branch takes it); the answer must match.
            if (wn !== 'not' || cn === '(no hop)') {
              expect(degreeWhereCount(fast, g)).toBeDefined();
            }

            expect(toArray(fast, g)).toEqual(toArray(slow, g));
          });
        }
      }
    }
  }

  test('item 3064: a zero-hop filter count over a LABELLED head counts only that label', () => {
    const g = build(false);

    for (const wrap of [where, not]) {
      for (const [sub, subSlow] of [
        [() => [out('E'), has('n', gt(15))], () => [out('E'), identity(), has('n', gt(15))]],
        [() => [in_('E'), count(), is(gt(1))], () => [in_('E'), identity(), count(), is(gt(1))]],
      ] as const) {
        const fast = traversal(V(), hasLabel('Q'), wrap(traversal(...sub())), count());
        const slow = traversal(V(), hasLabel('Q'), wrap(traversal(...subSlow())), count());

        expect(degreeWhereCount(fast, g)).toBeDefined();
        expect(toArray(fast, g)).toEqual(toArray(slow, g));
      }
    }
  });

  // Item 3068: `optional(<hop>.has(…)).count()`, Σ max(1, passing neighbours) over the head.
  for (const twoType of [false, true]) {
    const g = build(twoType);

    for (const [hn, head] of [
      ['V()', () => [V()]],
      ['V().hasLabel(Q)', () => [V(), hasLabel('Q')]],
    ] as const) {
      for (const [on, hop] of [
        ['out(E)', () => out('E')],
        ['in(E)', () => in_('E')],
        ['both(E)', () => both('E')],
        ['out()', () => out()],
        ['out(E,F)', () => out('E', 'F')],
      ] as const) {
        for (const [fn, filters] of [
          ['has(n,gt(15))', () => [has('n', gt(15))]],
          ['has(n,lt(4)).has(n,neq(2))', () => [has('n', lt(4)), has('n', neq(2))]],
          // v14 is the far end of the TWO-LABEL edge 10 -> 14: a doubled edge would count 2 there, not 1.
          ['has(n,within(14))', () => [has('n', within(14))]],
        ] as const) {
          test(`${twoType ? '[two-type] ' : ''}${hn}.optional(${on}.${fn}).count()`, () => {
            const fast = traversal(...head(), optional(traversal(hop(), ...filters())), count());
            const slow = traversal(
              ...head(),
              optional(traversal(hop(), identity(), ...filters())),
              count(),
            );

            expect(degreeWhereCount(fast, g)).toBeDefined();
            expect(toArray(fast, g)).toEqual(toArray(slow, g));
          });
        }
      }
    }
  }
});

describe('item 3084: <hops>.where(<per-vertex test>).values(k).<reducer>() from walk weights', () => {
  const graphOf = (mode: 'int' | 'float' | 'string' | 'zero'): Graph => {
    const g = new Graph();

    for (let i = 0; i < 30; i += 1) {
      const props: Record<string, unknown> = { k: i % 3 };

      if (i % 7 !== 3) {
        if (mode === 'int') {
          props.n = i * 5 - 40;
        } else if (mode === 'float') {
          props.n = 0.1 * i + 1e15 * ((i % 3) - 1);
        } else if (mode === 'string') {
          props.n = i % 4 === 0 ? `s${i}` : i;
        } else {
          props.n = i % 2 === 0 ? 0 : -0;
        }
      }

      if (i % 11 === 5) {
        props.n = null;
      }

      g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
    }

    let e = 0;
    const edge = (from: number, to: number): void => {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${from}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: {},
      });
    };

    for (let i = 0; i < 26; i += 1) {
      edge(i, (i * 7 + 3) % 26);

      if (i % 3 !== 0) {
        edge(i, (i * i + 5) % 26);
      }
    }

    edge(4, 4);
    edge(6, 9);
    edge(6, 9);

    return g;
  };

  const filters: [string, () => ReturnType<typeof out>][] = [
    ['where(out(E).count().is(gt(1)))', () => where(traversal(out('E'), count(), is(gt(1))))],
    ['where(out(E))', () => where(traversal(out('E')))],
    ['filter(in(E).has(k,1))', () => filter(traversal(in_('E'), has('k', 1)))],
  ];
  const reducers = [
    ['sum', sum],
    ['mean', mean],
    ['min', min],
    ['max', max],
  ] as const;
  const outcome = (g: Graph, t: ReturnType<typeof traversal>): unknown => {
    try {
      return toArray(t, g).map((x) => (Object.is(x, -0) ? '-0' : x));
    } catch (error) {
      return `raised: ${String(error)}`;
    }
  };

  for (const mode of ['int', 'float', 'string', 'zero'] as const) {
    const g = graphOf(mode);

    for (const [pn, prefix] of [
      ['out(E)', () => [out('E')]],
      ['both(E).out(E)', () => [both('E'), out('E')]],
    ] as const) {
      for (const [fn, f] of filters) {
        for (const [rn, reducer] of reducers) {
          test(`[${mode}] V().${pn}.${fn}.values(n).${rn}()`, () => {
            const fast = traversal(V(), ...prefix(), f(), values('n'), reducer());
            const slow = traversal(V(), ...prefix(), f(), identity(), values('n'), reducer());

            expect(outcome(g, fast)).toStrictEqual(outcome(g, slow));

            if (mode === 'int') {
              expect(degreeWhereCount(effectivePlan(fast, g, false), g)).toBeDefined();
            }
          });
        }
      }
    }
  }
});
