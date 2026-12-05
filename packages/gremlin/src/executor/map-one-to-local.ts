/**
 * Item 3169: `map(P)` is `local(P)` when `P` ends in a bare `count()` or `fold()`, and is normalized to it.
 *
 * WHY IT IS THE SAME STREAM: `mapStep` runs `P` over the one traverser and keeps its FIRST result; `localStep` runs
 * `P` over the one traverser and keeps ALL of them. A sub-plan ending in a bare `count()` or `fold()` emits exactly
 * ONE value per input (an empty input counts 0 / folds to `[]`), so "first" and "all" are the same single value. Any
 * other ending can emit zero or several and is left alone.
 *
 * WHY: the `local(<degree>)` rungs key on `local`, so `map(out().count()).sum()` read 188 ms against
 * `local(out().count()).sum()`'s 25 at 200,000 vertices / fanout 8.
 *
 * Item 3221: so is a `P` that emits AT MOST one value: a bare ONE-key `values(k)` followed only by bare `is` filters.
 * `mapStep` emits nothing for an empty result, as `local` does, and with at most one result "first" and "all" agree,
 * with the same steps evaluated on the same value. `out().map(values(n)).sum()` read 574 ms against
 * `out().local(values(n)).sum()`'s 5.
 */
import type { Plan, Step } from '../ast.js';
import { withSteps } from '../ast.js';
import { bare } from './walk-count-reduce.js';

const exactlyOne = (plan: Plan): boolean => {
  const last = plan.steps.at(-1);

  return (last?.kind === 'count' || last?.kind === 'fold') && bare(last);
};

const atMostOne = (plan: Plan): boolean => {
  const [first, ...rest] = plan.steps;

  return (
    first?.kind === 'values' &&
    first.keys.length === 1 &&
    bare(first, ['keys']) &&
    rest.every((s) => s.kind === 'is' && bare(s, ['pred']))
  );
};

export const normalizeMapOneToLocal = (plan: Plan): Plan => {
  const { steps } = plan;

  if (!steps.some((s) => s.kind === 'map')) {
    return plan;
  }

  let changed = false;
  const next: Step[] = steps.map((step) => {
    if (
      step.kind === 'map' &&
      bare(step, ['plan']) &&
      (exactlyOne(step.plan) || atMostOne(step.plan))
    ) {
      changed = true;

      return { kind: 'local', plan: step.plan };
    }

    return step;
  });

  return changed ? withSteps(plan, next) : plan;
};
