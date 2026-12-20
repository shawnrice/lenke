/**
 * Item 3130: `V()[.hasLabel(L)].<outE|inE|bothE>(T).values(k).<sum|mean|min|max>()` from one pass over the edge
 * bucket. ORACLE: the same traversal with an `identity()` after the edge step, which the shape refuses, so the generic
 * pipeline answers. The fixture holds SELF-LOOPS (which `bothE` emits twice), two edge types, a second vertex label,
 * an edge with two labels, and null / absent / negative values. Each admitted case also asserts the rung ANSWERS (a
 * test that only compares answers passes with the rung switched off). A float or string value must make it decline.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { edgeStepReduce } from '../../executor/aggregate/edge-step-reduce.js';
import {
  V,
  bothE,
  effectivePlan,
  hasLabel,
  identity,
  inE,
  max,
  mean,
  min,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N = 23;

const build = (extra?: unknown): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: {} });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    const properties: Record<string, unknown> = {};

    if (e % 7 === 3) {
      properties.w = null;
    } else if (e % 5 !== 2) {
      properties.w = e * 3 - 50;
    }

    if (extra !== undefined && e === 11) {
      properties.w = extra;
    }

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties,
    });
    e += 1;
  };

  for (let i = 0; i < N; i += 1) {
    edge(i, (i * 5 + 2) % N, ['E']);
    edge(i, (i * 3 + 7) % N, [i % 4 === 0 ? 'F' : 'E']);

    if (i % 6 === 0) {
      edge(i, i, ['E']);
    }
  }

  edge(1, 2, ['E', 'F']);

  return g;
};

const STEPS = { outE, inE, bothE } as const;
const REDUCERS = { sum, mean, min, max } as const;

const shapes = (): [string, (oracle: boolean) => ReturnType<typeof traversal>][] => {
  const out: [string, (oracle: boolean) => ReturnType<typeof traversal>][] = [];

  for (const [sn, step] of Object.entries(STEPS)) {
    for (const [rn, red] of Object.entries(REDUCERS)) {
      for (const label of [undefined, 'Q']) {
        out.push([
          `V()${label ? '.hasLabel(Q)' : ''}.${sn}(E).values(w).${rn}()`,
          (oracle) =>
            traversal(
              V(),
              ...(label ? [hasLabel(label)] : []),
              step('E'),
              ...(oracle ? [identity()] : []),
              values('w'),
              red(),
            ),
        ]);
      }
    }
  }

  return out;
};

describe('edge-step reduction (item 3130)', () => {
  const g = build();

  for (const [name, mk] of shapes()) {
    test(name, () => {
      const plan = effectivePlan(mk(false), g, false);

      // An unlabelled `outE` / `inE` is rewritten to `E().hasLabel(T)` before the rung runs (an earlier, already fast
      // route), so the rung must answer every OTHER admitted shape.
      if (plan.steps[0].kind !== 'E') {
        expect(edgeStepReduce(plan, g)).toBeDefined();
      }

      expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
    });
  }

  test('a TWO-type edge step declines (one bucket would drop the other type), and the answers agree', () => {
    for (const [sn, step] of Object.entries(STEPS)) {
      const mk = (oracle: boolean): ReturnType<typeof traversal> =>
        traversal(
          V(),
          hasLabel('Q'),
          step('E', 'F'),
          ...(oracle ? [identity()] : []),
          values('w'),
          sum(),
        );

      expect(edgeStepReduce(effectivePlan(mk(false), g, false), g), sn).toBeUndefined();
      expect(toArray(mk(false), g), sn).toEqual(toArray(mk(true), g));
    }
  });

  test('a float or a string value declines, and the generic path answers alike', () => {
    for (const extra of [0.5, 'x']) {
      const h = build(extra);

      for (const [, mk] of shapes()) {
        const plan = effectivePlan(mk(false), h, false);
        const last = plan.steps.at(-1)!.kind;

        // The bad value sits on an edge from v5 to v22, neither of them `Q`, so only the unlabelled shapes reach it,
        // and only `sum` / `mean` refuse it (min / max order floats and strings exactly).
        if (
          plan.steps[0].kind === 'V' &&
          plan.steps[1].kind !== 'hasLabel' &&
          (last === 'sum' || last === 'mean')
        ) {
          expect(edgeStepReduce(plan, h)).toBeUndefined();
        }

        let got: unknown;
        let want: unknown;

        try {
          got = toArray(mk(false), h);
        } catch (error) {
          got = String(error);
        }

        try {
          want = toArray(mk(true), h);
        } catch (error) {
          want = String(error);
        }

        expect(got).toEqual(want);
      }
    }
  });
});
