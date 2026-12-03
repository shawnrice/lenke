/**
 * Item 2992: `MATCH (a[:L])-[r:T]->(b[:M]) RETURN <key reading only r>, count(*)` — a one-hop count GROUPED by the
 * RELATIONSHIP — from one pass over the type's edge bucket. Every match of a directed one-hop pattern of ONE named
 * type is exactly one edge of that type whose ends fit the two labels, so each such edge is one row, keyed by `r`.
 * `edgesByLabel.get(T)` holds each edge of type `T` once, a two-type edge included. The grouped hop rungs key on an
 * END and decline a read relationship variable; the general path built a binding per edge (116 ms at 200,000 edges).
 *
 * Declined: an undirected hop (an edge between two fitting ends is two rows), a type alternation, any `WHERE`,
 * inline properties, a key reading an end, and any aggregate but `count(*)`.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Segment } from '../ast.js';
import { twoClauseReturn } from './clause-shape.js';
import type { CClause, Params, Row } from './core.js';
import { aggregateOverValues, compileExpr } from './core.js';
import { freePredicateVars } from './expr-analysis.js';
import type { RowsFn } from './hop-projection.js';
import { plainNode } from './hop-sides.js';
import { objectKeyInterner } from './rows.js';
import { isNullish } from './values.js';

type EdgeHop = {
  readonly type: string;
  readonly out: boolean;
  readonly relVar: string;
  readonly startVar: string | undefined;
  readonly farVar: string | undefined;
  readonly startLabel: string | undefined;
  readonly farLabel: string | undefined;
};

/** One directed, unquantified edge with no properties or inline `WHERE`. */
const plainDirectedRel = (segment: Segment): boolean => {
  const { rel, unitRest, hopFrom, hopTo } = segment;

  return (
    rel.quantifier === undefined &&
    (rel.properties?.length ?? 0) === 0 &&
    rel.where === undefined &&
    (rel.direction === 'out' || rel.direction === 'in') &&
    (unitRest?.length ?? 0) === 0 &&
    hopFrom === undefined &&
    hopTo === undefined
  );
};

/** The admitted one-hop pattern, or `null`. */
const edgeHopOf = (m: Clause): EdgeHop | null => {
  if (m.kind !== 'match' || m.optional || m.where !== undefined || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;

  if (
    pattern.segments.length !== 1 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk'
  ) {
    return null;
  }

  const { start } = pattern;
  const [segment] = pattern.segments;
  const { rel, node: far } = segment;
  const { label: startLabel } = start;
  const { label: farLabel } = far;

  if (
    rel.variable === undefined ||
    rel.label?.kind !== 'label' ||
    !plainDirectedRel(segment) ||
    !plainNode(start) ||
    !plainNode(far) ||
    (startLabel !== undefined && startLabel.kind !== 'label') ||
    (farLabel !== undefined && farLabel.kind !== 'label') ||
    (start.variable !== undefined && start.variable === far.variable) ||
    // A relationship NAMED LIKE AN END binds two kinds of element to one name and matches nothing (item 488's
    // collision test caught this rung counting `(:P)-[y:T]->(y)`).
    rel.variable === start.variable ||
    rel.variable === far.variable
  ) {
    return null;
  }

  return {
    type: rel.label.name,
    out: rel.direction === 'out',
    relVar: rel.variable,
    startVar: start.variable,
    farVar: far.variable,
    startLabel: startLabel?.name,
    farLabel: farLabel?.name,
  };
};

export const detectEdgeKeyGroupedCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const hop = edgeHopOf(m);
  const { projection } = ret;

  if (
    hop === null ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== 2
  ) {
    return null;
  }

  const countAt = projection.items.findIndex(
    ({ expr }) => expr.kind === 'func' && expr.name === 'count' && expr.star && !expr.distinct,
  );
  const keyAt = 1 - countAt;

  if (countAt === -1) {
    return null;
  }

  const reads = freePredicateVars(projection.items[keyAt].expr);

  if (cret.projection.items[keyAt].isAgg || reads.size !== 1 || !reads.has(hop.relVar)) {
    return null;
  }

  const keyFn = compileExpr(projection.items[keyAt].expr);
  const names = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const groupId = objectKeyInterner();
    const groups = new Map<unknown, { key: unknown; n: number }>();

    for (const edge of graph.edgesByLabel.get(hop.type) ?? []) {
      const a = hop.out ? edge.from : edge.to;
      const b = hop.out ? edge.to : edge.from;

      if (
        (hop.startLabel !== undefined && !a.labels.has(hop.startLabel)) ||
        (hop.farLabel !== undefined && !b.labels.has(hop.farLabel))
      ) {
        continue;
      }

      binding.set(hop.relVar, edge);

      const key = keyFn(env);
      const id = groupId(key);
      const group = groups.get(id);

      if (group === undefined) {
        groups.set(id, { key, n: 1 });
      } else {
        group.n += 1;
      }
    }

    // Columns in PROJECTION order: column order is observable.
    return [...groups.values()].map(({ key, n }): Row => {
      const row: Row = {};

      for (const [i, name] of names.entries()) {
        row[name] = i === keyAt ? key : n;
      }

      return row;
    });
  };
};

