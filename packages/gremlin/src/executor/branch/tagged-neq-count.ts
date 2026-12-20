import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { type Reducer, fold } from '../aggregate/walk-count-reduce.js';
import { groupKey, tallyWeightedGroupCount } from '../projection.js';
import { chainCsrFor } from '../routes/count-shortcut.js';
import { NO_VALUE } from '../runtime.js';

type HopStep = Extract<Step, { kind: 'out' | 'in' | 'both' }>;
type Csr = { flat: ArrayLike<number>; off: ArrayLike<number>; len: ArrayLike<number> };

/**
 * What follows the `where` (item 2962): a bare `count()` (items 2960-2961), or a TAIL over the far vertices —
 * `dedup().count()`, or `[dedup().]values(k).<sum|mean|min|max>()`.
 */
type Tail =
  | { readonly kind: 'count' }
  | { readonly kind: 'distinctCount' }
  /** Item 2966: `[dedup().]groupCount().by(k)` over the far vertices. */
  | { readonly kind: 'groupCount'; readonly key: string; readonly distinct: boolean }
  | {
      readonly kind: 'reduce';
      readonly key: string;
      readonly reducer: Reducer;
      readonly distinct: boolean;
    };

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

  const { label, hops, op, tail } = shape;

  if (graph.multiTypeEdgeCount !== 0 && hops.some((h) => h.labels.length !== 1)) {
    return undefined;
  }

  const tables = hops.map((h) => tablesOf(graph, h));
  const { vtx } = chainCsrFor(graph, true, hops[0].labels);
  const n = vtx.length;
  const k = hops.length;
  const isStart = (v: number): boolean => label === undefined || vtx[v].labelSet.has(label);

  if (tail.kind !== 'count') {
    return farTail(tables, vtx, label, op, tail);
  }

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

/** The k-walks INTO each vertex from the starts: a forward sweep over every hop's tables. */
const forwardWalks = (
  tables: readonly (readonly Csr[])[],
  n: number,
  isStart: (v: number) => boolean,
): Float64Array => {
  let p = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    p[v] = isStart(v) ? 1 : 0;
  }

  for (const hop of tables) {
    const next = new Float64Array(n);

    for (const { flat, off, len } of hop) {
      for (let v = 0; v < n; v += 1) {
        const w = p[v];

        for (let j = off[v], end = off[v] + len[v]; w !== 0 && j < end; j += 1) {
          next[flat[j]] += w;
        }
      }
    }

    p = next;
  }

  return p;
};

/**
 * THE FAR-VERTEX TAILS (item 2962): `…where(neq(t) | eq(t))` then `dedup().count()` or `[dedup().]values(k).<reducer>()`.
 * A far vertex `z` is reached by `C(z)` traversers that pass the `where`:
 *
 * - `neq`: every k-walk INTO `z` from a start (a forward sweep), less the closed walks at `z` when `z` is itself a
 *   start (those are exactly the walks whose far end equals their tag);
 * - `eq`: the closed walks at `z`, and only for a start.
 *
 * `dedup()` keeps each `z` with `C(z) > 0` once. The fold is item 2951's (`fold`), so `sum` / `mean` keep item
 * 2948's exactness gate and `min` / `max` refuse `-0`.
 */
const farTail = (
  tables: readonly (readonly Csr[])[],
  vtx: readonly { labelSet: ReadonlySet<string>; properties: Readonly<Record<string, unknown>> }[],
  label: string | undefined,
  op: 'eq' | 'neq',
  tail: Exclude<Tail, { kind: 'count' }>,
): unknown[] | undefined => {
  const n = vtx.length;
  const isStart = (v: number): boolean => label === undefined || vtx[v].labelSet.has(label);
  const c = new Float64Array(n);

  if (op === 'neq') {
    c.set(forwardWalks(tables, n, isStart));
  }

  for (let z = 0; z < n; z += 1) {
    if (isStart(z)) {
      const closed = closedWalks(tables, z, z, 0);

      c[z] = op === 'neq' ? c[z] - closed : closed;
    }
  }

  if (tail.kind === 'distinctCount' || tail.distinct) {
    for (let z = 0; z < n; z += 1) {
      c[z] = c[z] === 0 ? 0 : 1;
    }
  }

  if (tail.kind === 'distinctCount') {
    let distinct = 0;

    for (let z = 0; z < n; z += 1) {
      distinct += c[z];
    }

    return [distinct];
  }

  if (tail.kind === 'groupCount') {
    return [orderedGroupCount(tables, vtx, label, op, c, tail.key)];
  }

  return fold(vtx, c, tail.key, tail.reducer);
};

/**
 * `groupCount().by(k)` over the far vertices with their weights `c` (item 2966), keyed in the GENERIC pipeline's
 * first-seen order. The walk-count rungs reproduce that order (items 2943, 2947), and a groupCount's Map shows it.
 *
 * The weights give every key's total; only the ORDER needs a walk. A depth-first enumeration in the pipeline's own
 * order (starts by id, each hop's tables in order, out before in for `both`) records the first far vertex that
 * passes the `where` for each key, and STOPS once every key with a positive total has been seen — with tens of keys
 * that is a few walks, not all of them. Item 2947's revisit skip does not apply: whether a far vertex passes
 * depends on its start. The tally (`tallyWeightedGroupCount`, groupCount's own rules) is fed those first vertices
 * first and every other weighted vertex after, so insertion fixes the order and the totals are exact.
 */
