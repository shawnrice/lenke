/**
 * Item 3255: `values(k).is(P)` (one key) is `has(k, P).values(k)`, and is normalized to it.
 *
 * WHY IT IS THE SAME STREAM: `values(k)` emits `props[k]` when the element carries `k` (`k in props`), and `is(P)` keeps
 * it when `matches(P, value)`. `has(k, P)` keeps the element when `matches(P, props[k])`, and the `values(k)` after it
 * emits that same `props[k]` only when `k` is present. On a MISSING key `has` may keep the element (a `neq` matches
 * `undefined`), but `values(k)` then emits nothing, as the original did. A non-element is skipped by both. Several `is`
 * steps fold one at a time (`has(k, A).has(k, B).values(k)`).
 *
 * WHY: `has(k, P)` before `values` is item 3155's walk-count fold GATE, and an `is` after `values` was not:
 * `out().values(n).is(gt(100)).sum()` read 272 ms against the `has` spelling's ~14 (200,000 vertices / fanout 8).
 *
 * NOT when the plan reads the PATH: the filter moves from after the value to before it (path entries are the same,
 * but the step positions differ, so it is refused rather than reasoned about). Both steps must be bare.
 */
import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';

export const normalizeValuesIsToHas = (plan: Plan): Plan => {
  const { steps } = plan;

  if (plan.readsPath || !steps.some((s) => s.kind === 'is')) {
    return plan;
  }

  let changed = false;
  const next: Step[] = [];

  for (const step of steps) {
    const prev = next.at(-1);

    if (
      step.kind === 'is' &&
      bare(step, ['pred']) &&
      prev?.kind === 'values' &&
      prev.keys.length === 1 &&
      bare(prev, ['keys'])
    ) {
      // `has(k, P)` goes in front of the `values`, which stays last so a following `is` can fold too.
      next.splice(next.length - 1, 0, { kind: 'has', key: prev.keys[0], pred: step.pred });
      changed = true;
      continue;
    }

    next.push(step);
  }

  return changed ? withSteps(plan, next) : plan;
};
