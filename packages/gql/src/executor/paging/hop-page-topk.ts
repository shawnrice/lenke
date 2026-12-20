/**
 * Item 3307: a one-hop `RETURN <items> ORDER BY <items> [SKIP s] LIMIT k` where EVERY projected item is a sort key, as a
 * STREAMING top-k: each edge's item values go into one reused buffer and are compared against the window's worst, and a
 * row is allocated only when it enters the window. `hopProjection`'s ordered walk built a keyed row for every edge
 * (~800k at 200,000 vertices / fanout 8) before `boundedTopRows` kept k of them: `RETURN a.k AS x, b.n AS y ORDER BY x
 * DESC, y LIMIT 5` read 122-185 ms and `RETURN a.s || '-' || b.s AS p ORDER BY p LIMIT 3` 267.
 *
 * THE ORDER IS `boundedTopRows`'s: `compareSort` per sort column with its direction and nulls placement, ties broken by
 * ARRIVAL. Item 3307 also required every projected column to be a sort key, so tied rows were identical; item 3310
 * lifted that, because the CONTRACT already leaves it free (CLAUDE.md: an equal-key group under a sort is a MULTISET,
 * and which tied rows a LIMIT keeps is the walk's): the rung is deterministic, and its first-key ties are walked in
 * bucket order. A page may now carry non-key columns (`ORDER BY a.n DESC LIMIT 5` returning `b.n`).
 * Items 3307-3309 also PRUNE starts, so an item is not evaluated for every edge: a window is admitted only when no
 * projected item can fault (item 610's rule, `outputColumnSorts(…, false)`).
 * The rung is separate from `hopProjection`'s walk on purpose: that walk's closure size is load-bearing (items 119, 141,
 * 159, 1033). The window is a sorted array, so `skip + limit` is capped at 256.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, LabelExpr, PathPattern } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes, relTypeNames } from '../adjacency.js';
import { twoClauseReturn } from '../clause-shape.js';
import { compileExpr } from '../core.js';
import type { CClause, CompiledExpr, Params, Row } from '../core.js';
import { filterCannotFault, freePredicateVars } from '../expr-analysis.js';
import { plainNode, plainRel } from '../hop-sides.js';
import { outputColumnSorts } from '../ordered-rows.js';
import { asTruth } from '../scalars.js';
import { compareSort, propOf } from '../values.js';

const MAX_WINDOW = 256;

type Entry = { readonly vals: unknown[]; readonly seq: number };

/** One plain directed hop between two distinct named plain ends, the start label simple, no relationship variable. */
export type Hop = {
  readonly types: string[];
  readonly out: boolean;
  readonly label: LabelExpr | undefined;
  readonly variable: string | undefined;
};

const MAX_HOPS = 3;

/**
 * Item 3308: the pattern as 1-3 plain directed single-type hops from a plain start (a simple label or none), each node
 * plain but for its label, no relationship variable and no node named twice; `null` otherwise.
 */
export const chainOf = (pattern: PathPattern): Hop[] | null => {
  const { start } = pattern;

  if (
    pattern.pathVar !== undefined ||
    pattern.segments.length === 0 ||
    pattern.segments.length > MAX_HOPS ||
    !plainNode(start) ||
    start.variable === undefined ||
    (start.label !== undefined && start.label.kind !== 'label')
  ) {
    return null;
  }

  const names = new Set([start.variable]);
  const hops: Hop[] = [];

  for (const { rel, node } of pattern.segments) {
    const types = relTypeNames(rel.label);

    if (
      !plainRel(rel) ||
      !plainNode(node) ||
      rel.variable !== undefined ||
      (rel.direction !== 'out' && rel.direction !== 'in') ||
      types?.length !== 1 ||
      (node.variable !== undefined && names.has(node.variable))
    ) {
      return null;
    }

    if (node.variable !== undefined) {
      names.add(node.variable);
    }

    hops.push({ types, out: rel.direction === 'out', label: node.label, variable: node.variable });
  }

  return hops;
};

