/**
 * Item 2990: `V()[.hasLabel(L)].coalesce(<hops>, <hops>, …).count()` — per start, `coalesce` emits the traversers of
 * its FIRST branch that emits anything, so the count is Σ over starts of the first branch's walk count that is
 * non-zero. Each branch's per-vertex walk count is a backward recurrence over its hops on the cached chain tables
 * (`g_k = 1`, `g_{i-1}(v) = Σ_{v →_i x} g_i(x)`), so the whole answer is O(branches · hops · |E|) with no traverser.
 * `coalesce(out.out, in).count()` from a third of 50,000 vertices was 70 ms on the generic pipeline.
 *
 * Branches are plain vertex hops (`out` / `in` / `both`, labels only). A hop naming other than ONE type declines when
 * any edge carries two types (item 2987's rule): summing type buckets would meet such an edge once per type.
 */
import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { bare, headOf } from '../aggregate/walk-count-reduce.js';
import { chainCsrFor } from '../routes/count-shortcut.js';

type Hop = Extract<Step, { kind: 'out' | 'in' | 'both' }>;

/** A branch that is one or more bare vertex hops, or `undefined`. */
const hopsOf = (branch: Plan): readonly Hop[] | undefined => {
  const hops: Hop[] = [];

  for (const step of branch.steps) {
    if (
      (step.kind !== 'out' && step.kind !== 'in' && step.kind !== 'both') ||
      !bare(step, ['labels'])
    ) {
      return undefined;
    }

    hops.push(step);
  }

  return hops.length === 0 ? undefined : hops;
};

/** Per slot, the number of walks of `hops` LEAVING that vertex. */
const walksLeaving = (graph: Graph, hops: readonly Hop[], n: number): Float64Array => {
  let g = new Float64Array(n).fill(1);

  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i];
    const next = new Float64Array(n);
    const directions = hop.kind === 'both' ? [true, false] : [hop.kind === 'out'];

    for (const forward of directions) {
      const { flat, off, len } = chainCsrFor(graph, forward, hop.labels).memo;

      for (let v = 0; v < n; v += 1) {
        let acc = 0;

        for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
          acc += g[flat[j]];
        }

        next[v] += acc;
      }
    }

    g = next;
  }

  return g;
};

export const coalesceHopCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);

  if (head === undefined || steps.length !== head.next + 2) {
    return undefined;
  }

  const coalesce = steps[head.next];
  const tail = steps[head.next + 1];

  if (coalesce.kind !== 'coalesce' || tail.kind !== 'count' || tail.scope === 'local') {
    return undefined;
  }

  const branches = coalesce.plans.map(hopsOf);

  if (
    branches.length === 0 ||
    branches.some((b) => b === undefined) ||
    (graph.multiTypeEdgeCount !== 0 && branches.some((b) => b!.some((h) => h.labels.length !== 1)))
  ) {
    return undefined;
  }

  const { vtx } = chainCsrFor(graph, true, branches[0]![0].labels);
  const n = vtx.length;
  const counts = branches.map((b) => walksLeaving(graph, b!, n));
  const { label } = head;
  let total = 0;

  for (let v = 0; v < n; v += 1) {
    if (label !== undefined && !vtx[v].labelSet.has(label)) {
      continue;
    }

    for (const c of counts) {
      if (c[v] !== 0) {
        total += c[v];
        break;
      }
    }
  }

  return [total];
};
