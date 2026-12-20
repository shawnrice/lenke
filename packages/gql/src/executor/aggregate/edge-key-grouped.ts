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
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause, Expr, Segment } from '../../ast.js';
import { twoClauseReturn } from '../clause-shape.js';
import { addTwoColumnKey, newTwoColumnKeys } from '../clauses.js';
import type { CClause, Params, Row } from '../core.js';
import { aggregateOverValues, compileExpr } from '../core.js';
import { freePredicateVars } from '../expr-analysis.js';
import { plainNode } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';
import { optionalEdgeFilterOf } from '../optional/optional-hop.js';
import { objectKeyInterner } from '../rows.js';
import { numArg } from '../scalars.js';
import { isNullish, propOf } from '../values.js';
import { pinsEdges } from './edge-filtered-grouped-count.js';

type EdgeHop = {
  /** `undefined`: an UNTYPED hop (item 3548), every edge once through `edgesById`. */
  readonly type: string | undefined;
  readonly out: boolean;
  /**
   * Item 3576: an UNDIRECTED hop, admitted only between UNLABELLED ends. The engine matches it from both ends, so each
   * edge is two rows and a self-loop one (item 3539's `relBoundUndirectedPass`); only the grouped count reads this.
   */
  readonly both: boolean;
  readonly relVar: string;
  readonly startVar: string | undefined;
  readonly farVar: string | undefined;
  readonly startLabel: string | undefined;
  readonly farLabel: string | undefined;
  /** Item 3542: the clause `WHERE`, admitted only when it reads the relationship alone; each rung applies or declines it. */
  readonly where: Expr | undefined;
};

/** One directed, unquantified edge with no properties or inline `WHERE`. */
const plainDirectedRel = (segment: Segment): boolean => {
  const { rel, unitRest, hopFrom, hopTo } = segment;

  return (
    rel.quantifier === undefined &&
    (rel.properties?.length ?? 0) === 0 &&
    rel.where === undefined &&
    (rel.direction === 'out' || rel.direction === 'in' || rel.direction === 'both') &&
    (unitRest?.length ?? 0) === 0 &&
    hopFrom === undefined &&
    hopTo === undefined
  );
};

/** The admitted one-hop pattern, or `null`. */
const edgeHopOf = (m: Clause): EdgeHop | null => {
  if (m.kind !== 'match' || m.optional || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;

  // Item 3542: a `WHERE` is CARRIED for each rung to apply or decline. One naming an edge id keeps the general path's
  // id seek (item 3285's `pinsEdges`). That it reads only the relationship is `optionalEdgeFilterOf`'s check, not
  // repeated here: a copy of it survived its mutant (item 1016).
  if (m.where !== undefined && pinsEdges(m.where)) {
    return null;
  }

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
    (rel.label !== undefined && rel.label.kind !== 'label') ||
    !plainDirectedRel(segment) ||
    !plainNode(start) ||
    !plainNode(far) ||
    (startLabel !== undefined && startLabel.kind !== 'label') ||
    (farLabel !== undefined && farLabel.kind !== 'label') ||
    (start.variable !== undefined && start.variable === far.variable) ||
    // A relationship NAMED LIKE AN END binds two kinds of element to one name and matches nothing (item 488's
    // collision test caught this rung counting `(:P)-[y:T]->(y)`).
    rel.variable === start.variable ||
    rel.variable === far.variable ||
    // Item 3576: an undirected hop only between unlabelled ends, where no end test can depend on the side.
    (rel.direction === 'both' && (startLabel !== undefined || farLabel !== undefined))
  ) {
    return null;
  }

  return {
    type: rel.label?.name,
    out: rel.direction !== 'in',
    both: rel.direction === 'both',
    relVar: rel.variable,
    startVar: start.variable,
    farVar: far.variable,
    startLabel: startLabel?.name,
    farLabel: farLabel?.name,
    where: m.where,
  };
};

/** The property keys an expression reads off `relVar` (`relVar.k`), for the index check. */
const relPropKeys = (e: unknown, relVar: string): string[] => {
  if (e === null || typeof e !== 'object') {
    return [];
  }

  const node = e as { kind?: unknown; variable?: unknown; key?: unknown };

  if (node.kind === 'prop' && node.variable === relVar && typeof node.key === 'string') {
    return [node.key];
  }

  return Object.values(e).flatMap((v) => relPropKeys(v, relVar));
};