const EDGE_AGGS: ReadonlySet<string> = new Set(['count', 'sum', 'avg', 'min', 'max']);

/**
 * Item 3014: `MATCH (a[:L])-[r:T]->(b[:M]) RETURN <key reading only ONE END>, <agg>(<expr reading only r>)` — an
 * edge-property aggregate grouped by an END — from the same one pass over the type's edge bucket. The key is computed
 * once per end vertex (it is a function of that vertex alone); each edge adds its argument to its group's value list,
 * and each group finishes through `aggregateOverValues`, the general path's own ARRAY-path finisher — so null skipping,
 * the temporal faults and `avg` are its rules by construction. A float `sum` / `avg` adds in edge-bucket order, which is
 * within item 2401's precision contract, not bit-identical to the general path's row order. The general path built a
 * binding per edge (133 ms at 200,000 edges).
 *
 * Admitted: `count` / `sum` / `avg` / `min` / `max`, not DISTINCT, not `count(*)` (item 2992's and the grouped hop rungs'
 * shape). Declined: everything `edgeHopOf` declines.
 */
export const detectEndKeyedEdgeAggregate = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const hop = edgeHopOf(m);
  const { projection } = ret;

  if (
    hop === null ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== 2
  ) {
    return null;
  }

  const aggAt = projection.items.findIndex(
    ({ expr }) => expr.kind === 'func' && EDGE_AGGS.has(expr.name),
  );
  const keyAt = 1 - aggAt;
  const agg = aggAt === -1 ? undefined : projection.items[aggAt].expr;

  if (agg?.kind !== 'func' || agg.star || Boolean(agg.distinct) || agg.args.length !== 1) {
    return null;
  }

  const argReads = freePredicateVars(agg.args[0]);
  const keyReads = freePredicateVars(projection.items[keyAt].expr);
  const [keyVar] = keyReads;
  const onStart = keyVar !== undefined && keyVar === hop.startVar;

  if (
    argReads.size !== 1 ||
    !argReads.has(hop.relVar) ||
    cret.projection.items[keyAt].isAgg ||
    keyReads.size !== 1 ||
    keyVar === undefined ||
    (keyVar !== hop.startVar && keyVar !== hop.farVar)
  ) {
    return null;
  }

  const keyFn = compileExpr(projection.items[keyAt].expr);
  const argFn = compileExpr(agg.args[0]);
  const { name } = agg;
  const names = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const groupId = objectKeyInterner();
    const groups = new Map<unknown, { key: unknown; values: unknown[] }>();
    const groupOf = new Map<Vertex, { key: unknown; values: unknown[] }>();

    for (const edge of graph.edgesByLabel.get(hop.type) ?? []) {
      const a = hop.out ? edge.from : edge.to;
      const b = hop.out ? edge.to : edge.from;

      if (
        (hop.startLabel !== undefined && !a.labels.has(hop.startLabel)) ||
        (hop.farLabel !== undefined && !b.labels.has(hop.farLabel))
      ) {
        continue;
      }

      const end = onStart ? a : b;
      let group = groupOf.get(end);

      if (group === undefined) {
        binding.set(keyVar, end);

        const key = keyFn(env);
        const id = groupId(key);

        group = groups.get(id);

        if (group === undefined) {
          group = { key, values: [] };
          groups.set(id, group);
        }

        groupOf.set(end, group);
      }

      binding.set(hop.relVar, edge);

      // Nullish values are dropped before the finisher, exactly as the general path's `nonNull` filter drops them.
      const value = argFn(env);

      if (!isNullish(value)) {
        group.values.push(value);
      }
    }

    // Columns in PROJECTION order: column order is observable.
    return [...groups.values()].map(({ key, values }): Row => {
      const row: Row = {};

      for (const [i, out] of names.entries()) {
        row[out] = i === keyAt ? key : aggregateOverValues(name, values, 0);
      }

      return row;
    });
  };
};
