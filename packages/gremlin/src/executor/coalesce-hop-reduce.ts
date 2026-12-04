/**
 * Item 3122: `V()[.hasLabel(L)].coalesce(<hop>, <hop>, …).values(k).<sum|mean|min|max>()`, each branch ONE vertex hop
 * with one edge label, as a weighted fold. Per start, `coalesce` emits the FIRST branch with any output, and a hop has
 * output exactly when the start has an edge of its label in its direction. So each far vertex stands for the number of
 * times it is emitted: the edges of the chosen branch, one per edge (a `both` self-loop twice, as `both()` emits it).
 * `walkCountReduce`'s exact `fold` then answers, or declines whatever it cannot answer exactly (safe integers with
 * `Σ|x|·C ≤ 2^53` for sum / mean; primitives without `-0` for min / max). The generic pipeline ran `coalesce` per
 * traverser: `coalesce(out(), in()).values(n).max()` read 241 ms at 200,000 vertices / fanout 8.
 */
import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { chainCsrFor, chainCsrWarm } from './count-shortcut.js';
import type { SlotMemo } from './count-shortcut.js';
import type { Reducer } from './walk-count-reduce.js';
import { bare, fold, headOf } from './walk-count-reduce.js';

type Hop = { readonly kind: 'out' | 'in' | 'both'; readonly label: string };

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max']);

/** A branch that is exactly one vertex hop with one label, or `undefined`. */
const hopOf = (branch: Plan): Hop | undefined => {
  const [step, ...rest] = branch.steps;

  if (rest.length > 0 || (step?.kind !== 'out' && step?.kind !== 'in' && step?.kind !== 'both')) {
    return undefined;
  }

  return step.labels.length === 1 ? { kind: step.kind, label: step.labels[0] } : undefined;
};

/** A branch's adjacency: the out table, the in table, or both (`both`), each over the hop's one label. */
type HopTables = { readonly out: SlotMemo | undefined; readonly inn: SlotMemo | undefined };

const tablesOf = (graph: Graph, hop: Hop): HopTables => ({
  out: hop.kind === 'in' ? undefined : chainCsrFor(graph, true, [hop.label]).memo,
  inn: hop.kind === 'out' ? undefined : chainCsrFor(graph, false, [hop.label]).memo,
});

/** Adds one to each far slot `slot` emits through `t`; `false` (nothing added) when it has none. */
const scatter = (t: HopTables, slot: number, w: Float64Array): boolean => {
  const nOut = t.out?.len[slot] ?? 0;
  const nIn = t.inn?.len[slot] ?? 0;

  if (nOut + nIn === 0) {
    return false;
  }

  for (const [m, n] of [
    [t.out, nOut],
    [t.inn, nIn],
  ] as const) {
    if (m !== undefined) {
      for (let k = m.off[slot], end = m.off[slot] + n; k < end; k += 1) {
        w[m.flat[k]] += 1;
      }
    }
  }

  return true;
};

export const coalesceHopReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const [branchStep, read, last]: readonly (Step | undefined)[] =
    head === undefined ? [] : steps.slice(head.next);

  if (
    head === undefined ||
    steps.length !== head.next + 3 ||
    branchStep?.kind !== 'coalesce' ||
    read?.kind !== 'values' ||
    read.keys.length !== 1 ||
    last === undefined ||
    !REDUCERS.has(last.kind) ||
    !bare(last)
  ) {
    return undefined;
  }

  const hops = branchStep.plans.map(hopOf);

  if (hops.some((h) => h === undefined)) {
    return undefined;
  }

  // Item 3141: SECOND-ASK POLICY (item 3134's `chainCsrWarm`). These tables are built on first use, and a one-shot query
  // paid it: cold 394-400 ms against the generic route's 271-306. Every table the fold reads is asked for (no short
  // circuit, so each ask is recorded), and the fold runs only when all are built or asked before in this generation.
  const needed: [boolean, string][] = [[true, (hops[0] as Hop).label]];

  for (const h of hops as Hop[]) {
    if (h.kind !== 'in') {
      needed.push([true, h.label]);
    }

    if (h.kind !== 'out') {
      needed.push([false, h.label]);
    }
  }

  const warm = needed.map(([forward, label]) => chainCsrWarm(graph, forward, [label]));

  if (warm.includes(false)) {
    return undefined;
  }

  // Item 3122: per-slot weights off the cached chain CSR (item 2964's tables), a typed-array scatter per emitted edge
  // rather than a `Map` bump (148 ms that way, against 241 generic).
  const tables = (hops as Hop[]).map((h) => tablesOf(graph, h));
  const { vtx } = chainCsrFor(graph, true, [(hops[0] as Hop).label]);
  const w = new Float64Array(vtx.length);

  for (let slot = 0; slot < vtx.length; slot += 1) {
    if (head.label !== undefined && !vtx[slot].labelSet.has(head.label)) {
      continue;
    }

    for (const t of tables) {
      if (scatter(t, slot, w)) {
        break;
      }
    }
  }

  return fold(vtx, w, read.keys[0], last.kind as Reducer);
};
