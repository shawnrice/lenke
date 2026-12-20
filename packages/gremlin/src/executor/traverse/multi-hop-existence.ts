import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { bare, vertexGateOf } from '../aggregate/walk-count-reduce.js';
import { allPass } from '../all-pass.js';
import { chainCsrFor } from '../routes/count-shortcut.js';

type Hop = Extract<Step, { kind: 'out' | 'in' | 'both' }>;

/** One level of the sub-plan: a hop, then the vertex gates on the vertices it reaches. */
type Level = { readonly hop: Hop; readonly gates: readonly ((v: Vertex) => boolean)[] };

/**
 * The levels of `<hop>[.<gate>]* <hop>[.<gate>]* …` with TWO hops or more, else `undefined`. A hop is a bare
 * `out|in|both(labels)`; a gate is item 3155's `vertexGateOf` (`has`, `hasKey`, `hasNot`, `hasLabel`). One hop is the
 * existing rungs' shape (`singleHopExistence`, `hopThenHasExistence`).
 */
const levelsOf = (plan: Plan): Level[] | undefined => {
  const levels: { hop: Hop; gates: ((v: Vertex) => boolean)[] }[] = [];

  for (const step of plan.steps) {
    if (
      (step.kind === 'out' || step.kind === 'in' || step.kind === 'both') &&
      bare(step, ['labels'])
    ) {
      levels.push({ hop: step, gates: [] });
      continue;
    }

    const gate = vertexGateOf(step);

    if (gate === undefined || levels.length === 0) {
      return undefined;
    }

    levels[levels.length - 1].gates.push(gate);
  }

  return levels.length >= 2 ? levels : undefined;
};

/** Does slot `v` have a neighbour, in any of `tables`, whose `marked` bit is set? */
const reachesMarked = (
  tables: readonly { flat: ArrayLike<number>; off: ArrayLike<number>; len: ArrayLike<number> }[],
  v: number,
  marked: Uint8Array,
): boolean => {
  for (const { flat, off, len } of tables) {
    for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
      if (marked[flat[j]] === 1) {
        return true;
      }
    }
  }

  return false;
};

/**
 * Item 3359: a `where` / `filter` / `not` sub-plan of two hops or more with vertex gates
 * (`where(out(E).out(E).has(k, 3))`) as a per-vertex EXISTENCE test by SLOT, from a BACKWARD pass. The last level's
 * mask is its gates; each earlier level's vertex passes when its own gates pass and some neighbour along the NEXT hop
 * passes. The start level has no gates (the sub-plan starts at the tested vertex). It costs one pass over each hop's
 * typed table: `hasLabel(Q).where(out().out().has(k, 3)).count()` ran the sub-plan per traverser (1,402 ms at 200,000
 * vertices / fanout 8).
 *
 * EXISTENCE is order-blind and duplicate-blind, so `chainCsrFor`'s per-type bucket order, and a multi-label edge
 * appended once per label, change nothing (item 3063's argument). A gate never raises on a vertex. Every chain table
 * shares one slot numbering, so a mask from one hop's table indexes the next.
 */
export const multiHopExistenceSlots = (
  plan: Plan,
  graph: Graph,
):
  | { test: (slot: number) => boolean; slotOf: ReadonlyMap<Vertex, number>; vtx: readonly Vertex[] }
  | undefined => {
  const levels = levelsOf(plan);

  if (levels === undefined) {
    return undefined;
  }

  const { vtx, slotOf } = chainCsrFor(graph, true, levels[0].hop.labels);
  const n = vtx.length;
  // The last level: the vertices its gates pass.
  let next = new Uint8Array(n);
  const last = levels[levels.length - 1];

  for (let u = 0; u < n; u += 1) {
    next[u] = allPass(last.gates, vtx[u]) ? 1 : 0;
  }

  for (let i = levels.length - 1; i >= 0; i -= 1) {
    const { hop } = levels[i];
    // The gates on the vertex this hop LEAVES: the previous level's, none at the start.
    const gates = i === 0 ? [] : levels[i - 1].gates;
    const tables =
      hop.kind === 'both'
        ? [chainCsrFor(graph, true, hop.labels).memo, chainCsrFor(graph, false, hop.labels).memo]
        : [chainCsrFor(graph, hop.kind === 'out', hop.labels).memo];
    const prev = new Uint8Array(n);

    for (let v = 0; v < n; v += 1) {
      if (gates.length > 0 && !allPass(gates, vtx[v])) {
        continue;
      }

      if (reachesMarked(tables, v, next)) {
        prev[v] = 1;
      }
    }

    next = prev;
  }

  const mask = next;

  return { test: (slot) => mask[slot] === 1, slotOf, vtx };
};
