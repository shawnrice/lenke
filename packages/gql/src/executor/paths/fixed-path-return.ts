/**
 * Item 3321: `MATCH p = <1-3 plain directed single-type hops> [WHERE …] RETURN p [AS q]` builds each row's `Path`
 * directly from the walk. A READ path variable sends a fixed hop to `walkSegments`, which copies the accumulated step
 * list at every hop (`[...pathAcc.steps, step]`), copies the binding `Map` per hop and runs a generator per row:
 * `MATCH p = (a:Q)-[:E]->(b) RETURN p` read 291 ms at 200,000 vertices / fanout 8 (3.2 KB allocated per row, item 3318's
 * probe, M10), against 78 for a direct loop building the same `Path`s.
 *
 * THE SAME ROWS: the walk is the pattern's own (start label bucket, then each node's typed adjacency, the far label
 * tested per node), so the row multiset is the general path's; a fixed-length pattern is a WALK (item 3298), and
 * `chainOf` refuses a node named twice. The WHERE is evaluated on EVERY row with every chain variable bound, as the
 * general path filters, so a raising WHERE raises here too (items 3313/3314).
 */
import type { Graph, Vertex } from '@lenke/core';
import { Path } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes } from '../adjacency.js';
import { twoClauseReturn } from '../clause-shape.js';
import { compileExpr } from '../core.js';
import type { CClause, Params, Row } from '../core.js';
import { mentionsName } from '../expr-analysis.js';
import { chainOf } from '../paging/hop-page-topk.js';
import { asTruth } from '../scalars.js';

export const detectFixedPathReturn = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[]) | null => {
  const shape = twoClauseReturn(clauses, compiled);
  const m = shape?.first;
  const [, ret] = clauses;

  if (
    shape === null ||
    m?.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    ret?.kind !== 'return'
  ) {
    return null;
  }

  const [pattern] = m.patterns;
  const { pathVar } = pattern;
  const proj = ret.projection;
  const [item] = proj.items;

  if (
    pathVar === undefined ||
    (pattern.selector !== undefined && pattern.selector !== 'walk') ||
    proj.items.length !== 1 ||
    proj.distinct ||
    proj.star ||
    proj.orderBy !== undefined ||
    proj.skip !== undefined ||
    proj.limit !== undefined ||
    item.expr.kind !== 'var' ||
    item.expr.name !== pathVar
  ) {
    return null;
  }

  // `chainOf` refuses any path variable; the chain itself is what it checks.
  const hops = chainOf({ ...pattern, pathVar: undefined });
  const a = pattern.start.variable;

  if (
    hops === null ||
    a === undefined ||
    hops.some((h) => h.variable === pathVar) ||
    a === pathVar ||
    // A WHERE reading the PATH (`length(p) > 1`) would find it unbound mid-walk.
    (m.where !== undefined && mentionsName(m.where, pathVar))
  ) {
    return null;
  }

  const where = m.where === undefined ? undefined : compileExpr(m.where);
  const [{ name }] = shape.cret.projection.items;
  const startLabel = pattern.start.label?.kind === 'label' ? pattern.start.label.name : undefined;
  const last = hops.length - 1;

  return (graph, params) => {
    const rows: Row[] = [];
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const steps: { edge: unknown; vertex: Vertex }[] = [];
    let origin: Vertex | undefined;

    const walk = (v: Vertex, h: number): void => {
      const { types, out, label, variable } = hops[h];

      for (const e of edgesOfTypes(out ? v.adjFrom : v.adjTo, types)) {
        const w = out ? e.to : e.from;

        if (label !== undefined && !matchesLabel(w, label)) {
          continue;
        }

        if (variable !== undefined) {
          binding.set(variable, w);
        }

        steps[h] = { edge: e, vertex: w };

        if (h < last) {
          walk(w, h + 1);
        } else if (where === undefined || asTruth(where(env)) === true) {
          rows.push({ [name]: Path.fromSteps(origin!, steps.slice(0, h + 1) as never) });
        }
      }
    };

    const starts: Iterable<Vertex> =
      startLabel === undefined
        ? graph.verticesById.values()
        : (graph.verticesByLabel.get(startLabel) ?? []);

    for (const s of starts) {
      origin = s;
      binding.set(a, s);
      walk(s, 0);
    }

    return rows;
  };
};