/**
 * Item 3548: the hop's edges, each ONCE. A typed hop reads its type's bucket; an UNTYPED one reads `edgesById` (item
 * 3520's reason: every label bucket would visit a multi-label edge once per label). Census cB12
 * `MATCH ()-[e]->() RETURN labels(e)[0] AS t, avg(e.w)` read 2.7 s on the general path, and `e.w, count(*)` 2.0 s with
 * 18.8M objects, against ~40 ms typed.
 */
const edgesOf = (graph: Graph, type: string | undefined): Iterable<Edge> =>
  type === undefined ? graph.edgesById.values() : (graph.edgesByLabel.get(type) ?? []);

/** A label name, or `undefined` when every vertex carries it (the same test as `vacuousLabel`, on a plain name). */
const liveLabel = (graph: Graph, label: string | undefined): string | undefined =>
  label === undefined || (graph.verticesByLabel.get(label)?.size ?? 0) === graph.vertexCount
    ? undefined
    : label;

/**
 * Item 3542 / 3544: a hop's carried `WHERE` as a per-edge test (item 3285's `optionalEdgeFilterOf`: `null` declines one
 * reading anything but the relationship), with the edge keys it reads, which an INDEXED key hands back to the general
 * path at run time. No `WHERE`: no test.
 */
const carriedEdgeTest = (
  hop: EdgeHop,
): { edgeOk: EdgeTest | undefined; indexedKeys: readonly string[] } | null => {
  const edgeOk = optionalEdgeFilterOf(hop.where, hop.where === undefined ? undefined : hop.relVar, [
    hop.startVar,
    hop.farVar,
  ]);

  return edgeOk === null ? null : { edgeOk, indexedKeys: relPropKeys(hop.where, hop.relVar) };
};

type EdgeTest = NonNullable<ReturnType<typeof optionalEdgeFilterOf>>;

let edgeKeyCountRuns = 0;

