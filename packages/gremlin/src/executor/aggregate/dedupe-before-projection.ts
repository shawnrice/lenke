/**
 * Item 3302: `<pure element prefix>.valueMap([k…]).dedup().count()` is normalized to
 * `<prefix>.dedup().valueMap([k…]).dedup().count()`.
 *
 * WHY THE COUNT IS THE SAME: the answer is the number of DISTINCT maps, and a map is a function of its element; an element
 * reached twice yields an equal map twice, which the trailing `dedup()` drops anyway. Deduping the elements first removes
 * only those repeats, so the set of maps reaching the trailing `dedup()` is unchanged — and its own equality (the step's
 * key function, which merges `{n: -0}` with `{n: 0}`) still decides what is distinct, on the same maps. Element dedup is
 * identity on vertices and edges, which the `pure` prefix guarantees the frontier holds (no `values` / `is`).
 *
 * The cheaper spelling `values(k).dedup().count() + [an element lacks k]` is NOT this question: bare-value equality
 * keeps cases the map equality merges (probed: 9 against 7 on one fixture). This rewrite keeps the step's own equality
 * and only shrinks its input: `out().valueMap(n).dedup().count()` built 1.6M maps for 200,000 distinct vertices, 1020 ms
 * (200,000 vertices / fanout 8).
 */
import { withSteps, type Plan, type Step } from '../../ast.js';
import { pure } from '../branch/union-count-split.js';
import { bare } from './walk-count-reduce.js';

const DEDUPE: Step = { kind: 'dedupe' };

export const normalizeDedupeBeforeValueMap = (plan: Plan): Plan => {
  const { steps } = plan;
  const n = steps.length;
  const [valueMap, dedupe, count] = steps.slice(n - 3);
  const prefix = steps.slice(0, n - 3);

  if (
    n < 4 ||
    valueMap?.kind !== 'valueMap' ||
    !bare(valueMap, ['keys', 'includeTokens']) ||
    dedupe?.kind !== 'dedupe' ||
    !bare(dedupe) ||
    // CONDITIONALLY REDUNDANT, KEPT (item 3302): the deduped map stream is identical, in first-seen order, whatever consumes
    // it, so dropping this test is an EQUIVALENT mutant. It keeps the pass to the shape it was measured on.
    count?.kind !== 'count' ||
    !bare(count) ||
    !pure(prefix) ||
    prefix.some((s) => s.kind === 'values' || s.kind === 'is' || s.kind === 'dedupe')
  ) {
    return plan;
  }

  return withSteps(plan, [...prefix, DEDUPE, valueMap, dedupe, count]);
};
