import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { allPass } from '../all-pass.js';
import { valueMapRow } from '../element-rows.js';
import { chainCsrFor } from '../routes/count-shortcut.js';
import { valueDedupeFilter } from '../runtime.js';
import { seekWorthTaking } from '../seek/index-seed.js';
import { vertexGateOf } from './walk-count-reduce.js';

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
/**
 * Item 3505: a union branch may also be a vertex GATE (`where(outE())`, `has(k)`, …): it keeps the frontier vertex itself
 * when the gate holds, so as a set it contributes `frontier[v] && gate(v)`.
 */
type Alternative = HopStep | ((v: Vertex) => boolean);

const hopOrGate = (step: Step): Alternative | undefined =>
  isHop(step) ? step : vertexGateOf(step);

const alternativesOf = (step: Step): readonly Alternative[] | undefined => {
  if (isHop(step)) {
    return [step];
  }

  if (step.kind !== 'union' || !bare(step, ['plans']) || step.plans.length === 0) {
    return undefined;
  }

  const alternatives: Alternative[] = [];

  for (const plan of step.plans) {
    const [only, ...rest] = plan.steps;
    const alternative = rest.length > 0 || only === undefined ? undefined : hopOrGate(only);

    if (alternative === undefined) {
      return undefined;
    }

    alternatives.push(alternative);
  }

  return alternatives;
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
  // Item 3346: a `values(k)` before the `dedup()` counts the DISTINCT VALUES over the reached set (multiplicity never
  // matters to a dedup), each keyed by `dedupe`'s own `valueDedupeFilter`.
  const key = valuesKeyOf(steps.at(-3));
  // Item 3504: a `valueMap(…)` there counts the DISTINCT MAPS, built by `projectValueMap`'s rules and keyed by the same
  // `valueDedupeFilter` (maps dedupe differently from their values: `{n: NaN}` merges with `{n: null}`).
  const map = valueMapOf(steps.at(-3));
  const tail = key === undefined && map === undefined ? -2 : -3;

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
  const segments: (readonly Alternative[])[] = [];
  // Item 3340: vertex GATES (`has`, `hasKey`, `hasNot`, `hasLabel`, item 3225's `vertexGateOf`) after a segment mask
  // that level's frontier: a traverser on a failing vertex is dropped, so the vertex leaves the reached SET.
  const gates: Gate[][] = [];
  // Item 3375: vertex gates on the STARTS (before the first segment), applied to the initial frontier, unless an index
  // can seek one (item 3340's rule, which is why this declined: a seekable source stays seekable).
  const startGates: Gate[] = [];

  for (const step of steps.slice(labeled ? 2 : 1, tail)) {
    // Item 3504: a bare `dedup()` between segments changes multiplicities only, never the reached SET (item 3302's
    // element dedupe before a projection puts one there).
    if (step.kind === 'dedupe' && bare(step)) {
      continue;
    }

    const alternatives = alternativesOf(step);

    if (alternatives !== undefined) {
      segments.push(alternatives);
      gates.push([]);
      continue;
    }

    const gate = vertexGateOf(step);

    if (gate === undefined) {
      return undefined;
    }

    if (segments.length === 0) {
      if (seekWorthTaking(step, graph.vertexPropertyIndex, graph.verticesById.size)) {
        return undefined;
      }

      startGates.push(gate);
      continue;
    }

    gates[gates.length - 1].push(gate);
  }

  if (segments.length === 0) {
    return undefined;
  }

  // The vertex ORDER is the graph's, whichever table supplies it; the first hop's labels pick a table already built.
  const firstHop = segments.flat().find((a): a is HopStep => typeof a !== 'function');
  const { vtx } = chainCsrFor(graph, true, firstHop?.labels ?? []);
  const n = vtx.length;
  let frontier: Uint8Array = new Uint8Array(n);

  for (let v = 0; v < n; v += 1) {
    frontier[v] =
      (label === undefined || vtx[v].labelSet.has(label)) && passesGates(startGates, vtx[v])
        ? 1
        : 0;
  }

  for (const [i, alternatives] of segments.entries()) {
    frontier = stepSegment(graph, alternatives, frontier, vtx);
    maskByGates(frontier, vtx, gates[i]);
  }

  if (map !== undefined) {
    return [distinctMaps(frontier, vtx, map)];
  }

  return [key === undefined ? setSize(frontier) : distinctValues(frontier, vtx, key)];
};

