import type { Graph } from '@lenke/core';

import type { Clause, Expr, LabelExpr } from '../../ast.js';
import { candidateVertexSource } from '../../graph-queries.js';
import type { CClause, EvalEnv, Params, Row } from '../core.js';
import { aggregateOverValues, compileExpr } from '../core.js';
import { freePredicateVars, hasSubquery } from '../expr-analysis.js';
import { AGGREGATES, hasAggregate } from '../scalars.js';
import { isNullish } from '../values.js';

/** The aggregates `aggregateOverValues` finishes with no fraction: the general path's own finish for them. */
const FINISHED: ReadonlySet<string> = new Set([
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'collect',
  'collect_list',
]);

let forNodeAggregateRuns = 0;

/** How many queries took `detectForNodeAggregate` (item 3660): a test's evidence of the route. */
export const forNodeAggregateRunsForTest = (): number => forNodeAggregateRuns;

/**
 * Item 3660: `MATCH (a[:L]) FOR x IN [<literals, parameters, or reads of a>] RETURN agg(<expr of x and a>)`, one ungrouped,
 * non-DISTINCT aggregate. The general path built a binding, a generator step and the projection's scopes per (vertex,
 * element) row, then mapped the argument over the group and called `aggregateOverValues` on its non-null values (census
 * B7 `FOR x IN [1, 2] RETURN sum(x * a.n)`: 1.47M objects). This evaluates the SAME argument in the SAME row order,
 * vertex-major (the label bucket's order) and element-minor, over ONE binding, drops nulls the same way, and finishes
 * through the same `aggregateOverValues`. So a float sum adds in the general path's order (no re-association, item
 * 3551's concern), and a raising argument raises on the same row.
 *
 * Declined: a `WHERE`, inline properties or a label expression on the node; a hop; WITH ORDINALITY / OFFSET; a list
 * item reading anything but the node (or holding an aggregate or a subquery); DISTINCT; `count(*)` (`forCount` owns it); an aggregate needing a fraction;
 * an argument reading anything but the node and the loop variable, or holding an aggregate or a subquery; and any
 * grouping, sort, page or second item.
 */
export const detectForNodeAggregate = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[]) | null => {
  const [m, loop, ret] = clauses;
  const [, , cret] = compiled;

  if (
    clauses.length !== 3 ||
    m.kind !== 'match' ||
    loop.kind !== 'for' ||
    ret.kind !== 'return' ||
    cret?.kind !== 'return'
  ) {
    return null;
  }

  const startVar = plainNodeVar(m);
  const label = startVar === undefined ? undefined : labelOf(m);
  const items = loop.list.kind === 'list' ? loop.list.items : undefined;
  const arg = aggregateArg(ret, loop.alias, startVar);

  if (
    startVar === undefined ||
    label === null ||
    loop.ordinality !== undefined ||
    loop.alias === startVar ||
    items === undefined ||
    items.some((e) => !nodeLocal(e, startVar)) ||
    arg === null
  ) {
    return null;
  }

  const itemFns = items.map(compileExpr);
  // A list item reading the node (`[n.n, n.k]`) is evaluated per vertex, ALL items before any argument: the general path
  // builds the list once per row, then unwinds it. Constant items (literals, parameters) are evaluated once.
  const perVertex = items.some((e) => e.kind !== 'lit' && e.kind !== 'param');
  const argFn = compileExpr(arg.expr);
  const { name } = arg;
  const column = cret.projection.items[0].name;
  const { alias } = loop;

  return (graph, params) => {
    forNodeAggregateRuns += 1;

    const binding = new Map<string, unknown>();
    const env: EvalEnv = { binding, params, graph };
    const constant = perVertex ? undefined : itemFns.map((f) => f(env));
    const values: unknown[] = [];

    for (const v of candidateVertexSource(graph, label)) {
      binding.set(startVar, v);

      const elements = constant ?? itemFns.map((f) => f(env));

      for (const x of elements) {
        binding.set(alias, x);

        const value = argFn(env);

        if (!isNullish(value)) {
          values.push(value);
        }
      }
    }

    return [{ [column]: aggregateOverValues(name, values, 0) }];
  };
};

/** A FOR list item this rung evaluates: a literal, a parameter, or a row-local read of the node alone. */
const nodeLocal = (e: Expr, startVar: string | undefined): boolean => {
  if (e.kind === 'lit' || e.kind === 'param') {
    return true;
  }

  if (startVar === undefined || hasAggregate(e) || hasSubquery(e)) {
    return false;
  }

  for (const name of freePredicateVars(e)) {
    if (name !== startVar) {
      return false;
    }
  }

  return true;
};

/** The lone node's variable of a plain one-node `MATCH`, or `undefined`. */
const plainNodeVar = (m: Extract<Clause, { kind: 'match' }>): string | undefined => {
  if (m.optional || m.where !== undefined || m.patterns.length !== 1) {
    return undefined;
  }

  const [pattern] = m.patterns;
  const { start } = pattern;

  return pattern.segments.length === 0 &&
    pattern.pathVar === undefined &&
    start.where === undefined &&
    (start.properties?.length ?? 0) === 0
    ? start.variable
    : undefined;
};

/** The node's single label (`undefined` for none), or `null` for a label EXPRESSION. */
const labelOf = (m: Extract<Clause, { kind: 'match' }>): LabelExpr | undefined | null => {
  const { label } = m.patterns[0].start;

  if (label === undefined) {
    return undefined;
  }

  return label.kind === 'label' ? label : null;
};

/** The RETURN's one aggregate and its argument, or `null` when the projection is anything else. */
const aggregateArg = (
  ret: Extract<Clause, { kind: 'return' }>,
  alias: string,
  startVar: string | undefined,
): { name: string; expr: Expr } | null => {
  const p = ret.projection;
  const [item] = p.items;
  const e = item?.expr;

  if (
    p.items.length !== 1 ||
    p.star ||
    p.distinct ||
    p.groupBy !== undefined ||
    p.having !== undefined ||
    (p.orderBy?.length ?? 0) !== 0 ||
    p.skip !== undefined ||
    p.limit !== undefined ||
    e?.kind !== 'func' ||
    !AGGREGATES.has(e.name) ||
    !FINISHED.has(e.name) ||
    e.distinct ||
    e.star ||
    e.args.length !== 1
  ) {
    return null;
  }

  const [arg] = e.args;

  if (hasAggregate(arg) || hasSubquery(arg)) {
    return null;
  }

  for (const name of freePredicateVars(arg)) {
    if (name !== alias && name !== startVar) {
      return null;
    }
  }

  return { name: e.name, expr: arg };
};
