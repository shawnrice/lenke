/**
 * Item 3162: ONE hop, grouped by a key of one end, counting DISTINCT vertices at the OTHER end —
 * `MATCH (a[:L])-[:T]->(z[:M]) RETURN <key of z>, count(DISTINCT a)` and its mirror `RETURN <key of a>, count(DISTINCT z)`.
 *
 * WHY A RUNG OF ITS OWN: the far-keyed fold (`detectChainGroupedFoldLevels`) folds WALK COUNTS and cannot express a
 * set, so the shape fell to the multi-level start-grouped fold (`levelWalk` + `distinctCounts` over a CSR): 103 ms at
 * 200,000 vertices / 1,200,000 E edges, against 28 for the non-DISTINCT `count(a)`.
 *
 * THE ALGORITHM: visit each vertex D on the DISTINCT side once, in CSR order, step along its CSR row to the KEY side,
 * and count D once in each group its neighbours fall in. A per-group stamp holding the last D that counted in it does
 * the dedup, so parallel edges, two neighbours in one group and a self loop each count D once. Because every D is
 * visited exactly once, "counted once per D per group" IS `count(DISTINCT D)` per group. Each key-side vertex's group
 * index is computed once and cached in an `Int32Array` by CSR index.
 *
 * THE CSR, MEASURED: the first cut walked the vertices' adjacency BOXES (`adjFrom` / `adjTo`: a `Set<Edge>` per
 * vertex, `edge.to` per edge) to avoid building one, and read 225 ms, SLOWER than the 103 it replaced. The route it
 * replaces builds the same CSR, so the cold run is no worse than before.
 *
 * Group ORDER is the walk's — unspecified (`order-is-unspecified`); a null key is a group, as on the general path.
 *
 * Declined: a WHERE, inline properties, a quantifier, an undirected hop, a path variable, a read edge variable, any
 * other aggregate or a second one, DISTINCT / ORDER BY / paging on the projection (the wrapper applies those), a key
 * reading anything but the key end, a subquery in the key.
 */
import type { Graph } from '@lenke/core';

import type { Clause, LabelExpr, NodePattern, Projection, RelPattern } from '../../ast.js';
import { relTypeNames } from '../adjacency.js';
import { twoClauseReturn } from '../clause-shape.js';
import { compileExpr } from '../core.js';
import type { CClause, CProjection, Params, Row } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars, hasSubquery } from '../expr-analysis.js';
import { plainNode, plainRel } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';
import { objectKeyInterner } from '../rows.js';
import { propOf } from '../values.js';

type Shape = {
  start: NodePattern & { variable: string };
  far: NodePattern & { variable: string };
  rel: RelPattern;
  types: string[] | undefined;
};

const labelName = (l: LabelExpr | undefined): string | undefined =>
  l?.kind === 'label' ? l.name : undefined;

const plainLabel = (n: NodePattern): boolean => n.label === undefined || n.label.kind === 'label';

