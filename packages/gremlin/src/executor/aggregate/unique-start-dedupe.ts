/**
 * Item 3715 (owner direction Q15, "cut the steps that do not matter"): a bare `dedup()` that a bare `V()` / `E()`
 * reaches through steps that never DUPLICATE a traverser is removed. `V()` emits each vertex once and `E()` each edge
 * once, a filter or a slice only drops some, so the stream reaching the `dedup` is already distinct and the step is
 * the identity, for ANY continuation, not only a `count()`. `V().dedup().count()` read 10.6 ms against `V().count()`'s
 * 0.03, and `E().dedup().count()` 92 ms (200,000 vertices / 800,000 edges), because the `dedup` kept the plan off the
 * count rungs.
 *
 * A `dedup` CANNOT RAISE, so removing it cannot hide a fault from a rung (the hazard item 3715's map drop has to
 * guard against). It is refused when it dedups by tags (`dedup('a')`, a path read) or by a modulator (`dedup().by(k)`
 * keeps one per KEY, which a distinct element stream does not make the identity), and when the start carries ids
 * (`V(a, a)` may emit one element twice).
 */
import type { Plan } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { bare } from './walk-count-reduce.js';

/** Steps that hand on a subset of their input, in order, never one traverser twice. */
const NON_DUPLICATING = new Set([
  'has',
  'hasId',
  'hasKey',
  'hasLabel',
  'hasLabelAnd',
  'hasNot',
  'is',
  'as',
  'identity',
  'range',
  'skip',
  'take',
  'tail',
  'sample',
  'barrier',
]);

export const normalizeUniqueStartDedupe = (plan: Plan): Plan => {
  const { steps } = plan;
  const [start] = steps;

  if (start === undefined || (start.kind !== 'V' && start.kind !== 'E') || !bare(start)) {
    return plan;
  }

  const at = steps.findIndex((s, i) => i > 0 && !NON_DUPLICATING.has(s.kind));
  const dedup = steps[at];

  if (at < 1 || dedup?.kind !== 'dedupe' || !bare(dedup)) {
    return plan;
  }

  return withSteps(plan, [...steps.slice(0, at), ...steps.slice(at + 1)]);
};
