/**
 * Item 3480: `V()[.hasLabel(L)][<start gates>].optional(<two or more vertex hops>).values(k).<sum|mean|min|max>()`, or a
 * `count()` tail, as a weighted fold. `optional` emits the chain's results when there are any, else the traverser
 * itself, so each vertex stands for the number of times it is EMITTED:
 *
 * - a start with at least one chain walk contributes its walk endpoints, each once per walk (a forward propagation of
 *   that start's 1 through the hops);
 * - a start with none contributes ITSELF, once.
 *
 * The walk count per start (`C(s)`) is a backward recurrence over the same tables. `walkCountReduce`'s exact `fold`
 * then answers, or declines what it cannot answer exactly (item 3122's argument), and the generic pipeline runs.
 * Census AW7 `hasLabel(Q).has(k, lt(20)).optional(out().out()).values(n).sum()` read 268 ms, ungated 1,480, and
 * `V().optional(out().out()).values(n).sum()` 1,104: item 1887's chain walk EMITS every row (~12.8M here) and sums
 * them.
 *
 * DISJOINT FROM items 3133 / 3344's `optionalChainReduce` (`edge-filtered-chain-count.ts`), which folds hop chains
 * containing an `optional(<ONE hop>)` and refuses a two-step body (its own oracle relies on that refusal). This module
 * takes exactly that refused body: two or more hops inside the `optional`.
 *
 * Each hop: `out` / `in` / `both` with ONE label and nothing else. `both` reads the out and the in table, so a self-loop
 * counts twice, as `both()` emits it (item 3122's `scatter`).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { startGatesOf } from '../aggregate/element-group-count.js';
import type { Reducer } from '../aggregate/walk-count-reduce.js';
import { bare, fold, headOf } from '../aggregate/walk-count-reduce.js';
import { chainCsrFor, chainCsrWarm } from '../routes/count-shortcut.js';
import type { SlotMemo } from '../routes/count-shortcut.js';

type Hop = { readonly kind: 'out' | 'in' | 'both'; readonly label: string };
type Tables = { readonly out: SlotMemo | undefined; readonly inn: SlotMemo | undefined };

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max']);

/** The optional's sub-plan as two or more single-label vertex hops, or `undefined`. */
const chainOf = (plan: Plan): readonly Hop[] | undefined => {
  if (plan.steps.length < 2) {
    return undefined;
  }

  const hops: Hop[] = [];

  for (const step of plan.steps) {
    if (
      (step.kind !== 'out' && step.kind !== 'in' && step.kind !== 'both') ||
      !bare(step, ['labels']) ||
      step.labels.length !== 1
    ) {
      return undefined;
    }

    hops.push({ kind: step.kind, label: step.labels[0] });
  }

  return hops;
};

/*
 * Item 3617: the far-slot reads as two closure-free helpers. `eachFar(t, slot, (far) => …)` built, PER SLOT, a callback
 * capturing the slot's accumulator (a function and its scope) and a `[t.out, t.inn]` array iterated with `for…of`
 * (census AW7 `hasLabel(Q).has(k, lt(20)).optional(out().out()).values(n).sum()`: 1.81M objects a run, 800k of them
 * scopes). Same tables, same order (out then in, `both`'s order), so the same sums.
 */
type Memo = Tables['out'];

/** The sum of `walks[far]` over a memo's far slots for `slot`. */
const memoSum = (m: Memo, slot: number, walks: Float64Array): number => {
  if (m === undefined) {
    return 0;
  }

  let c = 0;

  for (let k = m.off[slot], end = m.off[slot] + m.len[slot]; k < end; k += 1) {
    c += walks[m.flat[k]];
  }

  return c;
};

/** Adds `c` to `next[far]` over a memo's far slots for `slot`. */
const memoSpread = (m: Memo, slot: number, c: number, next: Float64Array): void => {
  if (m === undefined) {
    return;
  }

  for (let k = m.off[slot], end = m.off[slot] + m.len[slot]; k < end; k += 1) {
    next[m.flat[k]] += c;
  }
};

