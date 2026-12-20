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
 *
 * Item 3227: and `properties(k).hasValue(v…).count()` is `has(k, within(v…)).count()`. Each element yields at most ONE
 * `k` property, kept when its value is one of `v…`; `has(k, within(…))` keeps the element under the same condition. The
 * two membership tests differ (`hasValue` runs `includes`, SameValueZero; `within` runs `valueEq`, `===` plus temporal
 * value equality), so ONLY literals on which they agree for every stored value are admitted: strings, booleans, null
 * and non-NaN numbers. A NaN (matched only by `includes`), a temporal or list (reference against value equality) or an
 * `undefined` declines. `out().properties(k).hasValue(1).count()` read 583 ms.
 */
import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';

const agreeingLiteral = (v: unknown): boolean =>
  typeof v === 'string' ||
  typeof v === 'boolean' ||
  v === null ||
  (typeof v === 'number' && !Number.isNaN(v));

export const normalizePropertiesValue = (plan: Plan): Plan => {
  const { steps } = plan;

  if (plan.readsPath || !steps.some((s) => s.kind === 'value' || s.kind === 'count')) {
    return plan;
  }

  const folded = foldHasValueCount(plan);

  if (folded !== plan) {
    return normalizePropertiesValue(folded);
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

/** Item 3227: the first bare `properties(k).hasValue(v…)` right before a bare `count()`, as `has(k, within(v…))`. */
const foldHasValueCount = (plan: Plan): Plan => {
  const { steps } = plan;

  for (let i = 0; i + 2 < steps.length; i += 1) {
    const [props, hasValue, count] = [steps[i], steps[i + 1], steps[i + 2]];

    if (
      props.kind === 'properties' &&
      props.keys.length === 1 &&
      bare(props, ['keys']) &&
      hasValue.kind === 'hasValue' &&
      bare(hasValue, ['values']) &&
      hasValue.values.length > 0 &&
      hasValue.values.every(agreeingLiteral) &&
      count.kind === 'count' &&
      bare(count)
    ) {
      const has: Step = {
        kind: 'has',
        key: props.keys[0],
        pred: { op: 'within', values: hasValue.values },
      };

      return withSteps(plan, [...steps.slice(0, i), has, ...steps.slice(i + 2)]);
    }
  }

  return plan;
};
