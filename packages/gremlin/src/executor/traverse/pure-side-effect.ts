/**
 * Item 3201: a `sideEffect(P)` whose sub-plan has NO effect and cannot fault is dropped.
 *
 * `sideEffect(P)` passes every traverser through unchanged and runs `P` from it only for what `P` does to the world: a
 * `store`, an `aggregate`, a mutation, a user callback, or a raise. A `P` made only of hops and filters does none of
 * those, so the step is the identity. `sideEffect(out()).count()` ran the sub-plan per vertex (164-173 ms at 200,000
 * vertices / fanout 8), and dropping it hands every rung the plain spelling.
 *
 * ONLY these steps, each PROBED not to raise on a non-element input (a number, a list, an edge): `out` / `in` /
 * `both`, `outE` / `inE` / `bothE`, `inV` / `outV`, `has` / `hasLabel` / `hasKey` / `hasNot` / `hasId`, `identity`,
 * `is`. A step outside the list keeps the `sideEffect`. That includes `values`, `id` and `label`, which may fault on a
 * non-element, and everything that writes a side-effect bag. The sub-plan must also not MUTATE (`plan.mutates`; its
 * `mayFault` is pessimistic, true even for a bare `out`, so it is not the gate). Top-level steps only.
 */
import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';

const INERT: ReadonlySet<string> = new Set([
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
  'identity',
  'is',
]);

const inert = (step: Step): boolean =>
  step.kind === 'sideEffect' &&
  // `=== false` through the optional view, as `run` reads it: a plan deserialized before the flag existed has no
  // `mutates`, and absent must mean "may mutate" (item 2867).
  (step.plan as { readonly mutates?: boolean }).mutates === false &&
  step.plan.steps.every((s) => INERT.has(s.kind));

export const normalizePureSideEffect = (plan: Plan): Plan =>
  plan.steps.some(inert)
    ? withSteps(
        plan,
        plan.steps.filter((s) => !inert(s)),
      )
    : plan;
