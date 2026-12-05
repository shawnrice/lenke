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

import type { Clause } from '../ast.js';
import { matchesLabel } from '../graph-queries.js';
import { edgesOfTypes, relTypeNames } from './adjacency.js';
import type { Params, Row } from './core.js';
import { detectGroupedHopCount } from './grouped-hop.js';
import { plainNode, plainRel } from './hop-sides.js';
import { hopKeyedCountStar, keyedCountRow, optionalEdgeFilterOf } from './optional-hop.js';
import { groupIndex, type ReachFn } from './shortcuts.js';
import { propOf } from './values.js';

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
  const edgeOk = optionalEdgeFilterOf(m.where, rel.variable, [start.variable, far.variable]);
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
  open ? (detectGroupedHopCount(clauses) ?? detectEdgeFilteredGroupedCount(clauses)) : null;
