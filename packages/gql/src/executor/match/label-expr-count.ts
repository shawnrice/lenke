/**
 * Item 3196's unconstrained label-EXPRESSION node count, the arm `shortcuts.ts`'s `buildNodeCount` hands such an
 * expression to (moved here because that file is at its line cap).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { LabelExpr } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';

/** The labels a label expression REQUIRES (every `and` conjunct that is a plain label), for picking a bucket. */
const requiredLabels = (expr: LabelExpr): string[] => {
  if (expr.kind === 'label') {
    return [expr.name];
  }

  return expr.kind === 'and' ? [...requiredLabels(expr.left), ...requiredLabels(expr.right)] : [];
};

/**
 * The candidates for a label expression: the smallest bucket among the labels it REQUIRES (`requiredLabels`), or every
 * vertex when it requires none. A SUPERSET of the matches, so every caller still tests `matchesLabel`. Item 3208 shares
 * it with the grouped node count.
 */
export const labelExprSource = (graph: Graph, required: readonly string[]): Iterable<Vertex> => {
  let source: Iterable<Vertex> = graph.vertices;
  let size = Number.POSITIVE_INFINITY;

  for (const name of required) {
    const bucket = graph.verticesByLabel.get(name);

    if ((bucket?.size ?? 0) < size) {
      source = bucket ?? [];
      size = bucket?.size ?? 0;
    }
  }

  return source;
};

export { requiredLabels };

/**
 * Item 3196: an UNCONSTRAINED count of a label EXPRESSION (`(a:P&!Q)`, which is also where `WHERE NOT a:Q` lands after
 * `foldLabelTestsIntoPatterns`), by `matchesLabel` — the general path's own test — over the smallest bucket of a label
 * the expression requires, or every vertex when it requires none (`!Q`, `P|Q`, `%`). The plain-label arm above declined
 * every such expression to the general path: `MATCH (a:P) WHERE NOT a:Q RETURN count(*)` read 50 ms at 200,000
 * vertices. Reading a bucket trusts `verticesByLabel` exactly as the plain-label arm's O(1) answer already does.
 */
export const labelExprCount = <T>(
  label: LabelExpr,
  rowOf: (n: number) => T,
): ((graph: Graph) => T) => {
  const required = requiredLabels(label);

  return (graph) => {
    let n = 0;

    for (const v of labelExprSource(graph, required)) {
      if (matchesLabel(v, label)) {
        n += 1;
      }
    }

    return rowOf(n);
  };
};
