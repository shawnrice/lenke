/**
 * Item 3133: `V()[.hasLabel(L)].<hops with an optional(<hop>)>.values(k).<sum|mean|min|max>()` from item 2969's
 * forward walk counts. ORACLE: the same traversal with an `identity()` INSIDE the `optional` (a two-step body, which
 * the segment gate refuses), so the generic pipeline answers. The fixture has DEAD ENDS (vertices with no out-edge,
 * which `optional` passes through as themselves), self-loops, a second vertex label, and null / absent / negative
 * values. Each admitted shape asserts the rung ANSWERS; a float `sum` / `mean` and a string must decline (the generic
 * answer, or its error, stands); a graph with a two-type edge must decline an unlabelled hop (item 2951's guard).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { optionalChainReduce } from '../../executor/traverse/edge-filtered-chain-count.js';
import {
  V,
  both,
  count,
  effectivePlan,
  gt,
  has,
  hasLabel,
  hasNot,
  identity,
  in_,
  inV,
  max,
  mean,
  min,
  optional,
  out,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N = 26;

const build = (opts: { extra?: unknown; twoType?: boolean } = {}): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 8 === 5) {
      properties.n = null;
    } else if (i % 6 !== 4) {
      properties.n = i * 7 - 60;
    }

    if (opts.extra !== undefined && i === 9) {
      properties.n = opts.extra;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
    e += 1;
  };

  // Every fourth vertex is a dead end (no out-edge); the rest have one to three, some self-loops.
  for (let i = 0; i < N; i += 1) {
    if (i % 4 !== 1) {
      for (let j = 0; j <= i % 3; j += 1) {
        edge(i, j === 2 && i % 5 === 0 ? i : (i * 5 + j * 3 + 2) % N, ['E']);
      }
    }
  }

  if (opts.twoType === true) {
    edge(2, 3, ['E', 'F']);
  }

  return g;
};

type Mk = (oracle: boolean) => ReturnType<typeof traversal>;

const opt = (hop: typeof out, oracle: boolean): ReturnType<typeof optional> =>
  optional(oracle ? traversal(hop('E'), identity()) : traversal(hop('E')));

/** Item 3344: `optional(<hop>.<vertex gates>)`; the oracle's `identity()` after the hop refuses the body. */
const gated = (
  hop: typeof out,
  gates: () => ReturnType<typeof hasLabel>[],
  oracle: boolean,
): ReturnType<typeof optional> =>
  optional(oracle ? traversal(hop('E'), identity(), ...gates()) : traversal(hop('E'), ...gates()));

const GATES: [string, typeof out, () => ReturnType<typeof hasLabel>[]][] = [
  ['out().hasLabel(Q)', out, () => [hasLabel('Q')]],
  ['in().has(n, gt(0))', in_, () => [has('n', gt(0))]],
  ['both().hasLabel(Q).has(n)', both, () => [hasLabel('Q'), has('n')]],
  ['out().hasNot(n)', out, () => [hasNot('n')]],
];

const shapes = (): [string, Mk][] => {
  const out_: [string, Mk][] = [];
  const reducers = { sum, mean, min, max };

  for (const [rn, red] of Object.entries(reducers)) {
    out_.push(
      [`optional(out()).values(n).${rn}()`, (o) => traversal(V(), opt(out, o), values('n'), red())],
      [`optional(in()).values(n).${rn}()`, (o) => traversal(V(), opt(in_, o), values('n'), red())],
      [
        `optional(both()).values(n).${rn}()`,
        (o) => traversal(V(), opt(both, o), values('n'), red()),
      ],
      [
        `hasLabel(Q).optional(out()).values(n).${rn}()`,
        (o) => traversal(V(), hasLabel('Q'), opt(out, o), values('n'), red()),
      ],
      [
        `out().optional(out()).values(n).${rn}()`,
        (o) => traversal(V(), out('E'), opt(out, o), values('n'), red()),
      ],
      [
        `optional(out()).out().values(n).${rn}()`,
        (o) => traversal(V(), opt(out, o), out('E'), values('n'), red()),
      ],
      [
        `optional(out()).optional(out()).values(n).${rn}()`,
        (o) => traversal(V(), opt(out, o), opt(out, o), values('n'), red()),
      ],
    );

    for (const [gn, hop, gates] of GATES) {
      out_.push(
        [
          `optional(${gn}).values(n).${rn}()`,
          (o) => traversal(V(), gated(hop, gates, o), values('n'), red()),
        ],
        [
          `hasLabel(Q).out().optional(${gn}).values(n).${rn}()`,
          (o) => traversal(V(), hasLabel('Q'), out('E'), gated(hop, gates, o), values('n'), red()),
        ],
      );
    }
  }

  return out_;
};

