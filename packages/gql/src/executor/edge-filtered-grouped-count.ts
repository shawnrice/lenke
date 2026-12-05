/**
 * Item 3285: the REQUIRED twin of item 2993. `MATCH (a[:L])-[r:T]->(b[:M]) WHERE <reads only r> RETURN <a|b>.k AS g,
 * count(*) AS c` (either item order; `count(b)` too, which a required match never nulls) as one walk over each start's
 * typed edges: an edge counts when its far end fits `M` and it passes the test, and the group is the start's key (the
 * passing degree, added once) or each passing edge's far key. A start with NO passing edge opens no group, which is
 * the one difference from the OPTIONAL rung's null-padded row.
 *
 * No rung took the shape: `detectGroupedHopCount` refuses any read of the relationship variable, so the general path
 * bound and filtered a row per edge. `MATCH (a:Q)-[r:E]->(b) WHERE r.w > 2 RETURN a.k, count(*)` read 242 ms at
 * 200,000 vertices / fanout 8, against 12.5 for the OPTIONAL spelling.
 *
 * Directed hops only (an undirected self-loop's multiplicity is the general path's to decide); a simple start label;
 * plain ends; no page, sort, DISTINCT or `LET`. The filter, the projection reader and the grouping are the OPTIONAL
 * rung's own (`optionalEdgeFilterOf`, `hopKeyedCountStar`, `groupIndex`), so both rungs agree on what passes and on
 * which keys are equal.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr } from '../ast.js';
import { candidateVertexSource, expand, matchesLabel } from '../graph-queries.js';
import type { Adjacency } from '../graph-queries.js';
import { edgesOfTypes, relTypeNames } from './adjacency.js';
import { aggregateOverValues } from './core.js';
import type { CClause, Params, Row } from './core.js';
import { detectGroupedHopCount, plainOneHop, relVarInert } from './grouped-hop.js';
import { plainNode, plainRel } from './hop-sides.js';
import { hopKeyedCountStar, keyedCountRow, optionalEdgeFilterOf } from './optional-hop.js';
import { objectKeyInterner } from './rows.js';
import {
  groupedAccs,
  groupedSortApplier,
  groupIndex,
  refsOnlyVar,
  type ReachFn,
} from './shortcuts.js';
import { detectStartGroupedVarLengthCount } from './start-grouped-var-length.js';
import { isNullish, propOf } from './values.js';

export const detectEdgeFilteredGroupedCount = (clauses: readonly Clause[]): ReachFn | null => {
  if (clauses.length !== 2) {
    return null;
  }

  const [m, ret] = clauses;

  if (
    m.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    ret.kind !== 'return' ||
    m.where === undefined
  ) {
    return null;
  }

  const [pattern] = m.patterns;

  if (pattern.pathVar !== undefined || pattern.segments.length !== 1) {
    return null;
  }

  const { start } = pattern;
  const [{ rel, node: far }] = pattern.segments;
  const { label } = start;

  if (
    !plainNode(start) ||
    !plainNode(far) ||
    !plainRel(rel) ||
    rel.direction === 'both' ||
    start.variable === undefined ||
    (label !== undefined && label.kind !== 'label')
  ) {
    return null;
  }

  const types = relTypeNames(rel.label);
  const edgeOk = pinsEdges(m.where)
    ? null
    : optionalEdgeFilterOf(m.where, rel.variable, [start.variable, far.variable]);
  const picked = hopKeyedCountStar(ret.projection, start.variable, far.variable);

  if (types === null || edgeOk === null || edgeOk === undefined || picked === null) {
    return null;
  }

  const { keyProp, onFar } = picked;
  const out = rel.direction === 'out';
  const farLabel = far.label;
  const name = label?.name;

  return (graph: Graph, params: Params): Row[] => {
    const groups = groupIndex();
    const binding = new Map<string, unknown>();
    const starts: Iterable<Vertex> =
      name === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(name) ?? []);

    for (const vertex of starts) {
      let d = 0;

      for (const edge of edgesOfTypes(out ? vertex.adjFrom : vertex.adjTo, types)) {
        const other = out ? edge.to : edge.from;

        if (
          (farLabel !== undefined && !matchesLabel(other, farLabel)) ||
          !edgeOk(edge, binding, params, graph)
        ) {
          continue;
        }

        if (onFar) {
          groups.bump(propOf(other, keyProp) ?? null, 1, other);
        } else {
          d += 1;
        }
      }

      if (d > 0) {
        groups.bump(propOf(vertex, keyProp) ?? null, d, vertex);
      }
    }

    // Column order is observable: the projection's own order, either way round.
    return groups.slots.map((s) => keyedCountRow(picked, s.key, s.n));
  };
};

/**
 * The `groupHopShortcut` slot (item 3285): item 3046's far-keyed fold, when it admits the shape, leaves the slot empty;
 * else `detectGroupedHopCount`, else this file's edge-filtered walk for the relationship-only `WHERE` it refuses.
 */
