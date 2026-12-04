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

import { anyMayFault, EFF_CHECKED, EFF_PREFIX, maskOfSteps, type Plan, type Step } from '../ast.js';
import { bare } from './walk-count-reduce.js';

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

const pure = (steps: readonly Step[]): boolean => steps.every((s) => PURE.has(s.kind));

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
