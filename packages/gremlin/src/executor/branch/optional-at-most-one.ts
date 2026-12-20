/**
 * Item 3267: `<pure element prefix>.optional(<at-most-one body>)` right before a bare global `count()` is dropped.
 *
 * WHY THE COUNT IS THE SAME: `optional(X)` emits X's results when there are any and the traverser itself otherwise. A
 * body that yields AT MOST ONE result per traverser therefore leaves exactly one result either way, so a count is the
 * prefix's own. The body admitted is element filters (`has`, `hasKey`, `hasNot`, `hasLabel`, `hasId`), then at most
 * one single-key `values(k)` (one value or none per element), then `is` filters on that value: each step keeps or
 * drops, and none fans out.
 *
 * THE FRONTIER MUST BE ELEMENTS: the prefix is item 3151's `pure` set with no `values`, as item 3262 requires, because
 * `values` on a scalar raises at plan time and dropping the `optional` would drop that error. The plan must not read
 * the path. `out().optional(values(k)).count()` read 636 ms against `out().count()`'s rung (200,000 vertices / fanout 8).
 */
import { withSteps, type Plan, type Step } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { pure } from './union-count-split.js';

const ELEMENT_FILTERS: Readonly<Record<string, readonly string[]>> = {
  has: ['key', 'pred'],
  hasKey: ['keys'],
  hasNot: ['keys'],
  hasLabel: ['labels'],
  hasId: ['ids'],
};

/** Element filters, then at most one single-key `values`, then `is` filters; each step bare but for its own fields. */
const atMostOneBody = (steps: readonly Step[]): boolean => {
  let onValue = false;

  for (const s of steps) {
    if (!onValue && s.kind in ELEMENT_FILTERS) {
      if (!bare(s, ELEMENT_FILTERS[s.kind])) {
        return false;
      }
    } else if (!onValue && s.kind === 'values' && s.keys.length === 1 && bare(s, ['keys'])) {
      onValue = true;
    } else if (!(onValue && s.kind === 'is' && bare(s, ['pred']))) {
      return false;
    }
  }

  return steps.length > 0;
};

export const normalizeOptionalAtMostOneBeforeCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const optional = steps.at(-2);
  const count = steps.at(-1);
  const prefix = steps.slice(0, -2);

  if (
    plan.readsPath ||
    prefix.length === 0 ||
    optional?.kind !== 'optional' ||
    !bare(optional, ['plan']) ||
    count?.kind !== 'count' ||
    !bare(count) ||
    !pure(prefix) ||
    prefix.some((s) => s.kind === 'values') ||
    !atMostOneBody(optional.plan.steps)
  ) {
    return plan;
  }

  return withSteps(plan, [...prefix, count]);
};