export const groupedHopOrEdgeFiltered = (
  clauses: readonly Clause[],
  open: boolean,
): ReachFn | null =>
  open
    ? (detectGroupedHopCount(clauses) ??
      detectEdgeFilteredGroupedCount(clauses) ??
      // Item 3294: a start-keyed quantified hop of depth <= 2.
      detectStartGroupedVarLengthCount(clauses))
    : null;

/**
 * Item 3286: the same edge-filtered walk for a grouped AGGREGATE, `MATCH (a[:L])-[r:T]->(b[:M]) WHERE <reads only r>
 * RETURN <a|b>.k AS g, <aggregates over a or b…> [ORDER BY …]`. `detectGroupedHopAggregate` refuses the relationship
 * read and an aggregate over the NON-keyed end, so `WHERE r.w > 2 RETURN a.k, sum(b.n)` reached no rung (297 ms at
 * 200,000 vertices / fanout 8).
 *
 * Each passing edge binds both ends and steps the accumulators `groupedAccs` built — the engine's own folds and its own
 * `aggregateOverValues`, so a non-number, a null and an empty group are decided where they always are. The walk is
 * `candidateVertexSource` then `expand`, the general path's own visit order. An edge filter cannot seed a vertex index,
 * so the values aggregates are admitted (`unfiltered`), except `collect`, whose element order a far-anchored plan could
 * change (its order is unspecified, item 2404, but a rung need not be the one to change it).
 */
