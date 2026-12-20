/**
 * Item 3431: `MATCH (a[:L])-[r]->(b) RETURN type(r) AS t, count(*) AS c` (either column order) — a count of the start's
 * edges grouped by relationship TYPE — as each start's per-type bucket SIZES: the edge set is already partitioned by
 * type in the adjacency index. Census S2 read 380 ms on the general path (a row per edge, `type(r)` per row).
 *
 * EXACT ONLY WHEN EVERY EDGE SITS IN EXACTLY ONE TYPE BUCKET: `type(e)` is an edge's FIRST label, while the index files
 * a multi-label edge under every label (counted twice) and an unlabelled edge under none. Checked per call, in
 * O(labels): the per-label edge counts sum to the edge count exactly when no edge has two labels or none. Otherwise the
 * rung declines (`undefined`) to the general path.
 *
 * Plain nodes, an UNTYPED relationship variable read only by `type(r)`, a directed hop, no WHERE, no window or sort.
 * Groups come in first-seen order (start order, then each start's type order); a grouped result without ORDER BY is a
 * multiset.
 */
import type { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { candidateVertexSource } from '../../graph-queries.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { plainNode } from '../hop-sides.js';

const isTypeOf = (e: unknown, relVar: string): boolean => {
  const f = e as {
    kind?: string;
    name?: string;
    args?: readonly { kind?: string; name?: string }[];
  };

  return (
    f.kind === 'func' &&
    f.name === 'type' &&
    f.args?.length === 1 &&
    f.args[0].kind === 'var' &&
    f.args[0].name === relVar
  );
};

const isCountStar = (e: unknown): boolean => {
  const f = e as { kind?: string; name?: string; star?: boolean; distinct?: boolean };

  return f.kind === 'func' && f.name === 'count' && f.star === true && f.distinct !== true;
};

/** Every edge in exactly one type bucket: the per-label counts sum to the edge count. */
const oneBucketPerEdge = (graph: Graph): boolean => {
  let total = 0;

  for (const set of graph.edgesByLabel.values()) {
    total += set.size;
  }

  return total === graph.edgesById.size;
};

/** Two items, not DISTINCT, no sort, window or GROUP BY. */
const twoItemsUnpaged = (rp: Extract<Clause, { kind: 'return' }>['projection']): boolean =>
  rp.items.length === 2 &&
  !rp.distinct &&
  (rp.orderBy?.length ?? 0) === 0 &&
  rp.skip === undefined &&
  rp.limit === undefined &&
  rp.groupBy === undefined;

/*
 * Item 3746: the per-vertex tally reads each type bucket through `forEach` and ONE module-level visitor writing into
 * `tally`. A `for (const [type, set] of byType)` destructured every Map entry into a fresh `[key, value]` array: census
 * S2 `MATCH (a:Q)-[r]->(b) RETURN type(r) AS t, count(*) AS c` built one per start vertex (66,675 a run). `forEach`
 * runs synchronously, so nothing outlives the call.
 */
let tally = new Map<string, number>();

const tallyType = (set: { readonly size: number }, type: string): void => {
  if (set.size > 0) {
    tally.set(type, (tally.get(type) ?? 0) + set.size);
  }
};

export const detectTypeGroupCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  const shape = twoClauseReturn(clauses, compiled);
  const m = shape?.first;

  if (
    shape === null ||
    m?.kind !== 'match' ||
    m.optional ||
    m.where !== undefined ||
    m.patterns.length !== 1
  ) {
    return null;
  }

  const [pattern] = m.patterns;
  const [seg] = pattern.segments;
  const rp = shape.ret.projection;

  if (
    pattern.segments.length !== 1 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    seg.rel.variable === undefined ||
    seg.rel.label !== undefined ||
    seg.rel.direction === 'both' ||
    (seg.rel.properties?.length ?? 0) > 0 ||
    seg.rel.where !== undefined ||
    seg.rel.quantifier !== undefined ||
    !plainNode(pattern.start) ||
    !plainNode(seg.node) ||
    seg.node.label !== undefined ||
    (pattern.start.label !== undefined && pattern.start.label.kind !== 'label') ||
    !twoItemsUnpaged(rp)
  ) {
    return null;
  }

  const relVar = seg.rel.variable;
  const typeAt = rp.items.findIndex((i) => isTypeOf(i.expr, relVar));
  const countAt = rp.items.findIndex((i) => isCountStar(i.expr));

  if (typeAt < 0 || countAt < 0 || typeAt === countAt) {
    return null;
  }

  const names = shape.cret.projection.items.map((i) => i.name);
  const out = seg.rel.direction === 'out';
  const startLabel = pattern.start.label;

  return (graph: Graph): Row[] | undefined => {
    if (!oneBucketPerEdge(graph)) {
      return undefined;
    }

    const counts = new Map<string, number>();

    for (const v of candidateVertexSource(graph, startLabel)) {
      const byType = out ? v.adjFrom : v.adjTo;

      if (byType === undefined) {
        continue;
      }

      tally = counts;
      byType.forEach(tallyType);
    }

    const rows: Row[] = [];

    for (const [type, n] of counts) {
      const row: Row = {};

      for (let i = 0; i < names.length; i += 1) {
        row[names[i]] = i === typeAt ? type : n;
      }

      rows.push(row);
    }

    return rows;
  };
};
