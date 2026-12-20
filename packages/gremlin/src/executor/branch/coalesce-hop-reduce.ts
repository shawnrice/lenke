/**
 * Item 3122: `V()[.hasLabel(L)].coalesce(<hop>, <hop>, …).values(k).<sum|mean|min|max>()`, each branch ONE vertex hop
 * with one edge label, as a weighted fold. Per start, `coalesce` emits the FIRST branch with any output, and a hop has
 * output exactly when the start has an edge of its label in its direction. So each far vertex stands for the number of
 * times it is emitted: the edges of the chosen branch, one per edge (a `both` self-loop twice, as `both()` emits it).
 * `walkCountReduce`'s exact `fold` then answers, or declines whatever it cannot answer exactly (safe integers with
 * `Σ|x|·C ≤ 2^53` for sum / mean; primitives without `-0` for min / max). The generic pipeline ran `coalesce` per
 * traverser: `coalesce(out(), in()).values(n).max()` read 241 ms at 200,000 vertices / fanout 8.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { startGatesOf } from '../aggregate/element-group-count.js';
import type { Reducer } from '../aggregate/walk-count-reduce.js';
import { bare, fold, headOf } from '../aggregate/walk-count-reduce.js';
import { allPass } from '../all-pass.js';
import { chainCsrFor, chainCsrWarm } from '../routes/count-shortcut.js';
import type { SlotMemo } from '../routes/count-shortcut.js';
import { vertexGateOf } from './vertex-gate.js';

// Item 3378: `gates` are vertex gates on the FAR end (`out().has(k, 3)`): an arm has output when one of its emitted far
// vertices passes them, and only passing far vertices are emitted.
type Hop = {
  readonly kind: 'out' | 'in' | 'both';
  readonly label: string;
  readonly gates: readonly ((v: Vertex) => boolean)[];
};

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max']);

/** A branch that is exactly one vertex hop with one label, then any vertex gates (item 3378), or `undefined`. */
const hopOf = (branch: Plan): Hop | undefined => {
  const [step, ...rest] = branch.steps;
  const gates = rest.map(vertexGateOf);

  if (
    !gates.every((g) => g !== undefined) ||
    (step?.kind !== 'out' && step?.kind !== 'in' && step?.kind !== 'both')
  ) {
    return undefined;
  }

  return step.labels.length === 1 ? { kind: step.kind, label: step.labels[0], gates } : undefined;
};

/** A branch's adjacency: the out table, the in table, or both (`both`), each over the hop's one label. */
type HopTables = { readonly out: SlotMemo | undefined; readonly inn: SlotMemo | undefined };

const tablesOf = (graph: Graph, hop: Hop): HopTables => ({
  out: hop.kind === 'in' ? undefined : chainCsrFor(graph, true, [hop.label]).memo,
  inn: hop.kind === 'out' ? undefined : chainCsrFor(graph, false, [hop.label]).memo,
});

/**
 * Adds one to each far slot `slot` emits through `t` that passes `pass` (every one, when `pass` is `undefined`);
 * `false` (nothing added) when none does.
 */
const scatter = (
  t: HopTables,
  slot: number,
  w: Float64Array,
  pass: Uint8Array | undefined,
): boolean => {
  const nOut = t.out?.len[slot] ?? 0;
  const nIn = t.inn?.len[slot] ?? 0;

  if (nOut + nIn === 0) {
    return false;
  }

  // Item 3584: one call per side, not `for (const [m, n] of [[t.out, nOut], [t.inn, nIn]])`, which built three arrays
  // per call (census BE13 `coalesce(out().has(k,1), in()).count()`: 1.16M per run). `||` would short-circuit the in side.
  const fromOut = scatterSide(t.out, nOut, slot, w, pass);
  const fromIn = scatterSide(t.inn, nIn, slot, w, pass);

  return fromOut || fromIn;
};

/** One side of `scatter`: bump each passing far slot of `slot`'s run in `m`; did any pass? */
const scatterSide = (
  m: HopTables['out'],
  n: number,
  slot: number,
  w: Float64Array,
  pass: Uint8Array | undefined,
): boolean => {
  if (m === undefined) {
    return false;
  }

  let added = false;

  for (let k = m.off[slot], end = m.off[slot] + n; k < end; k += 1) {
    const far = m.flat[k];

    if (pass === undefined || pass[far] === 1) {
      w[far] += 1;
      added = true;
    }
  }

  return added;
};

/**
 * For each start (the head label, then item 3389's start gates), the FIRST arm that emits anything adds its emitted far
 * slots to `w`, as `coalesce` does.
 */
const scatterStarts = (
  vtx: readonly Vertex[],
  label: string | undefined,
  startTest: ((v: Vertex) => boolean) | undefined,
  tables: readonly HopTables[],
  masks: readonly (Uint8Array | undefined)[],
  w: Float64Array,
): void => {
  for (let slot = 0; slot < vtx.length; slot += 1) {
    if (
      (label !== undefined && !vtx[slot].labelSet.has(label)) ||
      (startTest !== undefined && !startTest(vtx[slot]))
    ) {
      continue;
    }

    for (let a = 0; a < tables.length; a += 1) {
      if (scatter(tables[a], slot, w, masks[a])) {
        break;
      }
    }
  }
};

export const coalesceHopReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  // Item 3389: vertex GATES on the starts (item 3377's `startGatesOf`, declining an index-seekable one).
  // `hasLabel(Q).has(k, lt(50)).coalesce(out(E), in(E)).values(n).max()` read 49 ms at 200,000 vertices / fanout 8,
  // against the ungated 16.
  const start = head === undefined ? undefined : startGatesOf(plan, head.next, graph);
  const from = start?.from ?? 0;
  const [branchStep, read, reducer]: readonly (Step | undefined)[] =
    start === undefined ? [] : steps.slice(from);
  // Item 3378: a bare `count()` tail too, the total of the emitted multiplicities.
  // `coalesce(out().has(k, 3), in()).count()` read 338 ms at 200,000 vertices / fanout 8.
  const counted = steps.length === from + 2 && read?.kind === 'count' && bare(read);
  const last = counted ? read : reducer;

  if (
    head === undefined ||
    start === undefined ||
    branchStep?.kind !== 'coalesce' ||
    last === undefined ||
    !bare(last) ||
    (!counted &&
      (steps.length !== from + 3 ||
        read?.kind !== 'values' ||
        read.keys.length !== 1 ||
        !REDUCERS.has(last.kind)))
  ) {
    return undefined;
  }

  const hops = branchStep.plans.map(hopOf);

  // Item 3378: `coalesce()` with no arms emits nothing; the generic path answers it (the count tail reached it first).
  if (hops.length === 0 || hops.some((h) => h === undefined)) {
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
  // Item 3378: each gated arm's far-vertex test as one mask over the shared slots.
  const masks = (hops as Hop[]).map(({ gates }) => {
    if (gates.length === 0) {
      return undefined;
    }

    const pass = new Uint8Array(vtx.length);

    for (let slot = 0; slot < vtx.length; slot += 1) {
      pass[slot] = allPass(gates, vtx[slot]) ? 1 : 0;
    }

    return pass;
  });

  scatterStarts(vtx, head.label, start.startTest, tables, masks, w);

  if (counted) {
    let total = 0;

    for (let slot = 0; slot < vtx.length; slot += 1) {
      total += w[slot];
    }

    return [total];
  }

  return fold(vtx, w, (read as Step & { keys: string[] }).keys[0], last.kind as Reducer);
};