export const detectEdgeFilteredGroupedAggregate = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ReachFn | null => {
  const [m, ret] = clauses;
  const [, cret] = compiled;

  if (
    clauses.length !== 2 ||
    m.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    m.where === undefined ||
    ret.kind !== 'return' ||
    cret?.kind !== 'return'
  ) {
    return null;
  }

  const proj = cret.projection;
  const hop = plainOneHop(m.patterns[0]);

  if (
    hop === null ||
    proj.star ||
    proj.distinct ||
    // AT LEAST ONE AGGREGATE: `groupedAccs` accepts a lone key, and `RETURN a.n` is a projection, not a grouping (the
    // edge-id pin tests caught this rung collapsing duplicate rows).
    proj.items.length < 2 ||
    proj.having !== undefined ||
    proj.skip !== undefined ||
    proj.limit !== undefined
  ) {
    return null;
  }

  const { start, rel, far } = hop;
  const { label } = start;
  const ends = [start.variable, far.variable];
  const types = relTypeNames(rel.label);

  if (
    types === null ||
    rel.direction === 'both' ||
    !plainNode(start) ||
    !plainNode(far) ||
    start.variable === undefined ||
    (label !== undefined && label.kind !== 'label') ||
    !relVarInert(rel.variable, ends, ret.projection, undefined)
  ) {
    return null;
  }

  const edgeOk = pinsEdges(m.where) ? null : optionalEdgeFilterOf(m.where, rel.variable, ends);
  const picked = groupedAccs(ret.projection.items, proj.items, null, true);

  if (edgeOk === null || edgeOk === undefined || picked === null) {
    return null;
  }

  const { accs, keyExpr, keyCol } = picked;
  const onStart = keyExpr.variable === start.variable;
  const readsAnEnd = (e: Expr): boolean => ends.some((v) => v !== undefined && refsOnlyVar(e, v));

  if (
    (!onStart && keyExpr.variable !== far.variable) ||
    accs.some(
      (a) =>
        a.kind !== 'rows' &&
        (!readsAnEnd(a.argExpr) || (a.kind === 'values' && a.name.startsWith('collect'))),
    )
  ) {
    return null;
  }

  const keyAt = ret.projection.items.findIndex((i) => i.expr === keyExpr);
  const applySort = groupedSortApplier(
    ret.projection.orderBy ?? [],
    proj.items.map((i) => i.name),
    keyCol,
    keyExpr,
  );

  if (applySort === null) {
    return null;
  }

  const adjacency: Adjacency = {
    direction: rel.direction,
    ...(rel.label ? { label: rel.label } : {}),
  };
  const farLabel = far.label;
  const { key } = keyExpr;

  return (graph, params) => {
    const slots: { readonly key: unknown; n: number; readonly state: unknown[] }[] = [];
    const bySeen = new Map<unknown, (typeof slots)[number]>();
    const groupId = objectKeyInterner();
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };

    for (const v of candidateVertexSource(graph, label)) {
      for (const { edge, node } of expand(graph, v, adjacency)) {
        if (
          (farLabel !== undefined && !matchesLabel(node, farLabel)) ||
          !edgeOk(edge, binding, params, graph)
        ) {
          continue;
        }

        const keyed = onStart ? v : node;
        const raw = propOf(keyed, key);
        const id = groupId(raw);
        let slot = bySeen.get(id);

        if (slot === undefined) {
          slot = { key: raw, n: 0, state: accs.map((a) => accInit(a)) };
          bySeen.set(id, slot);
          slots.push(slot);
        }

        slot.n += 1;
        binding.set(start.variable!, v);

        if (far.variable !== undefined) {
          binding.set(far.variable, node);
        }

        stepAccs(accs, slot.state, env);
      }
    }

    return applySort(slots.map((slot) => finishRow(accs, slot, keyAt, keyCol)));
  };
};

export type Acc = NonNullable<ReturnType<typeof groupedAccs>>['accs'][number];

export const accInit = (a: Acc): unknown => {
  if (a.kind === 'fold') {
    return a.fold.init();
  }

  return a.kind === 'values' ? [] : 0;
};

export const stepAccs = (
  accs: readonly Acc[],
  state: unknown[],
  env: { binding: Map<string, unknown>; params: Params; graph: Graph },
): void => {
  for (let i = 0; i < accs.length; i += 1) {
    const a = accs[i];

    if (a.kind === 'rows') {
      continue;
    }

    const value = a.argFn(env);

    if (isNullish(value)) {
      continue;
    }

    if (a.kind === 'values') {
      (state[i] as unknown[]).push(value);
    } else {
      state[i] = a.fold.step(state[i], value);
    }
  }
};

export const finishRow = (
  accs: readonly Acc[],
  slot: { readonly key: unknown; readonly n: number; readonly state: unknown[] },
  keyAt: number,
  keyCol: string,
): Row => {
  const row: Row = {};

  for (let i = 0; i < accs.length; i += 1) {
    const a = accs[i];

    if (i === keyAt) {
      row[keyCol] = slot.key;
    } else if (a.kind === 'rows') {
      row[a.out] = slot.n;
    } else if (a.kind === 'values') {
      row[a.out] = aggregateOverValues(a.name, slot.state[i] as unknown[], a.frac);
    } else {
      row[a.out] = a.fold.finish(slot.state[i]);
    }
  }

  return row;
};

/**
 * Does the edge test name an edge's id (`element_id(r)` / `id(r)`)? Then the general path PINS those edges by id
 * (item 621's edge-id seed) instead of scanning, and both rungs here decline rather than walk every edge.
 */
const pinsEdges = (e: unknown): boolean => {
  if (e === null || typeof e !== 'object') {
    return false;
  }

  const node = e as { kind?: unknown; name?: unknown };

  if (node.kind === 'func' && (node.name === 'element_id' || node.name === 'id')) {
    return true;
  }

  return Object.values(e).some(pinsEdges);
};