/** Σ `walks[far]` over every far slot `slot` reaches through `t`, out table then in table (`both`'s order). */
const sumFar = (t: Tables, slot: number, walks: Float64Array): number =>
  memoSum(t.out, slot, walks) + memoSum(t.inn, slot, walks);

/** `next[far] += c` for every far slot `slot` reaches through `t`, out table then in table. */
const spreadFar = (t: Tables, slot: number, c: number, next: Float64Array): void => {
  memoSpread(t.out, slot, c, next);
  memoSpread(t.inn, slot, c, next);
};

/** The tables a set of hops reads, each asked once; `undefined` while any is cold (item 3141's second-ask policy). */
const warmTables = (graph: Graph, hops: readonly Hop[]): Tables[] | undefined => {
  const warm = hops.flatMap((h) => [
    h.kind === 'in' || chainCsrWarm(graph, true, [h.label]),
    h.kind === 'out' || chainCsrWarm(graph, false, [h.label]),
  ]);

  if (warm.includes(false)) {
    return undefined;
  }

  return hops.map((h) => ({
    out: h.kind === 'in' ? undefined : chainCsrFor(graph, true, [h.label]).memo,
    inn: h.kind === 'out' ? undefined : chainCsrFor(graph, false, [h.label]).memo,
  }));
};

/** Per slot, how many times `optional(<chain>)` emits it over the passing starts. */
const emitted = (
  vtx: readonly Vertex[],
  tables: readonly Tables[],
  isStart: (v: Vertex) => boolean,
): Float64Array => {
  const n = vtx.length;
  // C(s): the number of chain walks from s, from the LAST hop backward.
  let walks = new Float64Array(n).fill(1);

  for (let i = tables.length - 1; i >= 0; i -= 1) {
    const next = new Float64Array(n);

    for (let slot = 0; slot < n; slot += 1) {
      next[slot] = sumFar(tables[i], slot, walks);
    }

    walks = next;
  }

  const w = new Float64Array(n);
  let wave = new Float64Array(n);

  for (let slot = 0; slot < n; slot += 1) {
    if (isStart(vtx[slot])) {
      if (walks[slot] > 0) {
        wave[slot] = 1;
      } else {
        w[slot] += 1;
      }
    }
  }

  for (const t of tables) {
    const next = new Float64Array(n);

    for (let slot = 0; slot < n; slot += 1) {
      const c = wave[slot];

      if (c !== 0) {
        spreadFar(t, slot, c, next);
      }
    }

    wave = next;
  }

  for (let slot = 0; slot < n; slot += 1) {
    w[slot] += wave[slot];
  }

  return w;
};

export const optionalMultiHopReduce = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const start = head === undefined ? undefined : startGatesOf(plan, head.next, graph);
  const from = start?.from ?? 0;
  const [wrapper, read, reducer]: readonly (Step | undefined)[] =
    start === undefined ? [] : steps.slice(from);
  const counted = steps.length === from + 2 && read?.kind === 'count' && bare(read);
  const last = counted ? read : reducer;
  const hops = wrapper?.kind === 'optional' ? chainOf(wrapper.plan) : undefined;

  if (
    head === undefined ||
    start === undefined ||
    hops === undefined ||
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

  const tables = warmTables(graph, hops);

  if (tables === undefined) {
    return undefined;
  }

  // Every table numbers slots by the same vertex order (`chainCsrFor`), so any one's `vtx` names them.
  const { vtx } = chainCsrFor(graph, hops[0].kind !== 'in', [hops[0].label]);
  const { label } = head;
  const { startTest } = start;
  const w = emitted(
    vtx,
    tables,
    (v) =>
      (label === undefined || v.labelSet.has(label)) && (startTest === undefined || startTest(v)),
  );

  if (counted) {
    let total = 0;

    for (let slot = 0; slot < vtx.length; slot += 1) {
      total += w[slot];
    }

    return [total];
  }

  return fold(vtx, w, (read as Extract<Step, { kind: 'values' }>).keys[0], last.kind as Reducer);
};
