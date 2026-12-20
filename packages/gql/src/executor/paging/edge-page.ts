import type { Edge, Graph } from '@lenke/core';

import type { Clause, Expr, LabelExpr } from '../../ast.js';
import { candidateVertexSource } from '../../graph-queries.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { cannotFault, freePredicateVars } from '../expr-analysis.js';
import { plainNode } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';
import {
  elementColumn,
  elementPropSorts,
  outputColumnSorts,
  sortableColumn,
  sortedRows,
} from '../ordered-rows.js';
import { projectRow } from '../rows.js';
import { compareSort } from '../values.js';
import { rankKeysOf, topPositions } from './indexed-page.js';

let edgePageRuns = 0;

/** How many times the edge page ran: a test's machine-independent evidence of the route (item 3538). */
export const edgePageRunsForTest = (): number => edgePageRuns;

/**
 * `(a)-[e:T]->(b)` (or `<-`) with free, unlabelled, distinct ends: each `T` edge is exactly one match. The
 * same-variable test is a SURVIVOR by item 1016's rule: a rewrite pass already turns `(a)-[e]->(a)` into an equality
 * `WHERE`, which `m.where` declines, so removing it changes no answer today. It stays because it costs one comparison
 * at compile and guards against that pass moving.
 */
type TypedEdge = {
  readonly type: string;
  readonly relVar: string;
  readonly out: boolean;
  /** Item 3578: a simple START label, walked through its vertices' typed buckets (the general path's order). */
  readonly startLabel: LabelExpr | undefined;
};

