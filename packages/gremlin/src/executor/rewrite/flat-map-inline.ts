/**
 * Item 3200: a `flatMap(P)` whose sub-plan only STREAMS is inlined as `P`'s own steps.
 *
 * `flatMap(P)` emits, per traverser, everything `P` emits from it, in `P`'s order. When every step of `P` is a
 * one-in / many-out streaming step, that is exactly what `P`'s steps emit placed in line. A traverser's results stay
 * contiguous, and no step can see a neighbour's. `flatMap(out()).count()` ran the sub-plan once per vertex (174-196 ms
 * at 200,000 vertices / fanout 8, against 0.0 for `out().count()`, which a count rung answers), and inlining hands every
 * rung the plain spelling.
 *
 * NOT ADMITTED, and why:
 * - Any REDUCING or windowed step (`count`, `fold`, `dedup`, `limit`, `order`, …), which is LOCAL to one traverser
 *   inside `flatMap` and would become GLOBAL in line.
 * - `otherV`, `as`, `select` and any other step that reads the path or tags.
 * - Any plan that READS PATHS (`plan.readsPath`), whose child steps may not be recorded the same way.
 *
 * Applied to the plan's own steps, each sub-plan normalized first, so nested flatMaps flatten inside out.
 */
import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';

const STREAMING: ReadonlySet<string> = new Set([
  'out',
  'in',
  'both',
  'outE',
  'inE',
  'bothE',
  'inV',
  'outV',
  'has',
  'hasLabel',
  'hasKey',
  'hasNot',
  'hasId',
  'values',
  'id',
  'label',
  'identity',
  'is',
]);

/** The step's sub-plan, itself normalized (so a nested streaming flatMap flattens first), when it streams. */
const inlinedSteps = (step: Step): readonly Step[] | undefined => {
  if (step.kind !== 'flatMap') {
    return undefined;
  }

  const sub = normalizeFlatMapInline(step.plan);

  return sub.steps.every((s) => STREAMING.has(s.kind)) ? sub.steps : undefined;
};

export const normalizeFlatMapInline = (plan: Plan): Plan => {
  if (plan.readsPath) {
    return plan;
  }

  let changed = false;
  const steps: Step[] = [];

  for (const step of plan.steps) {
    const inlined = inlinedSteps(step);

    if (inlined === undefined) {
      steps.push(step);
    } else {
      changed = true;
      steps.push(...inlined);
    }
  }

  return changed ? withSteps(plan, steps) : plan;
};
