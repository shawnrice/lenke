/**
 * Item 3168: the PAIR `properties(k…).value()` is `values(k…)`, and is normalized to it.
 *
 * WHY IT IS THE SAME STREAM, probed rather than assumed: over a list-valued property, a stored null, a missing key,
 * two keys, and no keys (`properties().value()` against `values()`), both spellings yielded the identical sequence
 * (`[[1,2],5]`, `[null]`, `[]`, `[[1,2],"x",5]`, `[[1,2],"x",5,null]`). `properties` yields one `{key, value}` object
 * per present key in the same order `values` reads the keys, and `value()` takes its `value`.
 *
 * WHY IT MATTERS: every `values(k)` rung (the reducers, the fused walks) keys on a `values` step, and the property
 * objects in between hid the shape: `out().properties(n).value().sum()` read 625 ms against `out().values(n).sum()`'s
 * 5 at 200,000 vertices / fanout 8.
 *
 * NOT when the plan reads the PATH: `properties()` puts its property objects into each traverser's path, and
 * `values()` does not, so `path()` would differ. Both steps must be BARE (no `as` label, no modulator).
 *
 * Item 3219: so is the pair `properties(k…).count()`, normalized to `values(k…).count()`. Both steps emit one traverser
 * per present key (the same `key in props` test, and `Object.keys` against `Object.values` for no keys), and skip a
 * non-element alike, so only the emitted VALUE differs, which a GLOBAL `count()` ignores. A LOCAL count is refused
 * (`bare` rejects a `scope`): it would count a list value's items. `out().properties(k).count()` read 578-594 ms
 * against `out().values(k).count()`'s rung at 200,000 vertices / fanout 8.
 */
import type { Plan, Step } from '../ast.js';
import { withSteps } from '../ast.js';
import { bare } from './walk-count-reduce.js';

export const normalizePropertiesValue = (plan: Plan): Plan => {
  const { steps } = plan;

  if (plan.readsPath || !steps.some((s) => s.kind === 'value' || s.kind === 'count')) {
    return plan;
  }

  let changed = false;
  const next: Step[] = [];

  for (const step of steps) {
    const prev = next.at(-1);

    if (
      step.kind === 'value' &&
      prev?.kind === 'properties' &&
      bare(prev, ['keys']) &&
      bare(step)
    ) {
      next[next.length - 1] = { kind: 'values', keys: prev.keys };
      changed = true;
      continue;
    }

    if (
      step.kind === 'count' &&
      prev?.kind === 'properties' &&
      bare(prev, ['keys']) &&
      bare(step)
    ) {
      next[next.length - 1] = { kind: 'values', keys: prev.keys };
      changed = true;
    }

    next.push(step);
  }

  return changed ? withSteps(plan, next) : plan;
};
