/**
 * Item 3154: a key-ABSENCE filter after a pure prefix, as a COMPLEMENT of rungs that already exist.
 *
 *     X.hasNot(k).count()  =  X.count() - X.hasKey(k).count()
 *
 * `not(has(k))` (the builder makes `not([hasKey(k)])`) is the same filter and is admitted as the same shape. Every
 * element either has `k` or lacks it, so the two subsets partition `X`. `out().hasNot(k).count()` read 474 ms at
 * 200,000 vertices / fanout 8, while both complements are fast count rungs.
 *
 * COUNT ONLY, MEASURED. The `values(n).sum()` / `.mean()` complements were built and REMOVED: their presence half,
 * `out().hasKey(k).values(n).sum()`, is itself generic (500 ms), so the split made those forms SLOWER (cold 483 ->
 * 918). They return once a key-presence filter reaches the fused values walk.
 *
 * SOUND ONLY FOR A PURE PREFIX (`union-count-split.ts`'s whitelist): it runs twice or four times here. A part that
 * raises declines, and the general path raises its own error.
 */
import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { planOf, pure } from '../branch/union-count-split.js';

/** The key an absence filter tests: `hasNot(k)` with one key, or `not(hasKey(k))` / `not(has(k))`. */
const absentKey = (step: Step | undefined): string | undefined => {
  if (step?.kind === 'hasNot' && bare(step, ['keys']) && step.keys.length === 1) {
    return step.keys[0];
  }

  if (step?.kind === 'not' && bare(step, ['plan']) && step.plan.steps.length === 1) {
    const [inner] = step.plan.steps;

    return inner.kind === 'hasKey' && bare(inner, ['keys']) && inner.keys.length === 1
      ? inner.keys[0]
      : undefined;
  }

  return undefined;
};

const COUNT: Step = { kind: 'count' };

/** One number from a sub-plan, or `undefined` (raised, not one value, or not a safe integer / null where allowed). */
const scalar = (
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  steps: readonly Step[],
  graph: Graph,
): number | null | undefined => {
  let out: unknown[];

  try {
    out = [...run(planOf(steps), graph)];
  } catch {
    return undefined;
  }

  const [x] = out;

  if (out.length !== 1) {
    return undefined;
  }

  if (x === null) {
    return null;
  }

  return typeof x === 'number' && Number.isSafeInteger(x) ? x : undefined;
};

export const absenceSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const at = steps.findIndex((s) => absentKey(s) !== undefined);
  const key = at < 1 ? undefined : absentKey(steps[at]);

  if (key === undefined || !pure(steps.slice(0, at))) {
    return undefined;
  }

  const prefix = steps.slice(0, at);
  const tail = steps.slice(at + 1);
  const present: Step = { kind: 'hasKey', keys: [key] };
  const [first] = tail;

  if (tail.length !== 1 || first.kind !== 'count' || !bare(first)) {
    return undefined;
  }

  const all = scalar(run, [...prefix, COUNT], graph);
  const has = scalar(run, [...prefix, present, COUNT], graph);

  return typeof all === 'number' && typeof has === 'number' ? [all - has] : undefined;
};
