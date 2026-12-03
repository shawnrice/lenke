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

/** The tables of one hop kind: `both` reads the out table then the in table. */
const tablesOf = (graph: Graph, hop: HopStep): readonly Csr[] =>
  hop.kind === 'both'
    ? [chainCsrFor(graph, true, hop.labels).memo, chainCsrFor(graph, false, hop.labels).memo]
    : [chainCsrFor(graph, hop.kind === 'out', hop.labels).memo];

/**
 * `V()[.hasLabel(L)].as(t).<hop>.<hop>.where(neq(t) | eq(t)).count()` WITHOUT WALKING (item 2960): the
 * friends-of-friends-but-not-me count. 249 ms through the generic pipeline, which carried a tag per traverser to
 * compare each far vertex with its start.
 *
 * A two-hop walk from `s` RETURNS to `s` exactly when its second hop leads back, so per start:
 * `closed(s) = Σ over first-hop neighbours x (with multiplicity) of #(second-hop edges x -> s)`, and
 * `neq` counts `W2(s) - closed(s)` while `eq` counts `closed(s)`. `W2(s)` is `Σ_x deg2(x)`. Each hop's tables are
 * read once per start; a `both` hop reads two (a self-loop in both, so twice, as `both()` emits it).
 *
 * Admitted: a bare `V()`, an optional single-label `hasLabel`, one `as` tag, EXACTLY two hops (any of
 * `out` / `in` / `both`, each its own labels), a `where` comparing the current vertex to that tag with `eq` / `neq`,
 * and a global `count()`. The multi-type guard (item 2951): a hop naming other than one label on a graph with any
 * multi-type edge declines. EXPORTED for its gate test: a route choice is answer-equivalent.
 */
export const taggedNeqCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const shape = shapeOf(plan);

  if (shape === undefined) {
    return undefined;
  }

  const { label, hops, op } = shape;

  if (graph.multiTypeEdgeCount !== 0 && hops.some((h) => h.labels.length !== 1)) {
    return undefined;
  }

  const [first, second] = hops.map((h) => tablesOf(graph, h));
  const { vtx } = chainCsrFor(graph, true, hops[0].labels);
  const n = vtx.length;
  // deg2(x): how many second hops leave x.
  const deg2 = new Float64Array(n);

  for (const { len } of second) {
    for (let v = 0; v < n; v += 1) {
      deg2[v] += len[v];
    }
  }

  let total = 0;

  for (let s = 0; s < n; s += 1) {
    if (label !== undefined && !vtx[s].labels.has(label)) {
      continue;
    }

    for (const { flat, off, len } of first) {
      for (let j = off[s], end = off[s] + len[s]; j < end; j += 1) {
        const x = flat[j];
        const back = edgesBack(second, x, s);

        total += op === 'eq' ? back : deg2[x] - back;
      }
    }
  }

  return [total];
};

/** How many of `x`'s second-hop edges lead to `s`: the walks `s -> x -> s` through this `x`. */
const edgesBack = (second: readonly Csr[], x: number, s: number): number => {
  let back = 0;

  for (const { flat, off, len } of second) {
    for (let m = off[x], stop = off[x] + len[x]; m < stop; m += 1) {
      if (flat[m] === s) {
        back += 1;
      }
    }
  }

  return back;
};

const shapeOf = (
  plan: Plan,
): { label: string | undefined; hops: readonly HopStep[]; op: 'eq' | 'neq' } | undefined => {
  const { steps } = plan;

  if (steps[0]?.kind !== 'V' || !bare(steps[0])) {
    return undefined;
  }

  let i = 1;
  let label: string | undefined;
  const maybeLabel = steps[i];

  if (maybeLabel?.kind === 'hasLabel') {
    if (maybeLabel.labels.length !== 1) {
      return undefined;
    }

    [label] = maybeLabel.labels;
    i += 1;
  }

  const [tag, h1, h2, where, terminal, ...rest] = steps.slice(i);
  const isHop = (s: Step | undefined): s is HopStep =>
    (s?.kind === 'out' || s?.kind === 'in' || s?.kind === 'both') && bare(s, ['labels']);

  if (
    tag?.kind !== 'as' ||
    !isHop(h1) ||
    !isHop(h2) ||
    where?.kind !== 'where' ||
    !('pred' in where) ||
    'startKey' in where ||
    (where.pred.op !== 'eq' && where.pred.op !== 'neq') ||
    where.pred.value !== tag.label ||
    terminal?.kind !== 'count' ||
    terminal.scope === 'local' ||
    rest.length > 0
  ) {
    return undefined;
  }

  return { label, hops: [h1, h2], op: where.pred.op };
};