const settle = (mk: Mk, oracle: boolean, g: Graph): unknown => {
  try {
    return toArray(mk(oracle), g);
  } catch (error) {
    return String(error);
  }
};

describe('optional-chain reducer (item 3133)', () => {
  const g = build();

  for (const [name, mk] of shapes()) {
    test(name, () => {
      expect(optionalChainReduce(effectivePlan(mk(false), g, false), g)).toBeDefined();
      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('a float or a string declines for sum / mean, and both routes agree (errors included)', () => {
    for (const extra of [0.5, 'x']) {
      const h = build({ extra });

      for (const [name, mk] of shapes()) {
        // v9 carries the bad value and is a DEAD END, so `optional(out())` passes it through as itself: certainly
        // reached. Other shapes may never reach it, and then the rung rightly answers.
        if (
          name === 'optional(out()).values(n).sum()' ||
          name === 'optional(out()).values(n).mean()'
        ) {
          expect(optionalChainReduce(effectivePlan(mk(false), h, false), h), name).toBeUndefined();
        }

        expect(settle(mk, false, h), name).toEqual(settle(mk, true, h));
      }
    }
  });

  test('a two-type edge in the graph declines an unlabelled hop; answers still agree', () => {
    const h = build({ twoType: true });
    const mk: Mk = (o) =>
      traversal(
        V(),
        optional(o ? traversal(out(), identity()) : traversal(out())),
        values('n'),
        sum(),
      );

    expect(optionalChainReduce(effectivePlan(mk(false), h, false), h)).toBeUndefined();
    expect(toArray(mk(false), h)).toEqual(toArray(mk(true), h));
  });

  test('item 3344: a gated optional under count() agrees with the oracle', () => {
    for (const [gn, hop, gates] of GATES) {
      const mk: Mk = (o) => traversal(V(), out('E'), gated(hop, gates, o), count());

      expect(`${gn} ${JSON.stringify(toArray(mk(false), g))}`).toBe(
        `${gn} ${JSON.stringify(toArray(mk(true), g))}`,
      );
    }
  });

  test('item 3344: the gates are not vacuous: each gated sum differs from its ungated twin', () => {
    for (const [gn, hop, gates] of GATES) {
      const a = toArray(traversal(V(), gated(hop, gates, false), values('n'), sum()), g);
      const b = toArray(traversal(V(), opt(hop, false), values('n'), sum()), g);

      expect(`${gn} ${a[0] === b[0]}`).toBe(`${gn} false`);
    }
  });

  test('item 3344 declined: a non-gate step inside the optional, a gate before the hop', () => {
    for (const t of [
      traversal(V(), optional(traversal(out('E'), values('n'))), values('n'), sum()),
      traversal(V(), optional(traversal(hasLabel('Q'), out('E'))), values('n'), sum()),
    ]) {
      expect(optionalChainReduce(effectivePlan(t, g, false), g)).toBeUndefined();
    }
  });

  test('declined: no optional segment, two keys, a count tail', () => {
    for (const t of [
      traversal(V(), out('E'), values('n'), sum()),
      // A FILTERED two-segment chain with no `optional`: item 2963's segment shape, left to the rungs that own it.
      traversal(
        V(),
        outE('E'),
        has('w', 1),
        inV(),
        outE('E'),
        has('w', 1),
        inV(),
        values('n'),
        sum(),
      ),
      traversal(V(), optional(traversal(out('E'))), values('n', 'm'), sum()),
    ]) {
      expect(optionalChainReduce(effectivePlan(t, g, false), g)).toBeUndefined();
    }
  });
});
