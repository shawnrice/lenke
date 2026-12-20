/**
 * Item 3301: `<pure element prefix>.path().by(k)[.by(k2)…].count()` is normalized to `<prefix>.path().count()`.
 *
 * WHY THE COUNT IS THE SAME: a key `by` maps each path entry to its value, and an entry MISSING the key maps to null
 * rather than dropping the traverser (probed: nine walks, two with keyless entries, `path().by(n)` emits nine paths with
 * `null` in place). So `path().by(k)` emits exactly one path per traverser, as `path()` does, and a bare `count()` reads
 * only how many arrive. The prefix must be item 3151's `pure` element steps (no `values` / `is`), so every path entry is
 * an element a key `by` reads, and every `by` must be a KEY (a traversal `by` could filter or raise). `path().count()`
 * then takes the fused walk count: `out().path().by(n).count()` read 586 ms against `out().path().count()`'s ~0
 * (200,000 vertices / fanout 8).
 */
import { withSteps, type Plan, type Step } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { pure } from '../branch/union-count-split.js';

export const normalizePathByKeyCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const path = steps.at(-2);
  const count = steps.at(-1);
  const prefix = steps.slice(0, -2);

  if (
    path?.kind !== 'path' ||
    !bare(path, ['bys']) ||
    (path.bys?.length ?? 0) === 0 ||
    !path.bys!.every((b) => b.kind === 'key') ||
    count?.kind !== 'count' ||
    !bare(count) ||
    !pure(prefix) ||
    prefix.some((s) => s.kind === 'values' || s.kind === 'is')
  ) {
    return plan;
  }

  const plain: Step = { kind: 'path' };

  return withSteps(plan, [...prefix, plain, count]);
};
