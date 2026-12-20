/**
 * Item 3279: `<pure prefix>.local(<pure body>.sum()).sum()` is normalized to `<prefix>.<body>.sum()`.
 *
 * WHY IT IS THE SAME SUM (probed): `local(X.sum())` emits ONE value per traverser, X's sum from it, or `null` when X
 * yields nothing; the outer `sum()` skips nulls and adds the rest. So the total is the sum of every X value over the
 * whole prefix, which is the flat `<prefix>.X.sum()`: an all-empty X answers `[null]` both ways, and so does an empty
 * prefix. The only difference is float ASSOCIATION (per-traverser partial sums, then their sum, against one left fold),
 * which item 2401's precision contract makes the contract rather than a different answer (item 2408's fused sums rely
 * on the same). A non-number raises in both spellings.
 *
 * The prefix and the body must be item 3151's `pure` steps, the plan must not read the path, and every step is bare.
 * `out().local(out().values(n).sum()).sum()` read 549 ms against the flat sum's ~7 (200,000 vertices / fanout 8).
 */
import { withSteps, type Plan } from '../../ast.js';
import { pure } from '../branch/union-count-split.js';
import { bare } from './walk-count-reduce.js';

export const normalizeLocalSumSum = (plan: Plan): Plan => {
  const { steps } = plan;
  const local = steps.at(-2);
  const outer = steps.at(-1);
  const prefix = steps.slice(0, -2);

  if (
    plan.readsPath ||
    prefix.length === 0 ||
    local?.kind !== 'local' ||
    !bare(local, ['plan', 'memo']) ||
    outer?.kind !== 'sum' ||
    !bare(outer) ||
    !pure(prefix)
  ) {
    return plan;
  }

  const inner = local.plan.steps;
  const innerSum = inner.at(-1);
  const body = inner.slice(0, -1);

  if (innerSum?.kind !== 'sum' || !bare(innerSum) || body.length === 0 || !pure(body)) {
    return plan;
  }

  return withSteps(plan, [...prefix, ...body, outer]);
};