export const detectHopPageTopK = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  const shape = twoClauseReturn(clauses, compiled);
  const m = shape?.first;
  const [, ret] = clauses;

  if (
    shape === null ||
    m?.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    ret?.kind !== 'return'
  ) {
    return null;
  }

  const proj = shape.cret.projection;
  const [pattern] = m.patterns;
  const hops = chainOf(pattern);

  // Item 3313: the clause WHERE rides item 610's fault rule too. Pruned starts never evaluate it, and the general path
  // filters EVERY row before it sorts, so `WHERE b.n + 1 > 0` over a pruned string RAISES there; the rung returned a
  // page (since item 3308).
  if (
    proj.aggregating ||
    proj.distinct ||
    proj.star ||
    hops === null ||
    (m.where !== undefined && !filterCannotFault(m.where))
  ) {
    return null;
  }

  const names = proj.items.map((i) => i.name);
  // `false`, item 3310: pruned starts never evaluate their items, so a window is admitted only when no projected item
  // can FAULT (item 610's rule) — `true` claimed every row was evaluated, which pruning made untrue at item 3307.
  const plan = outputColumnSorts(ret, names, false);

  if (
    plan === null ||
    plan === undefined ||
    plan.page !== undefined ||
    plan.limit === undefined ||
    plan.limit === 0 ||
    plan.skip + plan.limit > MAX_WINDOW
  ) {
    return null;
  }

  const a = pattern.start.variable!;
  const sortAt = plan.sorts.map((s) => ({ ...s, at: names.indexOf(s.col) }));
  // Items reading only the START are evaluated once per start, and when the FIRST sort key is one, a start whose value
  // is strictly worse than a full window's worst cannot place a row and is skipped whole.
  const startOnly = ret.projection.items.map((i) =>
    [...freePredicateVars(i.expr)].every((n) => n === a),
  );
  const [first] = sortAt;

  // ONLY WHERE THE PRUNING APPLIES: the measured win is skipping whole starts. A page keyed first on a FAR (or both-end)
  // value walks every edge either way, and `hopProjection`'s level walk reads each far vertex once — so the rung
  // declines it (measured: a both-end concatenated key gained nothing, 245 against 268 ms; and two route tests pin the
  // far-keyed pages to the level walk).
  if (!startOnly[first.at]) {
    return null;
  }

  return topKRun({
    hops,
    a,
    name: pattern.start.label?.kind === 'label' ? pattern.start.label.name : undefined,
    // Item 3308: a clause WHERE filters ROWS; every row of a start still shares the start's first-key value, so the
    // pruning stays sound. Evaluated per row with every chain variable bound, as the general path's filter is.
    where: m.where === undefined ? undefined : compileExpr(m.where),
    fns: proj.items.map((i) => i.fn),
    // Item 3309: a start-only item that is a bare PROPERTY of the start is read directly (`propOf`), skipping the
    // compiled closure and the binding write for every start the pruning then discards.
    startKeys: ret.projection.items.map((i) =>
      i.expr.kind === 'prop' && i.expr.variable === a ? i.expr.key : undefined,
    ),
    startOnly,
    sortAt,
    names,
    cap: plan.skip + plan.limit,
    skip: plan.skip,
  });
};