/** The one plain directed hop this rung walks, or `null`. */
const hopShape = (m: Clause): Shape | null => {
  if (m.kind !== 'match' || m.optional || m.where !== undefined || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;

  if (pattern.pathVar !== undefined || pattern.segments.length !== 1) {
    return null;
  }

  const { start } = pattern;
  const [{ rel, node: far }] = pattern.segments;
  const types = relTypeNames(rel.label);
  const sv = start.variable;
  const fv = far.variable;

  if (
    !plainNode(start) ||
    !plainNode(far) ||
    !plainRel(rel) ||
    (rel.direction !== 'out' && rel.direction !== 'in') ||
    types === null ||
    sv === undefined ||
    fv === undefined ||
    sv === fv ||
    !plainLabel(start) ||
    !plainLabel(far)
  ) {
    return null;
  }

  return { start: { ...start, variable: sv }, far: { ...far, variable: fv }, rel, types };
};

const plainProjection = (projection: Projection): boolean =>
  !projection.distinct &&
  !projection.star &&
  projection.groupBy === undefined &&
  (projection.orderBy?.length ?? 0) === 0 &&
  projection.skip === undefined &&
  projection.limit === undefined &&
  projection.items.length === 2;

/** The key item's index, the key's one variable and the DISTINCT variable, or `null`. */
const itemsOf = (
  projection: Projection,
  cprojection: CProjection,
  shape: Shape,
): { keyAt: number; keyVar: string; distinctVar: string } | null => {
  if (!plainProjection(projection)) {
    return null;
  }

  const aggAt = projection.items.findIndex(
    ({ expr }) => expr.kind === 'func' && expr.name === 'count',
  );
  const agg = aggAt === -1 ? undefined : projection.items[aggAt].expr;
  const keyAt = 1 - aggAt;

  if (agg?.kind !== 'func' || !agg.distinct || agg.star || agg.args.length !== 1) {
    return null;
  }

  const [arg] = agg.args;
  const keyExpr = projection.items[keyAt].expr;
  const keyReads = freePredicateVars(keyExpr);
  const [keyVar] = keyReads;
  const ends = new Set([shape.start.variable, shape.far.variable]);
  const relVar = shape.rel.variable;

  if (
    arg.kind !== 'var' ||
    cprojection.items[keyAt].isAgg ||
    hasSubquery(keyExpr) ||
    keyReads.size !== 1 ||
    keyVar === arg.name ||
    !ends.has(keyVar) ||
    !ends.has(arg.name) ||
    (relVar !== undefined && (relVar === keyVar || relVar === arg.name))
  ) {
    return null;
  }

  return { keyAt, keyVar, distinctVar: arg.name };
};

export const detectHopDistinctEndCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const two = twoClauseReturn(clauses, compiled);
  const shape = two === null ? null : hopShape(two.first);
  const items =
    two === null || shape === null ? null : itemsOf(two.ret.projection, two.cret.projection, shape);

  if (two === null || shape === null || items === null) {
    return null;
  }

  const { start, far, rel, types } = shape;
  const { keyAt, keyVar, distinctVar } = items;
  const keyExpr = two.ret.projection.items[keyAt].expr;
  // The DISTINCT side is visited; the key side is reached across the hop. `adjFrom` holds a vertex's OUT edges.
  const distinctIsStart = distinctVar === start.variable;
  const dLabel = labelName((distinctIsStart ? start : far).label);
  const kLabel = labelName((distinctIsStart ? far : start).label);
  // Walking from the start along `->` reads out-edges; from the far end, in-edges. `<-` swaps both.
  const outward = distinctIsStart === (rel.direction === 'out');
  const directKey = keyExpr.kind === 'prop' ? keyExpr.key : undefined;
  const keyFn = compileExpr(keyExpr);
  const names = two.cret.projection.items.map((it) => it.name);

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const groupId = objectKeyInterner();
    // Walking OUT of the distinct side reads the out-CSR; walking in reads the in-CSR (`inward`).
    const { order, off, nbr } = csrFor(graph, !outward, types);
    const n = order.length;
    // Per KEY-side vertex index: its group's index, -1 not yet computed, -2 filtered out by its label.
    const groupAt = new Int32Array(n).fill(-1);
    const byId = new Map<unknown, number>();
    const keys: unknown[] = [];
    const counts: number[] = [];
    const last: number[] = [];

    for (let d = 0; d < n; d += 1) {
      if (dLabel !== undefined && !order[d].labelSet.has(dLabel)) {
        continue;
      }

      for (let e = off[d]; e < off[d + 1]; e += 1) {
        const k = nbr[e];
        let g = groupAt[k];

        if (g === -1) {
          const kv = order[k];

          if (kLabel !== undefined && !kv.labelSet.has(kLabel)) {
            g = -2;
          } else {
            let key: unknown;

            if (directKey === undefined) {
              binding.set(keyVar, kv);
              key = keyFn(env);
            } else {
              key = propOf(kv, directKey);
            }

            const id = groupId(key);
            const known = byId.get(id);

            if (known === undefined) {
              g = keys.length;
              byId.set(id, g);
              keys.push(key);
              counts.push(0);
              last.push(-1);
            } else {
              g = known;
            }
          }

          groupAt[k] = g;
        }

        // Each distinct-side vertex counts ONCE per group: parallel edges, two neighbours in one group and a self
        // loop all land here again with `last[g] === d`.
        if (g >= 0 && last[g] !== d) {
          last[g] = d;
          counts[g] += 1;
        }
      }
    }

    // Columns in PROJECTION order: column order is observable.
    return keys.map((key, g): Row => {
      const row: Row = {};

      for (const [i, out] of names.entries()) {
        row[out] = i === keyAt ? key : counts[g];
      }

      return row;
    });
  };
};
