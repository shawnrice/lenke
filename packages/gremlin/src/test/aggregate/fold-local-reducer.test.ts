/**
 * Item 3232: `fold().<sum|min|max|mean>(local)` is the global reducer (`normalizeFoldLocalReducer`). ORACLE: an
 * `identity()` between `fold()` and the local reducer, which keeps the fold. Values: nulls, floats, strings, an empty
 * stream (`null`), and a string inside a sum, which must raise on both spellings.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeFoldLocalReducer } from '../../executor/index.js';
import {
  Scope,
  V,
  fold,
  hasLabel,
  identity,
  max,
  mean,
  min,
  normalizePlanForRun,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const props: Record<string, unknown> = { s: `s${(i * 7) % 11}` };

    if (i % 6 === 1) {
      props.n = null;
    } else if (i % 6 !== 0) {
      props.n = i % 4 === 0 ? i / 8 : i * 3 - 40;
    }

    props.bad = i === 9 ? 'x' : i;
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < i % 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 11 + j + 3) % 30}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'out().values(n).fold().sum(local)',
    (o) => traversal(V(), out('E'), values('n'), fold(), ...id(o), sum(Scope.local)),
  ],
  [
    'values(n).fold().mean(local)',
    (o) => traversal(V(), values('n'), fold(), ...id(o), mean(Scope.local)),
  ],
  [
    'values(s).fold().min(local)',
    (o) => traversal(V(), values('s'), fold(), ...id(o), min(Scope.local)),
  ],
  [
    'out().values(s).fold().max(local)',
    (o) => traversal(V(), out('E'), values('s'), fold(), ...id(o), max(Scope.local)),
  ],
  [
    'hasLabel(Z).values(n).fold().sum(local) (empty: null)',
    (o) => traversal(V(), hasLabel('Z'), values('n'), fold(), ...id(o), sum(Scope.local)),
  ],
];

const outcome = (plan: ReturnType<typeof traversal>, g: Graph): unknown => {
  try {
    return { rows: toArray(plan, g) };
  } catch (error) {
    return { error: String(error) };
  }
};

describe('fold().<reducer>(local) is the global reducer (item 3232)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(normalizePlanForRun(plan).steps.some((s) => s.kind === 'fold')).toBe(false);
      expect(normalizeFoldLocalReducer(oracle)).toBe(oracle);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('a non-number inside a sum raises on both spellings', () => {
    const plan = traversal(V(), values('bad'), fold(), sum(Scope.local));
    const oracle = traversal(V(), values('bad'), fold(), identity(), sum(Scope.local));
    const got = outcome(plan, g) as { error?: string };

    expect(got.error).toBeDefined();
    expect(got).toEqual(outcome(oracle, g) as { error?: string });
  });

  test('NOT folded: a GLOBAL reducer after fold (it sums the one list)', () => {
    const plan = traversal(V(), values('n'), fold(), sum());

    expect(normalizeFoldLocalReducer(plan)).toBe(plan);
  });
});
