import type { Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { matches, specializePredicate } from '../../predicates.js';
import { allPass } from '../all-pass.js';
import { hasSomeKey } from '../all-pass.js';
import { hasAnyLabel } from '../label-any.js';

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
 * Item 3481: a sub-plan of ONE vertex hop then vertex gates (`out(T).has(k, 3)`) as a test on the vertex it starts from:
 * does it have a neighbour through the hop that passes every gate? That is exactly when the sub-plan yields anything,
 * which is what `where(<plan>)` keeps and `not(<plan>)` drops. It reads the vertex's own adjacency boxes, so it needs no
 * graph: `out` the out box, `in` the in box, `both` both (a multi-label edge seen twice is harmless to an existence
 * test). An unlabelled hop reads every bucket. Census AW13 `hasLabel(Q).where(out().has(k, 3)).out().out().count()`
 * read 161 ms: no walk rung took a `where` start gate, so every hop after it ran generically.
 */
/** Item 3505: a bare EDGE step's vertex-hop twin: an out-edge exists exactly when an out-neighbour does. */
const EDGE_TO_VERTEX: Readonly<Record<string, 'out' | 'in' | 'both'>> = {
  outE: 'out',
  inE: 'in',
  bothE: 'both',
};

const hopGateOf = (plan: Plan): ((v: Vertex) => boolean) | undefined => {
  const [first, ...rest] = plan.steps;
  // Item 3505: `where(outE(T))` (nothing after the edge step) is `where(out(T))`: the existence of an adjacent edge.
  const twin = first === undefined ? undefined : EDGE_TO_VERTEX[first.kind];
  const hop: Step | undefined =
    twin !== undefined && rest.length === 0 && bare(first, ['labels'])
      ? { kind: twin, labels: (first as Extract<Step, { kind: 'outE' }>).labels }
      : first;

  if (
    (hop?.kind !== 'out' && hop?.kind !== 'in' && hop?.kind !== 'both') ||
    !bare(hop, ['labels'])
  ) {
    return undefined;
  }

  const gates = rest.map((step) => vertexGateOf(step));

  if (gates.some((g) => g === undefined)) {
    return undefined;
  }

  const tests = gates as ((v: Vertex) => boolean)[];
  const { kind, labels } = hop;
  const passes = (w: Vertex): boolean => allPass(tests, w);

  // Item 3482: ONE label, the common shape, without the per-call bucket array and with a lone gate called directly.
  // Census AW13's `where(out().has(k, 3))` start gate cost ~1.4 us a start through the general form below.
  if (labels.length === 1) {
    const [label] = labels;

    // Item 3603: a BARE one-type hop (no gates) yields exactly when the bucket holds an edge, so its size is the whole
    // test: the scan below opened a `Set` iterator per vertex to find the first edge. `and(out(), in()).values(n).sum()`
    // read ~78 ms on the gated scan against `where(out())`'s 24 on `hasAdjacency`.
    if (tests.length === 0) {
      return (v) =>
        (kind !== 'in' && (v.adjFrom?.get(label)?.size ?? 0) > 0) ||
        (kind !== 'out' && (v.adjTo?.get(label)?.size ?? 0) > 0);
    }

    const [only] = tests;
    const ok = tests.length === 1 ? only : passes;
    const scan = (
      bucket: ReadonlySet<{ to: Vertex; from: Vertex }> | undefined,
      forward: boolean,
    ): boolean => {
      if (bucket !== undefined) {
        for (const e of bucket) {
          if (tests.length === 0 || ok(forward ? e.to : e.from)) {
            return true;
          }
        }
      }

      return false;
    };

    return (v) =>
      (kind !== 'in' && scan(v.adjFrom?.get(label), true)) ||
      (kind !== 'out' && scan(v.adjTo?.get(label), false));
  }

  const anyIn = (box: Vertex['adjFrom'], forward: boolean): boolean => {
    if (box === undefined) {
      return false;
    }

    const buckets = labels.length === 0 ? [...box.values()] : labels.map((l) => box.get(l));

    for (const bucket of buckets) {
      for (const e of bucket ?? []) {
        if (passes(forward ? e.to : e.from)) {
          return true;
        }
      }
    }

    return false;
  };

  return (v) =>
    (kind !== 'in' && anyIn(v.adjFrom, true)) || (kind !== 'out' && anyIn(v.adjTo, false));
};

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

    return (v) => hasSomeKey(v.properties, keys);
  }

  if (step?.kind === 'hasNot' && bare(step, ['keys'])) {
    const { keys } = step;

    return (v) => !hasSomeKey(v.properties, keys);
  }

  // Item 3372: `not(<gate chain>)` is a gate too — on a vertex the chain yields exactly when every gate passes, so `not`
  // keeps the vertex exactly when one fails. Every gate consumer (the walk-count folds, the reachable sets, the multi-hop
  // existence) then takes `out().not(hasLabel(Q))` like `out().hasLabel(Q)`.
  if (step?.kind === 'not' && bare(step, ['plan'])) {
    const inner = gateChainOf(step.plan);

    if (inner !== undefined) {
      return (v) => !allPass(inner, v);
    }

    // Item 3481: `not(<hop>.<gates>)` keeps a vertex with NO such neighbour.
    const hop = hopGateOf(step.plan);

    return hop === undefined ? undefined : (v) => !hop(v);
  }

  // Item 3481: `where(<hop>.<gates>)` keeps a vertex with at least one neighbour through the hop passing every gate.
  if (step?.kind === 'where' && 'plan' in step && bare(step, ['plan'])) {
    return hopGateOf(step.plan);
  }

  // Item 3601: `and(p1, …, pn)` keeps a vertex exactly when EVERY branch yields, and a branch here is either a gate
  // chain (yields when all its gates pass, item 3372) or a hop gate (yields when some neighbour passes, item 3481), so
  // the step is the conjunction of those tests. `and(out(), in()).out().count()` ran the generic pipeline (216-232 ms,
  // 3.7M objects at 200,000 vertices / fanout 8) where `where(out()).where(in()).out().count()` read 80 on a gated walk.
  if (step?.kind === 'and' && bare(step, ['plans']) && step.plans.length > 0) {
    const branches: ((v: Vertex) => boolean)[] = [];

    for (const plan of step.plans) {
      const chain = gateChainOf(plan);
      const branch =
        chain === undefined ? hopGateOf(plan) : (v: Vertex): boolean => allPass(chain, v);

      if (branch === undefined) {
        return undefined;
      }

      branches.push(branch);
    }

    return branches.length === 1 ? branches[0] : (v) => allPass(branches, v);
  }

  if (step?.kind === 'hasLabel' && bare(step, ['labels']) && step.labels.length > 0) {
    const { labels } = step;

    return (v) => hasAnyLabel(v.labelSet, labels);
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
