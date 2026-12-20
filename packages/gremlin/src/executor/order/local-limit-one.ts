/**
 * Item 3259: `local(<pure steps>.limit(1))` immediately before a bare global `count()` is normalized to
 * `where(<pure steps>)`.
 *
 * WHY THE COUNT IS THE SAME: per traverser, `local(P.limit(1))` emits ONE result when `P` yields anything and none
 * otherwise; `where(P)` keeps the traverser exactly when `P` yields anything. The emitted VALUES differ (P's first result
 * against the input), which is why only a bare `count()` may follow: it reads how many arrive, nothing else. Both run
 * `P` on the same traverser and stop at its first result, so a raising `P` raises on the same traverser either way.
 *
 * `P` must be item 3151's `pure` set and non-empty, the `limit` exactly 1 with no scope, and the plan must not read the
 * path. `where(<hop>)` after hops is item 3016's walk-weighted count: `out().local(out().limit(1)).count()` read 2067 ms
 * against `out().where(out()).count()`'s 21 (200,000 vertices / fanout 8).
 */
import { withSteps, type Plan, type Step } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { pure } from '../branch/union-count-split.js';

export const normalizeLocalLimitOneBeforeCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const local = steps.at(-2);
  const count = steps.at(-1);

  if (
    plan.readsPath ||
    local?.kind !== 'local' ||
    !bare(local, ['plan', 'memo']) ||
    count?.kind !== 'count' ||
    !bare(count)
  ) {
    return plan;
  }

  const body = local.plan.steps;
  const take = body.at(-1);
  const inner = body.slice(0, -1);

  if (
    take?.kind !== 'take' ||
    take.n !== 1 ||
    !bare(take, ['n']) ||
    inner.length === 0 ||
    !pure(inner)
  ) {
    return plan;
  }

  const where: Step = { kind: 'where', plan: withSteps(local.plan, inner) };

  return withSteps(plan, [...steps.slice(0, -2), where, count]);
};