const typedEdgeOf = (m: Clause): TypedEdge | null => {
  if (m.kind !== 'match' || m.optional || m.where !== undefined || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;
  const { start } = pattern;
  const [segment] = pattern.segments;

  if (
    pattern.segments.length !== 1 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    (pattern.mode !== undefined && pattern.mode !== 'trail' && pattern.mode !== 'walk')
  ) {
    return null;
  }

  const { rel, node: far, unitRest, hopFrom, hopTo } = segment;

  if (
    (unitRest?.length ?? 0) !== 0 ||
    hopFrom !== undefined ||
    hopTo !== undefined ||
    rel.quantifier !== undefined ||
    rel.variable === undefined ||
    (rel.properties?.length ?? 0) !== 0 ||
    rel.where !== undefined ||
    (rel.direction !== 'out' && rel.direction !== 'in') ||
    rel.label?.kind !== 'label' ||
    !plainNode(start) ||
    !plainNode(far) ||
    (start.label !== undefined && start.label.kind !== 'label') ||
    far.label !== undefined ||
    (start.variable !== undefined && start.variable === far.variable)
  ) {
    return null;
  }

  return {
    type: rel.label.name,
    relVar: rel.variable,
    out: rel.direction === 'out',
    startLabel: start.label,
  };
};

/**
 * Item 3578: the matched edges in the general path's visit order. Unlabelled starts: the type's bucket, each edge once.
 * A START label: its vertices (`candidateVertexSource`, which drops a vacuous label) and each one's typed bucket, the
 * order `relBoundHopWalk` walks, so the index tie-break picks the same rows it did. Census cC16
 * `MATCH (a:Q)-[e:E]->() RETURN e.w AS w ORDER BY w DESC LIMIT 3` built a row per edge there (79 ms, 800k objects).
 */
const edgesOf = (graph: Graph, hop: TypedEdge, visit: (edge: Edge) => void): void => {
  if (hop.startLabel === undefined) {
    graph.edgesByLabel.get(hop.type)?.forEach(visit);

    return;
  }

  for (const v of candidateVertexSource(graph, hop.startLabel)) {
    (hop.out ? v.adjFrom : v.adjTo)?.get(hop.type)?.forEach(visit);
  }
};

/**
 * Item 3580: the page projects only its WINNERS, so a projected item that could RAISE must decline the rung (the
 * general path would raise evaluating it on a row the page never projects). `cannotFault`'s global whitelist (a
 * literal, a variable, a property read) is widened HERE by one call: `element_id(<the relationship variable>)`, whose
 * argument this pattern always binds to an edge, so it cannot raise. Not widened globally: a `WITH`-bound variable can
 * hold a non-element. Census cC8 `MATCH ()-[e:E]->() RETURN element_id(e) AS i ORDER BY e.w DESC LIMIT 5` read 229 ms
 * and 2.4M objects on the general path.
 */
const projectionCannotFault = (
  items: readonly { readonly expr: Expr }[],
  relVar: string,
): boolean =>
  items.every(
    ({ expr }) =>
      cannotFault(expr) ||
      (expr.kind === 'func' &&
        expr.name.toLowerCase() === 'element_id' &&
        !expr.distinct &&
        expr.args.length === 1 &&
        expr.args[0].kind === 'var' &&
        // A SURVIVOR by item 1016's rule: `detectEdgePage` already declines an item reading anything but the
        // relationship (its `freePredicateVars` check), so `element_id(a)` never reaches here. Kept: it is what
        // makes this proof true on its own if that gate is ever relaxed.
        expr.args[0].name === relVar),
  );

/**
 * Item 3538: `MATCH (a)-[e:T]->(b) RETURN <e only> ORDER BY … LIMIT n`, an edge-only PAGE over one type's edge
 * bucket. Each sort key is read once per edge into one array per key, item 3526's `topPositions` ranks the positions,
 * and only the winners are projected; `sortedRows` applies the window. The general hop projection built a row per
 * edge: census cA4 `MATCH ()-[e:E]->() RETURN e.w AS w ORDER BY w DESC LIMIT 5` read 175 ms and 2.4M objects at
 * 1.2M edges, in EITHER direction. Declines unless the projection cannot fault (so skipping a loser's projection is
 * unobservable), every item reads only `e`, and every sort key is an output column or a property of `e`.
 */
export const detectEdgePage = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const hop = typedEdgeOf(m);
  const { projection } = ret;
  // Item 3580: no projected item can raise (the global whitelist, or this rung's `element_id(e)`).
  const safeItems =
    hop !== null &&
    (cret.projection.cannotFault || projectionCannotFault(projection.items, hop.relVar));
  const proj = cret.projection;

  if (
    hop === null ||
    projection.distinct ||
    projection.star ||
    proj.aggregating ||
    !safeItems ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) === 0 ||
    projection.items.some(({ expr }) => [...freePredicateVars(expr)].some((v) => v !== hop.relVar))
  ) {
    return null;
  }

  // Item 3580: `outputColumnSorts` repeats the can-raise check through `cannotFault` alone; its third argument hands
  // it this rung's proof (`safeItems`) instead, so the two gates read one definition.
  const names = projection.items.map(sortableColumn);
  // Item 3581: a sort key over an UNPROJECTED property of the relationship (`RETURN element_id(e) ORDER BY e.w`) is
  // `elementPropSorts`' HIDDEN key (item 3111), read off the walked edge; asked only when the output-column plan declines.
  const columnPlan = outputColumnSorts(ret, names, safeItems);
  const plan = columnPlan === null ? elementPropSorts(ret, names, safeItems) : columnPlan;

  if (plan === null || plan?.limit === undefined || plan.page !== undefined) {
    return null;
  }

  // A hidden key is absent from the projected rows, so `sortedRows` cannot re-sort on it: the ranked winners are sliced
  // here instead, as `hiddenKeyPage` does (`topPositions` returns them best first).
  const hidden = plan.sorts.some((sort) => sort.from !== undefined);

  const keyFns = rankKeysOf(proj, plan.sorts, elementColumn(hop.relVar));

  if (keyFns === null) {
    return null;
  }

  const cap = plan.skip + plan.limit;
  const { sorts } = plan;

  const page = (graph: Graph, params: Params): Row[] => {
    edgePageRuns += 1;

    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const cols: unknown[][] = keyFns.map(() => []);
    const at: Edge[] = [];

    edgesOf(graph, hop, (edge) => {
      binding.set(hop.relVar, edge);

      for (let c = 0; c < keyFns.length; c += 1) {
        cols[c].push(keyFns[c](env, edge as never));
      }

      at.push(edge);
    });

    const less = (x: number, y: number): boolean => {
      for (let c = 0; c < sorts.length; c += 1) {
        const s = sorts[c];
        const d = compareSort(cols[c][x], cols[c][y], s.descending, s.nullsFirst);

        if (d !== 0) {
          return d < 0;
        }
      }

      return x < y;
    };

    return topPositions(at.length, cap, less).map((p) => {
      binding.set(hop.relVar, at[p]);

      return projectRow(proj, binding, params, graph);
    });
  };

  return hidden
    ? (graph: Graph, params: Params) => page(graph, params).slice(plan.skip)
    : sortedRows(page, plan);
};
