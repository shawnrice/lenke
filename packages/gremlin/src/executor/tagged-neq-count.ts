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
 * friends-of-friends-but-not-me count. Item 2961: two to FOUR hops; a closed walk is then enumerated over the first
 * `k-1` hops and the last hop's edges back to the start are counted (`closedWalks`). 249 ms through the generic pipeline, which carried a tag per traverser to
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

  const tables = hops.map((h) => tablesOf(graph, h));
  const { vtx } = chainCsrFor(graph, true, hops[0].labels);
  const n = vtx.length;
  const k = hops.length;
  const isStart = (v: number): boolean => label === undefined || vtx[v].labels.has(label);

  // TWO hops keep item 2960's direct loop: the general recurrence below measured 1.8 -> 4.2 ms on it (item 2961).
  if (k === 2) {
    return [twoHopCount(tables[0], tables[1], vtx, label, op)];
  }

  // f[h](v): the walks of hops h..k-1 from v (the suffix recurrence). f[0](s) is every k-walk from s.
  const f: Float64Array[] = Array.from({ length: k + 1 }, () => new Float64Array(n));

  f[k].fill(1);

  for (let h = k - 1; h >= 0; h -= 1) {
    for (const { flat, off, len } of tables[h]) {
      for (let v = 0; v < n; v += 1) {
        let acc = 0;

        for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
          acc += f[h + 1][flat[j]];
        }

        f[h][v] += acc;
      }
    }
  }

  let total = 0;

  for (let s = 0; s < n; s += 1) {
    if (!isStart(s)) {
      continue;
    }

    const closed = closedWalks(tables, s, s, 0);

    total += op === 'eq' ? closed : f[0][s] - closed;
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

/** Item 2960's two-hop count: per start, `deg2(x)` per first-hop neighbour `x`, less the edges back from `x`. */
const twoHopCount = (
  first: readonly Csr[],
  second: readonly Csr[],
  vtx: readonly { labels: ReadonlySet<string> }[],
  label: string | undefined,
  op: 'eq' | 'neq',
): number => {
  const n = vtx.length;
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

  return total;
};

/**
 * The walks of hops `h..k-1` from `v` that END at `s`: a depth-first enumeration of every hop but the last, then
 * a count of the last hop's edges back to `s` (item 2961 generalized item 2960's two-hop `edgesBack`).
 */
const closedWalks = (
  tables: readonly (readonly Csr[])[],
  v: number,
  s: number,
  h: number,
): number => {
  let back = 0;

  for (const { flat, off, len } of tables[h]) {
    for (let m = off[v], stop = off[v] + len[v]; m < stop; m += 1) {
      if (h === tables.length - 1) {
        back += flat[m] === s ? 1 : 0;
      } else {
        back += closedWalks(tables, flat[m], s, h + 1);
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

  const isHop = (s: Step | undefined): s is HopStep =>
    (s?.kind === 'out' || s?.kind === 'in' || s?.kind === 'both') && bare(s, ['labels']);
  const tag = steps[i];
  const hops: HopStep[] = [];

  for (let h = i + 1; isHop(steps[h]); h += 1) {
    hops.push(steps[h] as HopStep);
  }

  // TWO TO FOUR hops (item 2961 lifted item 2960's two): the closed-walk enumeration costs d^(k-1) per start, the
  // generic pipeline d^k plus a traverser per row, so the bound is only there to keep the recursion shallow.
  const [where, terminal, ...rest] = steps.slice(i + 1 + hops.length);

  if (
    tag?.kind !== 'as' ||
    hops.length < 2 ||
    hops.length > 4 ||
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

  return { label, hops, op: where.pred.op };
};