const topKRun =
  (q: {
    readonly hops: readonly Hop[];
    readonly a: string;
    readonly name: string | undefined;
    readonly where: CompiledExpr | undefined;
    readonly fns: readonly CompiledExpr[];
    readonly startKeys: readonly (string | undefined)[];
    readonly startOnly: readonly boolean[];
    readonly sortAt: readonly { at: number; descending: boolean; nullsFirst?: boolean }[];
    readonly names: readonly string[];
    readonly cap: number;
    readonly skip: number;
  }) =>
  (graph: Graph, params: Params): Row[] => {
    const { hops, fns, startKeys, startOnly, sortAt, names, cap, where } = q;
    const [first] = sortAt;
    const cmp = (x: readonly unknown[], y: readonly unknown[]): number => {
      for (const s of sortAt) {
        const c = compareSort(x[s.at], y[s.at], s.descending, s.nullsFirst);

        if (c !== 0) {
          return c;
        }
      }

      return 0;
    };
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const window: Entry[] = [];
    const buf: unknown[] = Array.from({ length: fns.length });
    let seq = 0;

    const emit = (): void => {
      if (where !== undefined && asTruth(where(env)) !== true) {
        return;
      }

      for (let i = 0; i < fns.length; i += 1) {
        if (!startOnly[i]) {
          buf[i] = fns[i](env);
        }
      }

      seq += 1;

      // A full window keeps the candidate only when it is strictly better than the worst (a tie loses on arrival).
      if (window.length === cap && cmp(buf, window[cap - 1].vals) >= 0) {
        return;
      }

      insert(window, { vals: [...buf], seq }, cmp);

      if (window.length > cap) {
        window.pop();
      }
    };

    const last = hops.length - 1;
    const [one] = hops;
    const walk = (v: Vertex, h: number): void => {
      const { types, out, label, variable } = hops[h];

      for (const e of edgesOfTypes(out ? v.adjFrom : v.adjTo, types)) {
        const w = out ? e.to : e.from;

        if (label !== undefined && !matchesLabel(w, label)) {
          continue;
        }

        if (variable !== undefined) {
          binding.set(variable, w);
        }

        // The LAST hop emits in place rather than recursing once more per edge (a one-hop page read 10-12 ms through
        // the extra frame against 5-6 inline).
        if (h === last) {
          emit();
        } else {
          walk(w, h + 1);
        }
      }
    };

    const starts: readonly Vertex[] =
      q.name === undefined
        ? [...graph.verticesById.values()]
        : [...(graph.verticesByLabel.get(q.name) ?? [])];
    const firstKey = startKeys[first.at];

    // Item 3309: BEST-FIRST. Every start's first-key value is read once, and a binary heap yields the starts in that
    // order, so the window fills from the best starts and the walk STOPS at the first start strictly worse than a full
    // window's worst — in bucket order a DESC page over an ascending key never pruned at all (64 ms). Heapify is O(S)
    // and only the starts actually walked are popped. Visit order is unobservable: rows tied on every key are identical.
    const keyOf = (v: Vertex): unknown => {
      if (firstKey !== undefined) {
        return propOf(v, firstKey);
      }

      binding.set(q.a, v);

      return fns[first.at](env);
    };
    const keys = starts.map(keyOf);
    // Ties on the first key pop in BUCKET order (item 3310), so equal-key starts are walked in the order the general
    // path walks them: the run is deterministic, and its order within a tie is the general path's wherever both walk
    // the same buckets. (The contract asks only for the first: an equal-key group is a multiset.)
    const better = (x: number, y: number): boolean => {
      const c = compareSort(keys[x], keys[y], first.descending, first.nullsFirst);

      return c !== 0 ? c < 0 : x < y;
    };
    const heap = starts.map((_, i) => i);

    for (let i = (heap.length >> 1) - 1; i >= 0; i -= 1) {
      siftDown(heap, i, heap.length, better);
    }

    for (let size = heap.length; size > 0;) {
      const [top] = heap;

      size -= 1;
      heap[0] = heap[size];
      siftDown(heap, 0, size, better);

      if (
        window.length === cap &&
        compareSort(keys[top], window[cap - 1].vals[first.at], first.descending, first.nullsFirst) >
          0
      ) {
        break;
      }

      const v = starts[top];

      binding.set(q.a, v);

      for (let i = 0; i < fns.length; i += 1) {
        if (startOnly[i]) {
          const key = startKeys[i];

          buf[i] = key === undefined ? fns[i](env) : propOf(v, key);
        }
      }

      if (last > 0) {
        walk(v, 0);
        continue;
      }

      // ONE HOP, inline (no `walk` frame per start): the generic walk read F3 bimodally at 6.5 or 12-14 ms against the
      // one-hop rung's 5.4-8.4 (item 3308, five alternated rounds).
      for (const e of edgesOfTypes(one.out ? v.adjFrom : v.adjTo, one.types)) {
        const w = one.out ? e.to : e.from;

        if (one.label !== undefined && !matchesLabel(w, one.label)) {
          continue;
        }

        if (one.variable !== undefined) {
          binding.set(one.variable, w);
        }

        emit();
      }
    }

    return window.slice(q.skip).map(({ vals }) => {
      const row: Row = {};

      for (let i = 0; i < names.length; i += 1) {
        row[names[i]] = vals[i];
      }

      return row;
    });
  };

/** Restore the heap property below `i` in `heap[0, size)`, `better(x, y)` meaning `x` should sit above `y`. */
export const siftDown = (
  heap: number[],
  from: number,
  size: number,
  better: (x: number, y: number) => boolean,
): void => {
  let i = from;

  for (;;) {
    const l = i * 2 + 1;
    const r = l + 1;
    let best = i;

    if (l < size && better(heap[l], heap[best])) {
      best = l;
    }

    if (r < size && better(heap[r], heap[best])) {
      best = r;
    }

    if (best === i) {
      return;
    }

    const t = heap[i];

    heap[i] = heap[best];
    heap[best] = t;
    i = best;
  }
};

/** Insert `entry` into the ascending `window` after every entry that compares <= it (so ties keep arrival order). */
const insert = (
  window: Entry[],
  entry: Entry,
  cmp: (x: readonly unknown[], y: readonly unknown[]) => number,
): void => {
  let lo = 0;
  let hi = window.length;

  while (lo < hi) {
    const mid = (lo + hi) >> 1;

    if (cmp(window[mid].vals, entry.vals) <= 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  window.splice(lo, 0, entry);
};
