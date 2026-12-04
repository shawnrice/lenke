import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { chainCsrFor } from './count-shortcut.js';

type HopStep = Extract<Step, { kind: 'out' | 'in' | 'both' }>;
type Csr = { flat: ArrayLike<number>; off: ArrayLike<number>; len: ArrayLike<number> };

/** Is every field but `kind` empty (builders spread optional config in holding `undefined`, item 2942)? */
const bare = (step: Step, allowed: readonly string[] = []): boolean =>
  Object.entries(step).every(
    ([f, v]) =>
      f === 'kind' ||
      allowed.includes(f) ||
      v === undefined ||
      (Array.isArray(v) && v.length === 0),
  );

const isHop = (s: Step | undefined): s is HopStep =>
  (s?.kind === 'out' || s?.kind === 'in' || s?.kind === 'both') && bare(s, ['labels']);

/**
 * One segment of the chain as its hop ALTERNATIVES: a single hop, or a `union` whose every branch is exactly one
 * hop. `undefined` for anything else.
 */
const alternativesOf = (step: Step): readonly HopStep[] | undefined => {
  if (isHop(step)) {
    return [step];
  }

  if (step.kind !== 'union' || !bare(step, ['plans']) || step.plans.length === 0) {
    return undefined;
  }

  const hops: HopStep[] = [];

  for (const plan of step.plans) {
    const [only, ...rest] = plan.steps;

    if (rest.length > 0 || !isHop(only)) {
      return undefined;
    }

    hops.push(only);
  }

  return hops;
};

/** The slot tables one hop reads: `both` is the out table and the in table. */
const tablesOf = (graph: Graph, hop: HopStep): readonly Csr[] =>
  hop.kind === 'both'
    ? [chainCsrFor(graph, true, hop.labels).memo, chainCsrFor(graph, false, hop.labels).memo]
    : [chainCsrFor(graph, hop.kind === 'out', hop.labels).memo];

/**
 * `V()[.hasLabel(L)].<segments>.dedup().count()`, each segment a hop or a `union` of single hops, from a REACHABLE
 * SET (item 2964): `union(out(E), in(E)).dedup().count()` was 89 ms through the generic pipeline, which built a
 * traverser per walk only to keep one per vertex.
 *
 * `dedup()` over vertices keeps each reached vertex once, so the answer is the size of the last frontier, and a
 * frontier is a SET: `next[w] = 1` for every `w` one alternative reaches from a member. Walk multiplicities never
 * matter, which is also why the multi-type guard does not apply here — an edge seen twice marks the same slot.
 * EXPORTED for its gate test: a route choice is answer-equivalent.
 */
export const reachableDedupCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const [source, maybeLabel] = steps;
  const [dedupe, count] = steps.slice(-2);

  if (
    source?.kind !== 'V' ||
    !bare(source) ||
    dedupe?.kind !== 'dedupe' ||
    !bare(dedupe) ||
    count?.kind !== 'count' ||
    count.scope === 'local'
  ) {
    return undefined;
  }

  const labeled = maybeLabel?.kind === 'hasLabel';

  if (labeled && maybeLabel.labels.length !== 1) {
    return undefined;
  }

  const label = labeled ? maybeLabel.labels[0] : undefined;
  const segments: (readonly HopStep[])[] = [];

  for (const step of steps.slice(labeled ? 2 : 1, -2)) {
    const alternatives = alternativesOf(step);

    if (alternatives === undefined) {
      return undefined;
    }

    segments.push(alternatives);
  }

  if (segments.length === 0) {
    return undefined;
  }

  const { vtx } = chainCsrFor(graph, true, segments[0][0].labels);
  const n = vtx.length;
  let frontier = new Uint8Array(n);

  for (let v = 0; v < n; v += 1) {
    frontier[v] = label === undefined || vtx[v].labelSet.has(label) ? 1 : 0;
  }

  for (const alternatives of segments) {
    const next = new Uint8Array(n);

    for (const hop of alternatives) {
      for (const table of tablesOf(graph, hop)) {
        markReached(table, frontier, next);
      }
    }

    frontier = next;
  }

  let reached = 0;

  for (let v = 0; v < n; v += 1) {
    reached += frontier[v];
  }

  return [reached];
};

/** Mark every slot one table reaches from a frontier member. */
const markReached = ({ flat, off, len }: Csr, frontier: Uint8Array, next: Uint8Array): void => {
  for (let v = 0; v < frontier.length; v += 1) {
    if (frontier[v] === 1) {
      for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
        next[flat[j]] = 1;
      }
    }
  }
};