/** How many times the relationship-keyed count ran: the index guard's own evidence, since it moves no answer (item 3542). */
export const edgeKeyCountRunsForTest = (): number => edgeKeyCountRuns;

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

  // Item 3574: `RETURN DISTINCT <edge key>` (ONE column, no aggregate) is the same grouping with the count dropped. Census
  // cC4 `MATCH ()-[e:E]->() RETURN DISTINCT e.w AS w` read 959 ms and 36M objects on the general path, where its
  // grouped twin `RETURN e.w AS w, count(*)` rode this rung at 55 ms.
  // ONE column: the length check below declines a wider DISTINCT.
  const distinctKey = projection.distinct;

  if (
    hop === null ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== (distinctKey ? 1 : 2)
  ) {
    return null;
  }

  const countAt = distinctKey
    ? -1
    : projection.items.findIndex(
        ({ expr }) => expr.kind === 'func' && expr.name === 'count' && expr.star && !expr.distinct,
      );
  const keyAt = distinctKey ? 0 : 1 - countAt;

  if (!distinctKey && countAt === -1) {
    return null;
  }

  const reads = freePredicateVars(projection.items[keyAt].expr);

  if (cret.projection.items[keyAt].isAgg || reads.size !== 1 || !reads.has(hop.relVar)) {
    return null;
  }

  const carried = carriedEdgeTest(hop);

  if (carried === null) {
    return null;
  }

  const { edgeOk, indexedKeys } = carried;
  const keyFn = compileExpr(projection.items[keyAt].expr);
  const keyExpr = projection.items[keyAt].expr;
  // Item 3212: a plain `r.p` key is read straight off the edge (`propOf`, the compiled `prop` node's own read).
  const directKey =
    keyExpr.kind === 'prop' && keyExpr.variable === hop.relVar ? keyExpr.key : undefined;
  const names = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    // Item 3542: an INDEXED edge key in the `WHERE` leaves the query to the general path, which can seek it.
    if (indexedKeys.some((k) => graph.edgePropertyIndex.isIndexed(k))) {
      return null;
    }

    edgeKeyCountRuns += 1;

    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const groupId = objectKeyInterner();
    const groups = new Map<unknown, { key: unknown; n: number }>();

    // Item 3099: a label every vertex carries is dropped ONCE per run (`liveLabel`), not tested per edge: on a
    // vacuous schema the two `labels.has` per edge were most of this loop (76 ms unlabelled against 350 with both).
    const startLabel = liveLabel(graph, hop.startLabel);
    const farLabel = liveLabel(graph, hop.farLabel);

    const visit = (edge: Edge, testStart: boolean): void => {
      const a = hop.out ? edge.from : edge.to;
      const b = hop.out ? edge.to : edge.from;

      if (
        (testStart && startLabel !== undefined && !a.labelSet.has(startLabel)) ||
        (farLabel !== undefined && !b.labelSet.has(farLabel))
      ) {
        return;
      }

      if (edgeOk !== undefined && !edgeOk(edge, binding, params, graph)) {
        return;
      }

      let key: unknown;

      if (directKey === undefined) {
        binding.set(hop.relVar, edge);
        key = keyFn(env);
      } else {
        key = propOf(edge, directKey);
      }

      const id = groupId(key);
      const group = groups.get(id);
      // Item 3576: an undirected hop's edge is two rows, a self-loop one.
      const rows = hop.both && edge.from !== edge.to ? 2 : 1;

      if (group === undefined) {
        groups.set(id, { key, n: rows });
      } else {
        group.n += rows;
      }
    };

    if (startLabel === undefined || hop.type === undefined) {
      // Item 3548: an UNTYPED hop takes this edge pass too, testing a live start label per edge, since the start
      // bucket's adjacency is per type.
      for (const edge of edgesOf(graph, hop.type)) {
        visit(edge, true);
      }
    } else {
      const { type } = hop;
      // Item 3212: a live start label walks ITS bucket's typed edges (each edge once: a two-label edge sits in the type's
      // bucket once), not every edge of the type with a label test per edge.
      // Item 3524: the type's bucket read directly. `edgesOfTypes(…, [hop.type])` built a one-element array per START
      // (66,685 for census bY5 `MATCH (a:Q)-[e:E]->() RETURN e.w, count(*)`), and a `for…of` a Set iterator per start
      // (50,000): `forEach` with ONE callback made before the loop allocates neither.
      const visitEdge = (edge: Edge): void => {
        visit(edge, false);
      };

      for (const v of graph.verticesByLabel.get(startLabel) ?? []) {
        (hop.out ? v.adjFrom : v.adjTo)?.get(type)?.forEach(visitEdge);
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

let edgeDistinct2Runs = 0;

/** How many two-column edge DISTINCT projections this pass answered: a test's evidence of the route (item 3582). */
export const edgeDistinct2RunsForTest = (): number => edgeDistinct2Runs;

/**
 * Item 3582: `MATCH (a)-[r:T]->(b) RETURN DISTINCT <x(r)>, <y(r)>` — TWO columns, each reading only the relationship
 * and neither aggregating — from one pass over the edges, keeping a row only when its pair is NEW under the general
 * path's own two-column DISTINCT equality (`addTwoColumnKey`, `distinctRows`' width-2 arm). Item 3574 took the
 * ONE-column form through the grouped count; census cCx4 `MATCH ()-[e:E]->() RETURN DISTINCT e.w AS w, e.w % 2 AS p`
 * built a row per edge on the general path (214-233 ms, 2.4M objects). The hop and its carried `WHERE` are
 * `edgeHopOf` / `carriedEdgeTest`'s, an indexed edge key in that `WHERE` hands the query back at run time, and an
 * undirected hop (item 3576) is admitted: multiplicity does not change a DISTINCT.
 */
export const detectEdgeTwoColumnDistinct = (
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
    !projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== 2 ||
    cret.projection.items.some((it) => it.isAgg) ||
    projection.items.some(({ expr }) => {
      const reads = freePredicateVars(expr);

      return reads.size !== 1 || !reads.has(hop.relVar);
    })
  ) {
    return null;
  }

  const carried = carriedEdgeTest(hop);

  if (carried === null) {
    return null;
  }

  const { edgeOk, indexedKeys } = carried;
  const [first, second] = projection.items.map((it) => compileExpr(it.expr));
  const [firstName, secondName] = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    if (indexedKeys.some((k) => graph.edgePropertyIndex.isIndexed(k))) {
      return null;
    }

    edgeDistinct2Runs += 1;

    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const keys = newTwoColumnKeys();
    const rows: Row[] = [];
    const startLabel = liveLabel(graph, hop.startLabel);
    const farLabel = liveLabel(graph, hop.farLabel);

    for (const edge of edgesOf(graph, hop.type)) {
      const a = hop.out ? edge.from : edge.to;
      const b = hop.out ? edge.to : edge.from;

      if (
        (startLabel !== undefined && !a.labelSet.has(startLabel)) ||
        (farLabel !== undefined && !b.labelSet.has(farLabel)) ||
        (edgeOk !== undefined && !edgeOk(edge, binding, params, graph))
      ) {
        continue;
      }

      binding.set(hop.relVar, edge);

      const x = first(env);
      const y = second(env);

      if (addTwoColumnKey(keys, x, y)) {
        rows.push({ [firstName]: x, [secondName]: y });
      }
    }

    return rows;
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
/** Item 3039: a streamed `count` / `sum` / `avg`'s answer, or `undefined` for the list-buffered reducers. */
const streamed = (name: string, sum: number, n: number): unknown => {
  if (name === 'count') {
    return n;
  }

  if (name === 'sum') {
    return sum;
  }

  if (name === 'avg') {
    return n === 0 ? null : sum / n;
  }

  return undefined;
};

let edgeAggRuns = 0;

/** How many times the edge aggregate ran: its index guard's own evidence, since it moves no answer (item 3544). */
export const edgeAggRunsForTest = (): number => edgeAggRuns;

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
    // Item 3576: an undirected hop is the grouped count's alone; this rung keys an END, whose side it would pick.
    hop.both ||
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
  const [argVar] = argReads;
  const isEnd = (v: string | undefined): boolean =>
    v !== undefined && (v === hop.startVar || v === hop.farVar);
  // Item 3136: the MIRROR shape too — keyed by the RELATIONSHIP, aggregating an END
  // (`RETURN r.w AS w, sum(z.n) AS s`, 761 ms on the general path at 200,000 nodes / fanout 8). The key is then a
  // function of the edge, computed per edge (no per-vertex key cache); the argument reads the bound end.
  // Item 3541: and an argument reading the RELATIONSHIP too (`RETURN e.x AS w, sum(e.w) AS c`), which took the
  // general path at 343 ms and 12.6M objects against the `count(*)` twin's 24 ms. Nothing then reads an end. The
  // `keyOnRel` arm's `binding.set(argVar, end)` then binds the EDGE's name to an end vertex for an instant: the
  // unconditional `binding.set(hop.relVar, edge)` before the argument is read restores it. A guard skipping that set
  // survived its mutant (item 1016), so it is not there.
  const argOnRel = argVar === hop.relVar;
  const keyOnRel = keyVar === hop.relVar && (isEnd(argVar) || argOnRel);
  const onStart = keyOnRel ? argVar === hop.startVar : keyVar === hop.startVar;

  if (
    argReads.size !== 1 ||
    cret.projection.items[keyAt].isAgg ||
    keyReads.size !== 1 ||
    keyVar === undefined ||
    argVar === undefined ||
    !(keyOnRel || (argVar === hop.relVar && isEnd(keyVar)))
  ) {
    return null;
  }

  // Item 3544: the carried `WHERE`, as the count rung applies it (item 3542).
  const carried = carriedEdgeTest(hop);

  if (carried === null) {
    return null;
  }

  const { edgeOk, indexedKeys } = carried;
  const keyFn = compileExpr(projection.items[keyAt].expr);
  const argFn = compileExpr(agg.args[0]);
  const keyExpr = projection.items[keyAt].expr;
  // Item 3161: a key that is a plain property of the END is read straight off the vertex per edge, and grouped by its
  // VALUE (a few groups), instead of caching a group per end VERTEX: that per-vertex map grows to one entry per distinct
  // end, and for the FAR end those arrive in random order (`(a:P)-[r:F]->(z) RETURN z.k, avg(r.w)` 107 ms against 42
  // grouped by the start).
  const directKey = !keyOnRel && !onStart && keyExpr.kind === 'prop' ? keyExpr.key : undefined;
  const { name } = agg;
  const names = cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    if (indexedKeys.some((k) => graph.edgePropertyIndex.isIndexed(k))) {
      return null;
    }

    edgeAggRuns += 1;

    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const groupId = objectKeyInterner();
    // Item 3039: `count` / `sum` / `avg` fold AS THEY GO (`sum` / `n`), not into a value list per group (1.6M numbers at
    // 200,000 nodes / fanout 8). Exact: `aggregateOverValues`' number path is a left fold from `0` adding `numArg(v)`
    // in list order, and the edges arrive in that same order; `count` counts the non-null values. A `sum` / `avg`
    // value that is not a plain number (a temporal, a list, a string: the finisher's special or raising cases)
    // DECLINES the whole query at run time, so the general path answers it. `min` / `max` keep the list.
    const streaming = name === 'count' || name === 'sum' || name === 'avg';
    type Group = { key: unknown; values: unknown[]; sum: number; n: number };
    const groups = new Map<unknown, Group>();
    const groupOf = new Map<Vertex, Group>();

    // Item 3099: a label every vertex carries is dropped ONCE per run (`liveLabel`), not tested per edge: on a
    // vacuous schema the two `labels.has` per edge were most of this loop (76 ms unlabelled against 350 with both).
    const startLabel = liveLabel(graph, hop.startLabel);
    const farLabel = liveLabel(graph, hop.farLabel);

    for (const edge of edgesOf(graph, hop.type)) {
      const a = hop.out ? edge.from : edge.to;
      const b = hop.out ? edge.to : edge.from;

      if (
        (startLabel !== undefined && !a.labelSet.has(startLabel)) ||
        (farLabel !== undefined && !b.labelSet.has(farLabel))
      ) {
        continue;
      }

      // Item 3544: BEFORE any group is opened, so an end with no passing edge opens none (as on the general path).
      if (edgeOk !== undefined && !edgeOk(edge, binding, params, graph)) {
        continue;
      }

      const end = onStart ? a : b;
      let group = keyOnRel || directKey !== undefined ? undefined : groupOf.get(end);

      if (directKey !== undefined) {
        const key = propOf(end, directKey);
        const id = groupId(key);

        group = groups.get(id);

        if (group === undefined) {
          group = { key, values: [], sum: 0, n: 0 };
          groups.set(id, group);
        }
      } else if (keyOnRel) {
        binding.set(hop.relVar, edge);

        const key = keyFn(env);
        const id = groupId(key);

        group = groups.get(id);

        if (group === undefined) {
          group = { key, values: [], sum: 0, n: 0 };
          groups.set(id, group);
        }

        binding.set(argVar, end);
      } else if (group === undefined) {
        binding.set(keyVar, end);

        const key = keyFn(env);
        const id = groupId(key);

        group = groups.get(id);

        if (group === undefined) {
          group = { key, values: [], sum: 0, n: 0 };
          groups.set(id, group);
        }

        groupOf.set(end, group);
      }

      binding.set(hop.relVar, edge);

      // Nullish values are dropped before the finisher, exactly as the general path's `nonNull` filter drops them.
      const value = argFn(env);

      if (isNullish(value)) {
        continue;
      }

      if (!streaming) {
        group.values.push(value);
      } else if (name === 'count') {
        group.n += 1;
      } else if (typeof value === 'number') {
        group.sum += numArg(value);
        group.n += 1;
      } else {
        return null;
      }
    }

    // Columns in PROJECTION order: column order is observable.
    return [...groups.values()].map(({ key, values, sum, n }): Row => {
      const row: Row = {};

      for (const [i, out] of names.entries()) {
        row[out] =
          i === keyAt ? key : (streamed(name, sum, n) ?? aggregateOverValues(name, values, 0));
      }

      return row;
    });
  };
};
