import type { Vertex } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { matches, specializePredicate } from '../predicates.js';

/*
 * Item 3372: a LEAF module for the vertex-gate helpers, so `dispatch.ts` can read them without closing an import cycle
 * through `walk-count-reduce.ts` (which re-exports them for every existing importer).
 */

/** Is every field but `kind` empty (builders spread optional config in holding `undefined`, item 2942)? */
export const bare = (step: Step, allowed: readonly string[] = []): boolean =>
  Object.entries(step).every(
    ([f, v]) =>
      f === 'kind' ||
      allowed.includes(f) ||
      v === undefined ||
      (Array.isArray(v) && v.length === 0),
  );

/**
 * Item 3155: a `has` / `hasKey` / `hasNot` step as a test on a reached vertex, else `undefined`. Item 3215: `hasLabel`
 * too (any of its labels, as the step keeps a vertex carrying any), which is why a gate takes the VERTEX, not just its
 * properties: `out().hasLabel(Q).values(n).sum()` fell to the generic pipeline (281 ms at 200,000 vertices / fanout 8,
 * against 14 for `out().has(k, 1)`).
 */
export const vertexGateOf = (step: Step | undefined): ((v: Vertex) => boolean) | undefined => {
  if (step?.kind === 'has' && bare(step, ['key', 'pred'])) {
    const { key, pred } = step;
    const test = specializePredicate(pred) ?? ((x: unknown): boolean => matches(pred, x));

    return (v) => test(v.properties[key]);
  }

  if (step?.kind === 'hasKey' && bare(step, ['keys'])) {
    const { keys } = step;

    return (v) => keys.some((k) => k in v.properties);
  }

  if (step?.kind === 'hasNot' && bare(step, ['keys'])) {
    const { keys } = step;

    return (v) => keys.every((k) => !(k in v.properties));
  }

  // Item 3372: `not(<gate chain>)` is a gate too — on a vertex the chain yields exactly when every gate passes, so `not`
  // keeps the vertex exactly when one fails. Every gate consumer (the walk-count folds, the reachable sets, the multi-hop
  // existence) then takes `out().not(hasLabel(Q))` like `out().hasLabel(Q)`.
  if (step?.kind === 'not' && bare(step, ['plan'])) {
    const inner = gateChainOf(step.plan);

    return inner === undefined ? undefined : (v) => !inner.every((gate) => gate(v));
  }

  if (step?.kind === 'hasLabel' && bare(step, ['labels']) && step.labels.length > 0) {
    const { labels } = step;

    return (v) => labels.some((l) => v.labelSet.has(l));
  }

  return undefined;
};

/**
 * Item 3372: a sub-plan that is ONLY vertex gates (one or more `vertexGateOf` steps), as their tests, else `undefined`.
 * On a vertex such a sub-plan yields exactly when every gate passes.
 */
export const gateChainOf = (plan: Plan): ((v: Vertex) => boolean)[] | undefined => {
  const gates: ((v: Vertex) => boolean)[] = [];

  for (const step of plan.steps) {
    const gate = vertexGateOf(step);

    if (gate === undefined) {
      return undefined;
    }

    gates.push(gate);
  }

  return gates.length > 0 ? gates : undefined;
};
