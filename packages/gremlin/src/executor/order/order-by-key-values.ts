/**
 * Item 3283: `<pure element prefix>.order().by(k[, dir]).values(k)` is normalized to `<prefix>.values(k).order()[.by(dir)]`
 * (identity order), whatever follows.
 *
 * WHY IT IS THE SAME STREAM: `values(k)` is one-to-one on the elements that OWN `k` and keeps their order, and
 * `order().by(k)` keeps exactly those elements (a missing key is dropped, a stored null kept, item 3233's probe). Sorting
 * the elements by their `k` and then projecting `k` therefore yields the values in sorted order; projecting first and
 * sorting the values by identity yields the same multiset in the same order, because both sorts are STABLE over the
 * same arrival order and compare the same values with the same comparator — so ties, `0` against `-0` included, come
 * out in one order either way.
 *
 * The prefix must be item 3151's `pure` steps with no `values` (so the frontier is elements), the plan must not read
 * the path, the order step bare but for one key `by` naming the same key, and `values` one key. Rewritten, the shape
 * reaches the projected-values order routes: `out().out().order().by(n, desc).values(n).limit(3)` read 8254 ms against
 * the one-hop `order().by(n, desc).limit(5).values(n)`'s 18 (200,000 vertices / fanout 8).
 */
import { withSteps, type By, type Plan, type Step } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { pure } from '../branch/union-count-split.js';

export const normalizeOrderByKeyThenValues = (plan: Plan): Plan => {
  const { steps } = plan;

  if (plan.readsPath) {
    return plan;
  }

  for (let i = 1; i + 1 < steps.length; i += 1) {
    const order = steps[i];
    const values = steps[i + 1];

    if (
      order.kind !== 'order' ||
      !bare(order, ['bys']) ||
      order.bys?.length !== 1 ||
      values.kind !== 'values' ||
      values.keys.length !== 1 ||
      !bare(values, ['keys'])
    ) {
      continue;
    }

    const [by] = order.bys;
    const prefix = steps.slice(0, i);

    if (
      by.kind !== 'key' ||
      by.key !== values.keys[0] ||
      !pure(prefix) ||
      prefix.some((s) => s.kind === 'values')
    ) {
      continue;
    }

    const identity: By =
      by.direction === undefined
        ? { kind: 'identity' }
        : { kind: 'identity', direction: by.direction };
    const sorted: Step = { kind: 'order', bys: [identity] };

    return withSteps(plan, [...prefix, values, sorted, ...steps.slice(i + 2)]);
  }

  return plan;
};
