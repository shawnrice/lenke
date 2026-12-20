import type { Graph } from '@lenke/core';

import type { LabelExpr } from '../../ast.js';
import type { CompiledExpr, CPredicate, CProjection, Params, Row } from '../core.js';
import { vacuousLabel } from '../labels.js';
import { projectRow } from '../rows.js';
import type { RowsFn } from './hop-projection.js';

/**
 * Item 3539: an undirected one-hop whose projection READS the edge, from item 1431's single pass over the type's
 * edge bucket, binding the edge per row. Item 3538 found `undirectedHopWalk` never binds it (a null per row) and
 * sent the shape to the general path, at 12x: `MATCH ()-[e:F]-() RETURN e.w AS w ORDER BY w DESC LIMIT 5` 44 ms
 * (wrong) -> 528 (right).
 *
 * Its own RowsFn rather than a branch in `undirectedHopWalk`, whose hot loop item 159 measured at 1.6x for one
 * added branch. Each edge yields a row from BOTH ends with the same edge bound, and a SELF-LOOP one row, exactly as
 * the pass it mirrors. It serves only what that pass serves, both ends free and nothing carried; anything else
 * returns `null` per call and keeps the general path.
 */
let relBoundRuns = 0;

/** How many times the rel-bound pass ran: a test's machine-independent evidence of the route (item 3539). */
export const relBoundRunsForTest = (): number => relBoundRuns;

export const relBoundUndirectedPass = (w: {
  readonly startLabel: LabelExpr | undefined;
  readonly farLabel: LabelExpr | undefined;
  readonly typeName: string;
  readonly farVar: string;
  readonly relVar: string;
  /** The start's binding name, when a projected item reads it. */
  readonly startVar: string | undefined;
  readonly proj: CProjection;
}): RowsFn => {
  const { startLabel, farLabel, typeName, farVar, relVar, startVar: sv, proj } = w;

  return (graph: Graph, params: Params): Row[] | null => {
    const free = (label: LabelExpr | undefined): boolean =>
      label === undefined || vacuousLabel(graph, label);

    if (!free(startLabel) || !free(farLabel)) {
      return null;
    }

    relBoundRuns += 1;

    const rows: Row[] = [];
    const binding = new Map<string, unknown>();

    for (const edge of graph.edgesByLabel.get(typeName) ?? []) {
      binding.set(relVar, edge);

      if (sv !== undefined) {
        binding.set(sv, edge.from);
      }

      binding.set(farVar, edge.to);
      rows.push(projectRow(proj, binding, params, graph));

      if (edge.from !== edge.to) {
        if (sv !== undefined) {
          binding.set(sv, edge.to);
        }

        binding.set(farVar, edge.from);
        rows.push(projectRow(proj, binding, params, graph));
      }
    }

    return rows;
  };
};

/**
 * The undirected branch of `detectHopProjection` (items 3538 / 3539). A carried rel constraint or a carried `WHERE`
 * reading the edge DECLINES (no undirected walk applies them per edge; a dropped predicate is a wrong answer). A
 * projected item reading the edge takes `relBoundUndirectedPass` when nothing else is carried. Everything else is
 * `undirectedHopWalk`, which never binds the edge.
 */
export const undirectedRoute = (
  c: {
    readonly relPred: unknown;
    readonly needsRel: boolean;
    readonly readsRel: boolean;
    readonly gate: CompiledExpr | undefined;
    readonly farPred: CPredicate | undefined;
    readonly relVar: string | undefined;
    readonly needsStart: boolean;
    readonly startVar: string | undefined;
    readonly startLabel: LabelExpr | undefined;
    readonly farLabel: LabelExpr | undefined;
    readonly typeName: string;
    readonly farVar: string;
    readonly proj: CProjection;
    readonly startOnly: boolean;
  },
  walk: (w: {
    startLabel: LabelExpr | undefined;
    typeName: string;
    farVar: string;
    farLabel: LabelExpr | undefined;
    proj: CProjection;
    farPred: CPredicate | undefined;
    gate: CompiledExpr | undefined;
    needsStart: boolean;
    startVar: string | undefined;
    startOnly: boolean;
  }) => RowsFn | null,
  /** The caller's order wrapper, applied to whichever walk is chosen. */
  sorted: (inner: RowsFn | null) => RowsFn | null,
): RowsFn | null => {
  if (c.relPred !== undefined || c.needsRel) {
    return null;
  }

  if (!c.readsRel) {
    return sorted(walk(c));
  }

  if (
    c.relVar === undefined ||
    c.gate !== undefined ||
    c.farPred !== undefined ||
    (c.needsStart && c.startVar === undefined)
  ) {
    return null;
  }

  return sorted(
    relBoundUndirectedPass({
      ...c,
      relVar: c.relVar,
      startVar: c.needsStart ? c.startVar : undefined,
    }),
  );
};