const orderedGroupCount = (
  tables: readonly (readonly Csr[])[],
  vtx: readonly { labelSet: ReadonlySet<string>; properties: Readonly<Record<string, unknown>> }[],
  label: string | undefined,
  op: 'eq' | 'neq',
  c: Float64Array,
  key: string,
): Map<unknown, number> => {
  const n = vtx.length;
  const keyOf = (z: number): unknown => {
    const bag = vtx[z].properties;

    return Object.hasOwn(bag, key) ? bag[key] : NO_VALUE;
  };
  const wanted = new Set<unknown>();

  for (let z = 0; z < n; z += 1) {
    const k = c[z] > 0 ? keyOf(z) : NO_VALUE;

    if (k !== NO_VALUE) {
      wanted.add(groupKey(k));
    }
  }

  const seen = new Set<unknown>();
  const first: number[] = [];
  const k = tables.length;
  // Returns true once every wanted key has been seen, which unwinds the whole enumeration.
  const visit = (v: number, depth: number, s: number): boolean => {
    if (depth === k) {
      const kz = (op === 'neq' ? v !== s : v === s) ? keyOf(v) : NO_VALUE;
      const gk = kz === NO_VALUE ? NO_VALUE : groupKey(kz);

      if (gk !== NO_VALUE && !seen.has(gk)) {
        seen.add(gk);
        first.push(v);
      }

      return seen.size === wanted.size;
    }

    for (const { flat, off, len } of tables[depth]) {
      for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
        if (visit(flat[j], depth + 1, s)) {
          return true;
        }
      }
    }

    return false;
  };

  for (let s = 0; s < n && seen.size < wanted.size; s += 1) {
    if (label === undefined || vtx[s].labelSet.has(label)) {
      visit(s, 0, s);
    }
  }

  const firstSet = new Set(first);
  const pairs = function* (): Iterable<readonly [unknown, number]> {
    for (const z of first) {
      yield [keyOf(z), c[z]];
    }

    for (let z = 0; z < n; z += 1) {
      if (!firstSet.has(z) && c[z] > 0) {
        yield [keyOf(z), c[z]];
      }
    }
  };

  return tallyWeightedGroupCount(pairs());
};

/** Item 2960's two-hop count: per start, `deg2(x)` per first-hop neighbour `x`, less the edges back from `x`. */
const twoHopCount = (
  first: readonly Csr[],
  second: readonly Csr[],
  vtx: readonly { labelSet: ReadonlySet<string> }[],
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
    if (label !== undefined && !vtx[s].labelSet.has(label)) {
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

const isGlobalCount = (x: Step | undefined): boolean => x?.kind === 'count' && x.scope !== 'local';

/** The key of a `groupCount` keyed by ONE property (a `by(key)` modulator or the legacy `by` config). */
const groupCountKeyOf = (step: Step): string | undefined => {
  if (step.kind !== 'groupCount') {
    return undefined;
  }

  const bys = step.bys ?? [];
  const [by] = bys;

  if (bys.length === 1 && by.kind === 'key' && step.by === undefined) {
    return by.key;
  }

  return bys.length === 0 && typeof step.by === 'string' ? step.by : undefined;
};

/** The steps after the `where`, parsed (item 2962). */
const tailOf = (steps: readonly Step[]): Tail | undefined => {
  const distinct = steps[0]?.kind === 'dedupe' && bare(steps[0]);
  const rest = distinct ? steps.slice(1) : steps;

  if (rest.length === 1 && isGlobalCount(rest[0])) {
    return distinct ? { kind: 'distinctCount' } : { kind: 'count' };
  }

  const groupKeyName = rest.length === 1 ? groupCountKeyOf(rest[0]) : undefined;

  if (groupKeyName !== undefined) {
    return { kind: 'groupCount', key: groupKeyName, distinct };
  }

  const [values, reduce, ...more] = rest;

  if (
    more.length > 0 ||
    values?.kind !== 'values' ||
    values.keys.length !== 1 ||
    (reduce?.kind !== 'sum' &&
      reduce?.kind !== 'mean' &&
      reduce?.kind !== 'min' &&
      reduce?.kind !== 'max') ||
    reduce.scope === 'local'
  ) {
    return undefined;
  }

  return { kind: 'reduce', key: values.keys[0], reducer: reduce.kind, distinct };
};

const shapeOf = (
  plan: Plan,
):
  | { label: string | undefined; hops: readonly HopStep[]; op: 'eq' | 'neq'; tail: Tail }
  | undefined => {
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
  const [where, ...after] = steps.slice(i + 1 + hops.length);
  const tail = tailOf(after);

  if (
    tag?.kind !== 'as' ||
    // Item 3176: ONE hop under a `count()` tail too — the general recurrence below covers it (`f[0](s)` is the degree,
    // `closedWalks` at depth 0 the self-loops); the other tails (`farTail`) stay at two hops and up.
    hops.length < (tail?.kind === 'count' ? 1 : 2) ||
    hops.length > 4 ||
    where?.kind !== 'where' ||
    !('pred' in where) ||
    'startKey' in where ||
    (where.pred.op !== 'eq' && where.pred.op !== 'neq') ||
    where.pred.value !== tag.label ||
    tail === undefined
  ) {
    return undefined;
  }

  return { label, hops, op: where.pred.op, tail };
};
