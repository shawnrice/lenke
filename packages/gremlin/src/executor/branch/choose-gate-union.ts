import { withSteps, type Plan, type Step } from '../../ast.js';
import { bare, vertexGateOf } from '../aggregate/walk-count-reduce.js';
import { armsSummable } from './choose-arm-sum.js';

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max', 'count']);

/**
 * Item 3371: `choose(<key gate>, A[, B])` before a global reducer is `union(<gate>.A, <complement>.B)`, and is
 * normalized to it. `hasLabel(Q).choose(has(k), out(E), in(E)).values(n).sum()` ran `chooseStep`'s per-traverser test
 * and arm sub-runs (210 ms at 200,000 vertices / fanout 8); the union spelling reads ~95-116, each branch a plain
 * filtered chain.
 *
 * WHY IT IS THE SAME MULTISET: `choose` sends a traverser to `A` exactly when its test sub-plan yields, and to `B` (or
 * through, with no `B`) otherwise. The test is ONE key gate (`has(k)` builds `hasKey`) whose exact complement is a
 * gate too (`hasKey(keys)` / `hasNot(keys)`): each yields the traverser or nothing and never raises, so `<test>.A` keeps
 * exactly the traversers `choose` sends to `A`, and `<complement>.B` exactly the rest. At least one arm must start with
 * a hop; constant / `values` arms stay with item 3225's `chooseArmSum`.
 *
 * ONLY BEFORE A GLOBAL REDUCER (`sum` / `mean` / `min` / `max` / `count`, with at most a `values(k)` between), so the
 * union's emission order cannot be observed, and only with no `as` step and no path reader in the plan.
 */
export const normalizeChooseGateAsUnion = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex((s) => s.kind === 'choose');
  const choose = steps[at];
  const complement = choose?.kind === 'choose' ? complementOf(choose.test.steps) : undefined;

  if (
    at < 1 ||
    choose?.kind !== 'choose' ||
    plan.readsPath ||
    steps.some((s) => s.kind === 'as') ||
    !bare(choose, ['test', 'thenPlan', 'elsePlan']) ||
    complement === undefined ||
    // A HOP in an arm: constant / `values` arms are item 3225's `chooseArmSum`, which this must not take (it is faster).
    ![choose.thenPlan, choose.elsePlan].some((p) => HOPS.has(p?.steps[0]?.kind ?? '')) ||
    starvesArmCount(choose, steps.slice(at + 1)) ||
    // Item 3498: and under a bare `sum()`, arms `chooseArmSum` reads (a constant, a `values(k)`, a one-hop
    // `<hop>.values(k)`): `out().choose(has(k), out().values(n), constant(1)).sum()` became a union whose branches ran
    // generically (~3 s at 200,000 vertices / fanout 8).
    (steps.length === at + 2 && steps[at + 1].kind === 'sum' && armsSummable(choose)) ||
    choose.thenPlan.readsPath ||
    choose.elsePlan?.readsPath === true ||
    !reducerTail(steps.slice(at + 1))
  ) {
    return plan;
  }

  const union: Step = {
    kind: 'union',
    plans: [
      withSteps(choose.thenPlan, [...choose.test.steps, ...choose.thenPlan.steps]),
      withSteps(choose.elsePlan ?? choose.thenPlan, [
        complement,
        ...(choose.elsePlan?.steps ?? []),
      ]),
    ],
  };

  return withSteps(plan, [...steps.slice(0, at), union, ...steps.slice(at + 1)]);
};

const HOPS: ReadonlySet<string> = new Set(['out', 'in', 'both']);

/**
 * The ONE gate that passes exactly the traversers a one-gate test rejects, else `undefined`: `hasKey(keys)` (has ANY of
 * them) and `hasNot(keys)` (has NONE of them) are each other's complement. Anything else would need `not(<test>)`, which
 * runs the test as a sub-plan per traverser and measured as slow as the `choose` itself (207 ms against 210), so it
 * declines.
 */
const complementOf = (test: readonly Step[]): Step | undefined => {
  const [gate] = test;

  if (test.length !== 1 || vertexGateOf(gate) === undefined) {
    return undefined;
  }

  if (gate.kind === 'hasKey' && bare(gate, ['keys'])) {
    return { kind: 'hasNot', keys: gate.keys };
  }

  if (gate.kind === 'hasNot' && bare(gate, ['keys'])) {
    return { kind: 'hasKey', keys: gate.keys };
  }

  return undefined;
};

/** A bare global reducer, optionally after one bare single-key `values(k)`. */
/**
 * Item 3495: under a BARE `count()`, a choose with an arm that is NOT a hop (a `constant(0)`) is item 3258's
 * `chooseArmCount` shape, and the union starved it: census U15 `out().choose(has(k), out(), constant(0)).count()` went
 * from 34 ms to 3.2 s, the union's `hasNot(k).constant(0)` branch running generically. An all-hop choose stays a union
 * (it measured ~32 ms either way), and no other reducer tail is affected.
 */
const starvesArmCount = (
  choose: Extract<Step, { kind: 'choose' }>,
  tail: readonly Step[],
): boolean =>
  tail.length === 1 &&
  tail[0].kind === 'count' &&
  [choose.thenPlan, choose.elsePlan].some(
    (p) => p !== undefined && !HOPS.has(p.steps[0]?.kind ?? ''),
  );

const reducerTail = (tail: readonly Step[]): boolean => {
  const last = tail.at(-1);
  const between = tail.slice(0, -1);

  return (
    last !== undefined &&
    REDUCERS.has(last.kind) &&
    bare(last) &&
    (between.length === 0 ||
      (between.length === 1 &&
        between[0].kind === 'values' &&
        between[0].keys.length === 1 &&
        bare(between[0], ['keys'])))
  );
};
