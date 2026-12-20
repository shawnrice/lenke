import type { Graph, Vertex } from '@lenke/core';

import type { Clause, LabelExpr } from '../../ast.js';
import { candidateVertexSource, matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes } from '../adjacency.js';
import type { CProjection, Params, Row } from '../core.js';
import { vacuousLabel } from '../labels.js';
import { sortableColumn, sortRowsByColumns, type SortPlan } from '../ordered-rows.js';
import { projectRow } from '../rows.js';
import { compareSort, propOf } from '../values.js';

/** `hop-projection.ts`' `optionalHopShape`, restated as a type: importing it would make an import cycle. */
export type OptionalHopShape = {
  startVar: string;
  startLabel: LabelExpr | undefined;
  farVar: string;
  farLabel: LabelExpr | undefined;
  types: string[] | undefined;
  out: boolean;
};

/** The largest `SKIP + LIMIT` this ranks by insertion; a larger page keeps the sort-everything walk. */
const MAX_PAGE = 64;

/**
 * Item 3656: `MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) RETURN a.n AS n, b.n AS m ORDER BY n DESC LIMIT 5`, a page whose
 * every sort key is a property of the START, without walking every start's adjacency.
 *
 * WHY RANKING STARTS IS ENOUGH. Every start yields at least one row (an unmatched OPTIONAL emits its null-filled row),
 * one start's rows are contiguous in the walk, and they all share the start's key. So under the stable column sort the
 * first `SKIP + LIMIT` rows come from the first `SKIP + LIMIT` starts ranked by (key, scan order): every row of an
 * earlier-ranked start precedes every row of a later one. Those starts are expanded IN RANK ORDER, and the rows are then
 * handed to the same `sortRowsByColumns` the full walk used, which keeps them in that order and applies the page. So
 * the rows, their order and the tie break are the full walk's.
 *
 * `outputColumnSorts` already refused a window over an item that can FAULT (item 610), so not projecting the losing
 * starts' rows is unobservable. A filtered anchor, a hidden sort column, a parameterised page or a page over
 * `MAX_PAGE` declines to the full walk. Census cA14 read 64 ms / 200k objects through it (183,336 rows built, five kept).
 */
export const optionalStartPage = (
  shape: OptionalHopShape | null,
  m: Clause,
  ret: Extract<Clause, { kind: 'return' }>,
  proj: CProjection,
  plan: SortPlan,
): ((graph: Graph, params: Params) => Row[]) | null => {
  const start = m.kind === 'match' && m.patterns.length === 1 ? m.patterns[0].start : undefined;

  if (
    shape === null ||
    start === undefined ||
    m.kind !== 'match' ||
    m.where !== undefined ||
    start.where !== undefined ||
    (start.properties?.length ?? 0) !== 0 ||
    plan.page !== undefined ||
    plan.limit === undefined ||
    plan.skip + plan.limit === 0 ||
    plan.skip + plan.limit > MAX_PAGE
  ) {
    return null;
  }

  const keys = startSortKeys(ret, plan, shape.startVar);

  return keys === null ? null : (graph, params) => runPage(graph, params, shape, proj, plan, keys);
};

/** Per sort column, the START property it reads, or `null` when any column reads something else. */
const startSortKeys = (
  ret: Extract<Clause, { kind: 'return' }>,
  plan: SortPlan,
  startVar: string,
): string[] | null => {
  const keys: string[] = [];

  for (const s of plan.sorts) {
    const item = ret.projection.items.find((it) => sortableColumn(it) === s.col);

    if (s.from !== undefined || item?.expr.kind !== 'prop' || item.expr.variable !== startVar) {
      return null;
    }

    keys.push(item.expr.key);
  }

  return keys;
};

const runPage = (
  graph: Graph,
  params: Params,
  shape: OptionalHopShape,
  proj: CProjection,
  plan: SortPlan,
  keys: readonly string[],
): Row[] => {
  const { startVar, startLabel, farVar, farLabel, types, out } = shape;
  const { sorts } = plan;
  const cap = plan.skip + (plan.limit ?? 0);
  const cmp = (x: Vertex, y: Vertex): number => {
    for (let i = 0; i < keys.length; i += 1) {
      const c = compareSort(
        propOf(x, keys[i]),
        propOf(y, keys[i]),
        sorts[i].descending,
        sorts[i].nullsFirst,
      );

      if (c !== 0) {
        return c;
      }
    }

    return 0;
  };
  // Ranked by (key, scan order): a later start that only TIES the last kept one does not displace it, and an inserted
  // start moves past strictly greater ones only, so an earlier-scanned equal start stays ahead.
  const top: Vertex[] = [];

  for (const v of candidateVertexSource(graph, startLabel)) {
    if (top.length === cap && cmp(v, top[cap - 1]) >= 0) {
      continue;
    }

    let i = top.length < cap ? top.length : cap - 1;

    while (i > 0 && cmp(top[i - 1], v) > 0) {
      top[i] = top[i - 1];
      i -= 1;
    }

    top[i] = v;
  }

  const rows: Row[] = [];
  const binding = new Map<string, unknown>();
  const fl = vacuousLabel(graph, farLabel) ? undefined : farLabel;

  for (const v of top) {
    binding.set(startVar, v);

    let matched = false;

    for (const edge of edgesOfTypes(out ? v.adjFrom : v.adjTo, types)) {
      const landed = out ? edge.to : edge.from;

      if (fl !== undefined && !matchesLabel(landed, fl)) {
        continue;
      }

      matched = true;
      binding.set(farVar, landed);
      rows.push(projectRow(proj, binding, params, graph));
    }

    if (!matched) {
      binding.set(farVar, null);
      rows.push(projectRow(proj, binding, params, graph));
    }
  }

  return sortRowsByColumns(rows, plan, params);
};
