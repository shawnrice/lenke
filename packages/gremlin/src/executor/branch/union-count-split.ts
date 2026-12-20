/**
 * Item 3067: `<prefix>.union(<branch>, …).count()` is the SUM of `<prefix>.<branch>.count()` over the branches. `union`
 * feeds every traverser of the prefix through each branch and merges the outputs; a `count` reads only how many
 * arrive, never their order or interleaving, so each branch can be counted as its own plan, where the count rungs
 * answer it. `union(out().out(), in()).count()` read 3603 ms at 200,000 vertices / fanout 8 (single-hop unions
 * already fuse, item 1311; a multi-step branch did not).
 *
 * SOUND ONLY FOR PURE STEPS: the prefix runs once per branch here, so a side effect, a path read, a sack, a mutation
 * or an aggregate inside a branch would observe the split. The prefix and every branch must be made of the
 * whitelisted kinds below — sources, hops, edge-vertex moves, element filters and `values` / `is` — and the plan must
 * end `union, count` with a bare count. A branch whose count is not a finite integer, or a total past 2^53, declines.
 */
import type { Graph } from '@lenke/core';

import {
  anyMayFault,
  EFF_CHECKED,
  EFF_PREFIX,
  maskOfSteps,
  type Plan,
  type Step,
} from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';

const PURE = new Set([
  'V',
  'E',
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'outV',
  'inV',
  'otherV',
  'hasLabel',
  'has',
  'hasKey',
  'hasNot',
  'hasId',
  'values',
  'is',
]);

export const pure = (steps: readonly Step[]): boolean => steps.every((s) => PURE.has(s.kind));

const COUNT: Step = { kind: 'count' };

/** Item 3151: a union branch of pure steps ending in a bare global `count()`, as those pure steps, else `undefined`. */
const countBranch = (steps: readonly Step[]): readonly Step[] | undefined => {
  const end = steps.at(-1);
  const body = steps.slice(0, -1);

  return end?.kind === 'count' && bare(end) && body.length > 0 && pure(body) ? body : undefined;
};

/** A fresh plan over `steps`, built as the executor's `rewritten` builds one; pure steps neither read a path nor mutate. */
/** A plan built as the executor's `rewritten` builds one (item 3073 runs a plan PREFIX through it too). */
export const planOf = (steps: readonly Step[]): Plan => ({
  steps,
  readsPath: false,
  kinds: maskOfSteps(steps),
  mayFault: anyMayFault(steps),
  mutates: false,
  [EFF_PREFIX]: undefined,
  [EFF_CHECKED]: undefined,
});

export const unionCountSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const n = steps.length;
  const union = steps[n - 2];
  const last = steps[n - 1];

  if (
    n < 3 ||
    union?.kind !== 'union' ||
    last?.kind !== 'count' ||
    !bare(last) ||
    !pure(steps.slice(0, n - 2)) ||
    !union.plans.every((b) => pure(b.steps))
  ) {
    return undefined;
  }

  const prefix = steps.slice(0, n - 2);
  let total = 0;

  for (const branch of union.plans) {
    const [c] = [...run(planOf([...prefix, ...branch.steps, last]), graph)];

    if (typeof c !== 'number' || !Number.isSafeInteger(c)) {
      return undefined;
    }

    total += c;
  }

  return Number.isSafeInteger(total) ? [total] : undefined;
};

/**
 * Item 3120: `<pure prefix>.union(<pure branches>).sum()` as the sum of each branch's `<prefix>.<branch>.sum()`, the
 * count split's twin. `out().union(values(n), values(k)).sum()` read 634 ms at 200,000 vertices / fanout 8: the union
 * interleaves its branches per traverser, while each split branch is a shape the weighted rungs answer.
 *
 * EMPTY (owner ruling Q1, item 3727). A branch over nothing emits no row and contributes nothing; a branch over only
 * nulls answers `null`, which adds nothing but makes an otherwise number-free union `[null]`; a union with neither is no
 * row, as the unsplit sum gives. EXACT ONLY: every branch sum must be a safe integer, and so
 * must the total; a float sum declines, so its summation order stays the general path's. A branch that RAISES declines
 * too, leaving the general path to raise its own error.
 */
export const unionSumSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const n = steps.length;
  /*
   * Item 3174: the union need not sit right before the `sum`. Every `PURE` step is PER-TRAVERSER (a map or a filter
   * with no state across traversers), so a pure TAIL between the union and the `sum` distributes over the branches:
   * `union(b1, b2).<tail>.sum()` sums the same multiset as `Σ <b_i>.<tail>.sum()`, and the safe-integer gate below makes
   * the sum order-free. `union(out(), in()).values(n).sum()` read 829 ms at 200,000 vertices / fanout 8.
   */
  const at = steps.findLastIndex((s) => s.kind === 'union');
  const union = steps[at];
  const tail = steps.slice(at + 1, n - 1);
  const last = steps[n - 1];

  if (
    at < 1 ||
    union?.kind !== 'union' ||
    last?.kind !== 'sum' ||
    !bare(last) ||
    !pure(steps.slice(0, at)) ||
    !pure(tail) ||
    // A count branch sums its GLOBAL count, which is only the branch's contribution when nothing follows the union.
    !union.plans.every(
      (b) => pure(b.steps) || (tail.length === 0 && countBranch(b.steps) !== undefined),
    )
  ) {
    return undefined;
  }

  const prefix = steps.slice(0, at);
  let total = 0;
  let any = false;
  let sawNull = false;

  for (const branch of union.plans) {
    let out: unknown[];
    const counted = countBranch(branch.steps);

    try {
      if (counted === undefined) {
        out = [...run(planOf([...prefix, ...branch.steps, ...tail, last]), graph)];
      } else {
        // Item 3151: a branch ending in a bare `count()` counts the WHOLE stream the union feeds it (measured: an empty
        // prefix gives `[0]`, not `[null]`), so its summed value is the global count of `<prefix>.<branch hops>`, and
        // it always makes the sum numeric.
        out = [...run(planOf([...prefix, ...counted, COUNT]), graph)];
      }
    } catch {
      return undefined;
    }

    // A branch whose sum emits NO ROW saw nothing at all (owner ruling Q1, item 3727): it contributes nothing.
    if (out.length === 0) {
      continue;
    }

    const [x] = out;

    if (out.length !== 1) {
      return undefined;
    }

    // A `null` branch saw only nulls: the union's stream holds them too.
    if (x === null) {
      sawNull = true;
      continue;
    }

    if (typeof x !== 'number' || !Number.isSafeInteger(x)) {
      return undefined;
    }

    total += x;
    any = true;
  }

  // No number anywhere: only nulls is `null`, nothing at all is no row.
  if (!any) {
    return sawNull ? [null] : [];
  }

  return Number.isSafeInteger(total) ? [total] : undefined;
};
