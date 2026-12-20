/**
 * Item 3315: a GROUPED page keyed on the START, `MATCH (a[:L])-[:T]->(b)… [WHERE …] RETURN a.k AS x, <count/min/max…>
 * ORDER BY x [, …] [SKIP s] LIMIT n`, walks the starts BEST-FIRST (item 3309's heap) and stops once `skip + limit`
 * groups are complete and the next start is strictly worse than the last of them. A group is keyed on a start property,
 * so every row of a start lands in its start's group, and the heap yields starts in key order: when the key moves past a
 * group, that group is COMPLETE. `RETURN a.n AS x, max(b.n) AS s ORDER BY x DESC LIMIT 5` read 73 ms and the
 * `min, count(*)` page 88 (200,000 vertices / fanout 8), aggregating every group to keep five.
 *
 * ONLY AGGREGATES THAT CANNOT RAISE (item 3313): the general path computes every group before it pages, so a group the
 * page discards still raises there. `sum`/`avg` raise on a string, so they are refused; `count`, `min` and `max` answer
 * for every kind (probed over strings, lists and maps), over a plain property argument. The clause WHERE rides
 * `filterCannotFault` for the same reason, and `paged-where-fault.test.ts` pins the rule.
 *
 * The final order is `groupedSortApplier`'s (the engine's `compareSort`), over the complete groups collected; groups tied
 * on the first key with the last one are all collected, so a later sort key ranks them as the general path does.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes } from '../adjacency.js';
import { accInit, finishRow, stepAccs } from '../aggregate/edge-filtered-grouped-count.js';
import type { Acc } from '../aggregate/edge-filtered-grouped-count.js';
import { twoClauseReturn } from '../clause-shape.js';
import { compileExpr } from '../core.js';
import type { CClause, CompiledExpr, Params, Row } from '../core.js';
import { filterCannotFault } from '../expr-analysis.js';
import { objectKeyInterner } from '../rows.js';
import { asTruth } from '../scalars.js';
import { groupedAccs, groupedSortApplier, sameGroupingExpr } from '../shortcuts.js';
import { compareSort, propOf } from '../values.js';
import { chainOf, siftDown } from './hop-page-topk.js';
import type { Hop } from './hop-page-topk.js';

// DEFENCE IN DEPTH: today `groupedAccs(…, false)` admits only streaming folds, and `foldFor` has none for `sum`/`avg`,
// so a mutant adding `sum` here is EQUIVALENT (item 3315). This keeps a future `sum` fold from reaching a pruning page.
const SAFE_AGGREGATES = new Set(['count', 'min', 'max']);

/** Every aggregate item is `count(*)`, or `count`/`min`/`max` over a plain property: none of them can raise. */
const safeAggregates = (items: readonly { expr: Expr }[], keyExpr: Expr): boolean =>
  items.every(
    ({ expr }) =>
      expr === keyExpr ||
      (expr.kind === 'func' &&
        SAFE_AGGREGATES.has(expr.name) &&
        (expr.star || expr.args.every((x) => x.kind === 'prop'))),
  );

type Slot = { readonly key: unknown; n: number; readonly state: unknown[] };

export const detectHopGroupPage = (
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
    ret?.kind !== 'return' ||
    (m.where !== undefined && !filterCannotFault(m.where))
  ) {
    return null;
  }

  const proj = shape.cret.projection;
  const [pattern] = m.patterns;
  const hops = chainOf(pattern);
  const a = pattern.start.variable;
  const { skip, limit, orderBy } = ret.projection;

  if (
    hops === null ||
    a === undefined ||
    !proj.aggregating ||
    proj.distinct ||
    proj.star ||
    proj.having !== undefined ||
    // AT LEAST ONE AGGREGATE: `groupedAccs` accepts a lone key (items 3286, 3304).
    proj.items.length < 2 ||
    typeof limit !== 'number' ||
    limit === 0 ||
    (skip !== undefined && typeof skip !== 'number') ||
    orderBy === undefined ||
    orderBy.length === 0
  ) {
    return null;
  }

  const picked = groupedAccs(ret.projection.items, proj.items, a, false);

  if (picked === null || !safeAggregates(ret.projection.items, picked.keyExpr)) {
    return null;
  }

  const { accs, keyExpr, keyCol } = picked;
  const names = proj.items.map((i) => i.name);
  const [first] = orderBy;
  const firstOnKey =
    (first.expr.kind === 'var' && first.expr.name === keyCol) ||
    sameGroupingExpr(first.expr, keyExpr);
  const applySort = groupedSortApplier(orderBy, names, keyCol, keyExpr);

  if (!firstOnKey || applySort === null) {
    return null;
  }

  return groupPageRun({
    hops,
    a,
    name: pattern.start.label?.kind === 'label' ? pattern.start.label.name : undefined,
    where: m.where === undefined ? undefined : compileExpr(m.where),
    accs,
    key: keyExpr.key,
    keyAt: ret.projection.items.findIndex((i) => i.expr === keyExpr),
    keyCol,
    descending: first.descending,
    nullsFirst: first.nullsFirst,
    applySort,
    skip: skip ?? 0,
    cap: (skip ?? 0) + limit,
  });
};

const groupPageRun =
  (q: {
    readonly hops: readonly Hop[];
    readonly a: string;
    readonly name: string | undefined;
    readonly where: CompiledExpr | undefined;
    readonly accs: readonly Acc[];
    readonly key: string;
    readonly keyAt: number;
    readonly keyCol: string;
    readonly descending: boolean;
    readonly nullsFirst: boolean | undefined;
    readonly applySort: (rows: Row[]) => Row[];
    readonly skip: number;
    readonly cap: number;
  }) =>
  (graph: Graph, params: Params): Row[] => {
    const { hops, accs, where, cap, descending, nullsFirst } = q;
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const slots: Slot[] = [];
    const bySeen = new Map<unknown, Slot>();
    const groupId = objectKeyInterner();
    const last = hops.length - 1;
    let current: Slot | undefined;
    let currentKey: unknown;

    const emit = (): void => {
      if (where !== undefined && asTruth(where(env)) !== true) {
        return;
      }

      // The slot is created on the FIRST ROW: a start with no row makes no group, as in the general path.
      if (current === undefined) {
        const id = groupId(currentKey);

        current = bySeen.get(id);

        if (current === undefined) {
          current = { key: currentKey, n: 0, state: accs.map((x) => accInit(x)) };
          bySeen.set(id, current);
          slots.push(current);
        }
      }

      current.n += 1;
      stepAccs(accs, current.state, env);
    };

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
    const keys = starts.map((v) => propOf(v, q.key));
    const better = (x: number, y: number): boolean => {
      const c = compareSort(keys[x], keys[y], descending, nullsFirst);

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

      // `cap` groups are complete, and this start is strictly worse than the LAST group made (pops are in key order,
      // so that group is the worst collected): no later start can enter the page.
      if (
        slots.length >= cap &&
        compareSort(keys[top], slots[slots.length - 1].key, descending, nullsFirst) > 0
      ) {
        break;
      }

      const v = starts[top];

      binding.set(q.a, v);
      current = undefined;
      currentKey = keys[top];
      walk(v, 0);
    }

    const rows = slots.map((slot) => finishRow(accs, slot, q.keyAt, q.keyCol));

    return q.applySort(rows).slice(q.skip, q.cap);
  };
