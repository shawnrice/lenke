/**
 * Item 3687: `V().<hop T>.as(a).<hop U>.select(a)[.values(k)]` — a tag on the MIDDLE vertex, read back after one more
 * hop — without a traverser per walk.
 *
 * WHAT IT EMITS. Each walk `v -T-> a -U-> w` emits `a` (or `a`'s `k`), so the generic pipeline emits every `a` the
 * first hop reaches, once per `U`-edge out of `a`, CONSECUTIVELY: the second hop expands one traverser at a time. That
 * is `a` repeated `deg_U(a)` times, in the first hop's walk order. The generic drained form read 4,350 ms at 200,000
 * vertices / fanout 8 (12.8M rows, ~14M objects: a tag map and a traverser per walk) against a hand loop's ~640 over
 * the IDENTICAL sequence.
 *
 * WHY IT RIDES DESPITE PATH TRACKING. `select(a)` reads a tag, so the plan tracks a path, and every fused rung guarded
 * on `tracksPath` declines it. Like item 1912's tagged hops, this rung claims the WHOLE plan: nothing after the read
 * can observe a path, and the one tag is read only by the `select`.
 *
 * ADMITTED, NARROWLY:
 *
 * - a bare `V()` (no ids, no gate: a label-seeded start may walk a label bucket's order, which this does not reproduce);
 * - two `out` / `in` hops of exactly ONE label each, so a hop's edges are that type's bucket in its own order and
 *   `deg_U(a)` is that bucket's size (a two-type edge sits once in each bucket, as the generic hop reads it);
 * - one `as(a)` between them, read by a bare `select(a)` (no `by`, no `pop: 'all'`);
 * - optionally one `values(k)`, which drops an `a` without `k`, as `values` does.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import type { HopWalk } from '../traverse/hop-values.js';

type Hop = { readonly forward: boolean; readonly type: string };

const hopOf = (step: Step | undefined): Hop | undefined =>
  (step?.kind === 'out' || step?.kind === 'in') &&
  bare(step, ['labels']) &&
  step.labels.length === 1
    ? { forward: step.kind === 'out', type: step.labels[0] }
    : undefined;

const bucketOf = (v: Vertex, hop: Hop) => (hop.forward ? v.adjFrom : v.adjTo)?.get(hop.type);

/*
 * The drain's visitors, ONE per module, reading state set per drain: `forEach` calls synchronously and returns before
 * the next start, so nothing outlives a drain. A closure per start (`bucketOf(v)?.forEach((e) => …)`) measured ~2x the
 * hand loop's floor.
 */
let drainOut: unknown[] = [];
let drainFirst: Hop = { forward: true, type: '' };
let drainSecond: Hop = { forward: true, type: '' };
let drainKey: string | undefined;

const drainEdge = (e: { readonly from: Vertex; readonly to: Vertex }): void => {
  const a = drainFirst.forward ? e.to : e.from;
  const times = bucketOf(a, drainSecond)?.size ?? 0;

  if (times === 0) {
    return;
  }

  let value: unknown = a;

  if (drainKey !== undefined) {
    const props = a.properties;

    if (!(drainKey in props)) {
      return;
    }

    value = props[drainKey];
  }

  for (let i = 0; i < times; i += 1) {
    drainOut.push(value);
  }
};

const drainStart = (v: Vertex): void => {
  bucketOf(v, drainFirst)?.forEach(drainEdge);
};

/** Item 3692: every vertex in id order, or the one label's bucket in its own order (`V().hasLabel(L)`'s starts). */
const startsOf = (
  graph: Graph,
  label: string | undefined,
): ReadonlySet<Vertex> | ReadonlyMap<string, Vertex> =>
  label === undefined ? graph.verticesById : (graph.verticesByLabel.get(label) ?? EMPTY);

const EMPTY: ReadonlySet<Vertex> = new Set();

let midTagSelectRuns = 0;

export const midTagSelectRunsForTest = (): number => midTagSelectRuns;

export const midTagSelect = (plan: Plan, graph: Graph): HopWalk | undefined => {
  // Item 3692: an optional ONE-label `hasLabel(L)` after `V()`, whose starts are the label bucket in its own order.
  const gate = plan.steps[1]?.kind === 'hasLabel' ? plan.steps[1] : undefined;
  const label =
    gate !== undefined && bare(gate, ['labels']) && gate.labels.length === 1
      ? gate.labels[0]
      : undefined;
  const [source, h1, tag, h2, select, read, ...extra] =
    gate === undefined ? plan.steps : [plan.steps[0], ...plan.steps.slice(2)];
  const first = hopOf(h1);
  const second = hopOf(h2);

  if (
    source?.kind !== 'V' ||
    (gate !== undefined && label === undefined) ||
    !bare(source) ||
    first === undefined ||
    tag?.kind !== 'as' ||
    !bare(tag, ['label']) ||
    second === undefined ||
    select?.kind !== 'select' ||
    !bare(select, ['labels', 'pop']) ||
    select.pop === 'all' ||
    select.labels.length !== 1 ||
    select.labels[0] !== tag.label ||
    (read !== undefined &&
      (read.kind !== 'values' || read.keys.length !== 1 || !bare(read, ['keys']))) ||
    extra.length > 0
  ) {
    return undefined;
  }

  midTagSelectRuns += 1;

  const key = read === undefined ? undefined : read.keys[0];

  /** `a` (or its `k`), and how many times the second hop repeats it; `undefined` when `a` emits nothing. */
  const emitOf = (a: Vertex): { value: unknown; times: number } | undefined => {
    const times = bucketOf(a, second)?.size ?? 0;

    if (times === 0) {
      return undefined;
    }

    if (key === undefined) {
      return { value: a, times };
    }

    const props = a.properties;

    return key in props ? { value: props[key], times } : undefined;
  };

  return {
    *[Symbol.iterator]() {
      for (const v of startsOf(graph, label).values()) {
        const edges = bucketOf(v, first);

        if (edges === undefined) {
          continue;
        }

        for (const e of edges) {
          const emit = emitOf(first.forward ? e.to : e.from);

          if (emit !== undefined) {
            for (let i = 0; i < emit.times; i += 1) {
              yield emit.value;
            }
          }
        }
      }
    },
    drain() {
      const out: unknown[] = [];

      drainOut = out;
      drainFirst = first;
      drainSecond = second;
      drainKey = key;
      startsOf(graph, label).forEach(drainStart);
      drainOut = [];

      return out;
    },
  };
};