/** Every start gate holds — a loop, not `.every((gate) => …)`, an arrow per vertex (item 3493). */
const passesGates = (gates: readonly Gate[], v: Vertex): boolean => {
  for (const gate of gates) {
    if (!gate(v)) {
      return false;
    }
  }

  return true;
};

/** Item 3504: a bare `valueMap([keys…])` (tokens allowed), else `undefined`. */
const valueMapOf = (
  step: Step | undefined,
): { keys: readonly string[] | undefined; tokens: boolean } | undefined =>
  step?.kind === 'valueMap' && bare(step, ['keys', 'includeTokens'])
    ? { keys: step.keys, tokens: step.includeTokens ?? false }
    : undefined;

/** Item 3504: the distinct `valueMap` rows over the reached set, each the generic projection's own row. */
const distinctMaps = (
  frontier: Uint8Array,
  vtx: readonly Vertex[],
  map: { keys: readonly string[] | undefined; tokens: boolean },
): number => {
  const fresh = valueDedupeFilter();
  let distinct = 0;

  for (let v = 0; v < vtx.length; v += 1) {
    if (frontier[v] === 1 && fresh(valueMapRow(vtx[v], map.keys, map.tokens))) {
      distinct += 1;
    }
  }

  return distinct;
};

/** Item 3346: the key of a bare single-key `values(k)`, else `undefined`. */
const valuesKeyOf = (step: Step | undefined): string | undefined =>
  step?.kind === 'values' && step.keys.length === 1 && bare(step, ['keys'])
    ? step.keys[0]
    : undefined;

const setSize = (frontier: Uint8Array): number => {
  let reached = 0;

  // Item 3585: an index loop. `for…of` over a `Uint8Array` allocates per element (item 3561), one object per vertex
  // here: census BE14 `hasLabel(Q).outE().inV().dedup().count()` made 200k per run.
  // eslint-disable-next-line prefer-for-of -- per-slot: `for…of` over a typed array allocates per element (above)
  for (let v = 0; v < frontier.length; v += 1) {
    reached += frontier[v];
  }

  return reached;
};

/**
 * Item 3346: the distinct values of `key` over the reached set. `values(k)` emits `properties[k]` whenever
 * `k in properties` (`projectValues`' single-key arm, a stored null included); `dedupe` keeps the first of each value
 * class, by its own `valueDedupeFilter`.
 */
const distinctValues = (frontier: Uint8Array, vtx: readonly Vertex[], key: string): number => {
  const fresh = valueDedupeFilter();
  let distinct = 0;

  for (let v = 0; v < vtx.length; v += 1) {
    if (frontier[v] === 1) {
      const props = vtx[v].properties;

      if (key in props && fresh(props[key])) {
        distinct += 1;
      }
    }
  }

  return distinct;
};

type Gate = (v: Vertex) => boolean;

/** Item 3340: clear every reached slot whose vertex fails one of the level's gates (each tested once per slot). */
const maskByGates = (next: Uint8Array, vtx: readonly Vertex[], gates: readonly Gate[]): void => {
  if (gates.length === 0) {
    return;
  }

  for (let w = 0; w < next.length; w += 1) {
    if (next[w] === 1 && !allPass(gates, vtx[w])) {
      next[w] = 0;
    }
  }
};

/** Mark every slot one table reaches from a frontier member. */
/** One segment: the union of what each alternative reaches (a hop's neighbours, a gate's passing frontier). */
const stepSegment = (
  graph: Graph,
  alternatives: readonly Alternative[],
  frontier: Uint8Array,
  vtx: readonly Vertex[],
): Uint8Array => {
  const next = new Uint8Array(frontier.length);

  for (const alternative of alternatives) {
    if (typeof alternative === 'function') {
      keepPassing(frontier, next, vtx, alternative);
      continue;
    }

    for (const table of tablesOf(graph, alternative)) {
      markReached(table, frontier, next);
    }
  }

  return next;
};

/** Item 3505: a gate branch keeps each frontier vertex that passes it. */
const keepPassing = (
  frontier: Uint8Array,
  next: Uint8Array,
  vtx: readonly Vertex[],
  gate: (v: Vertex) => boolean,
): void => {
  for (let v = 0; v < frontier.length; v += 1) {
    if (frontier[v] === 1 && gate(vtx[v])) {
      next[v] = 1;
    }
  }
};

const markReached = ({ flat, off, len }: Csr, frontier: Uint8Array, next: Uint8Array): void => {
  for (let v = 0; v < frontier.length; v += 1) {
    if (frontier[v] === 1) {
      for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
        next[flat[j]] = 1;
      }
    }
  }
};
