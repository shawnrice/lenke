/**
 * Item 2868: `traversal(...)` builds its plan in ONE pass (`buildPlan`) over runs of `appendStep` functions, instead of
 * `reduce`-ing through an intermediate plan per step. The contract is EXACT equality with the `reduce` it replaced —
 * the same step objects in the same order and the same four flags — including when an untagged combinator (one that
 * wraps or replaces the plan) sits between tagged runs, and when a tag has been COPIED onto a foreign function (the
 * `STEP_SELF` guard must ignore it).
 */
import { describe, expect, test } from 'bun:test';

import { STEP_FN, buildPlan, emptyPlan, type Plan } from '../../ast.js';
import {
  V,
  addV,
  choose,
  count,
  drop,
  has,
  identity,
  out,
  path,
  property,
  repeat,
  sideEffect,
  union,
  values,
} from '../../index.js';

type Fn = (plan: Plan) => Plan;

const viaReduce = (fns: readonly Fn[]): Plan => fns.reduce<Plan>((p, f) => f(p), emptyPlan);

const same = (a: Plan, b: Plan): void => {
  // By structure, not identity: an UNTAGGED function builds a fresh step object on every call, and each side calls it.
  expect(JSON.stringify(a.steps)).toBe(JSON.stringify(b.steps));
  expect([a.readsPath, a.kinds, a.mayFault, a.mutates]).toStrictEqual([
    b.readsPath,
    b.kinds,
    b.mayFault,
    b.mutates,
  ]);
};

describe('buildPlan equals the reduce it replaced (item 2868)', () => {
  test('tagged runs, untagged combinators between them, nested sub-plans', () => {
    // An untagged step function: wraps the plan the way a combinator might, adding a step of its own.
    const untagged: Fn = (p) => ({ ...p, steps: [...p.steps, { kind: 'identity' }] });
    const corpus: Fn[][] = [
      [],
      [V()],
      [V(), out(), count()],
      [V(), has('k', { op: 'eq', value: 1 } as never), out('T'), values('k')],
      [V(), union(buildPlan([out()]), buildPlan([identity()])), count()],
      [V(), untagged, out(), count()],
      [untagged, V(), untagged, out(), untagged],
      [V(), repeat(buildPlan([out()])).times(2), count()],
      [V(), out(), path().by(buildPlan([values('k')]))],
      [V(), sideEffect(buildPlan([property('z', 1)])), drop()],
      [addV('X'), choose(buildPlan([out()]), buildPlan([identity()]), buildPlan([drop()]))],
    ];

    for (const fns of corpus) {
      same(buildPlan(fns), viaReduce(fns));
    }
  });

  test('a tag copied onto a different function is ignored', () => {
    const real: Fn = out('T');
    const impostor: Fn = (p) => ({ ...p, steps: [...p.steps, { kind: 'count' }] });

    Object.assign(impostor, real); // copies enumerable symbol tags — but STEP_SELF still points at `real`
    expect((impostor as unknown as Record<symbol, unknown>)[STEP_FN]).toBe(true);

    const fns: Fn[] = [V(), impostor];

    same(buildPlan(fns), viaReduce(fns));
    expect(buildPlan(fns).steps.map((s) => s.kind)).toStrictEqual(['V', 'count']);
  });
});
