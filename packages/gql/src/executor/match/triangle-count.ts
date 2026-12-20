/**
 * Item 3502: `count(*)` of a pattern whose single-hop legs (item 3501's `legsOf`) join THREE node variables pairwise —
 * a triangle with any number of legs on each side. Census D12 `MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c),
 * (a)-[:F]->(b) RETURN count(*)` (two closing hops: E and F on `a–b`, E on `b–c`, F on `a–c`) ran the general join,
 * 2.3 s at 200,000 nodes / fanout 8.
 *
 * THE COUNT: the engine counts WALKS (item 3298), so a binding of `x`, `y`, `z` (possibly the same vertex) counts the
 * product, over every leg, of that leg's edges between its two bound vertices. Summed:
 *
 *     Σ_x Σ_y M_xy(x, y) · Σ_z M_yz(y, z) · M_xz(x, z)
 *
 * where `M_pq` is the product over the legs between `p` and `q` of their edge multiplicities. Per `x`, the `x–y` and
 * `x–z` products are tallied from `x`'s own buckets (a vertex with no edge on a leg contributes nothing); per `y` that
 * survives, its `y–z` legs are walked. Labels on the three variables are tested; anything but plain, directed,
 * single-type legs declines, as does a fourth variable or a pair with no leg (a path, not a triangle: item 3499's
 * shape).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, LabelExpr, NodePattern } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { relTypeNames } from '../adjacency.js';
import type { Params, Row } from '../core.js';
import { plainNode, plainRel } from '../hop-sides.js';
import { countStarColumn } from '../shortcuts.js';

/** A leg from `u` to `v` of one edge type (the edge points from `u`'s vertex to `v`'s). */
type Leg = { readonly u: string; readonly v: string; readonly type: string };

/** The legs of a one-match clause list's single-hop patterns, the labels per variable, or `null`. */
const legsAndLabels = (m: Clause): { legs: Leg[]; labels: Map<string, LabelExpr[]> } | null => {
  if (m.kind !== 'match' || m.optional || m.where !== undefined) {
    return null;
  }

  const legs: Leg[] = [];
  const labels = new Map<string, LabelExpr[]>();
  const note = (n: NodePattern): string | null => {
    if (
      n.variable === undefined ||
      !plainNode(n) ||
      (n.label !== undefined && n.label.kind !== 'label')
    ) {
      return null;
    }

    const list = labels.get(n.variable) ?? [];

    if (n.label !== undefined) {
      list.push(n.label);
    }

    labels.set(n.variable, list);

    return n.variable;
  };

  for (const p of m.patterns) {
    const [seg] = p.segments;
    const types = seg === undefined ? null : relTypeNames(seg.rel.label);
    const from = note(p.start);
    const to = seg === undefined ? null : note(seg.node);

    if (
      p.segments.length !== 1 ||
      p.pathVar !== undefined ||
      (p.selector !== undefined && p.selector !== 'walk') ||
      !plainRel(seg.rel) ||
      seg.rel.variable !== undefined ||
      seg.rel.direction === 'both' ||
      types === undefined ||
      types === null ||
      types.length !== 1 ||
      from === null ||
      to === null ||
      from === to
    ) {
      return null;
    }

    legs.push(
      seg.rel.direction === 'out'
        ? { u: from, v: to, type: types[0] }
        : { u: to, v: from, type: types[0] },
    );
  }

  return { legs, labels };
};

/** The legs between `p` and `q`, each with whether it is read OUT of `p` (the edge points away from `p`). */
const between = (legs: readonly Leg[], p: string, q: string): { type: string; out: boolean }[] =>
  legs.flatMap((l): { type: string; out: boolean }[] => {
    if (l.u === p && l.v === q) {
      return [{ type: l.type, out: true }];
    }

    return l.u === q && l.v === p ? [{ type: l.type, out: false }] : [];
  });

/**
 * `into` (cleared) = for each vertex `q` reached from `p` along EVERY one of `sides`, the product of its per-side edge
 * counts. The first side seeds the tally; each later side multiplies it, so a vertex missing from any side is dropped.
 */
const tallyInto = (
  into: Map<Vertex, number>,
  scratch: Map<Vertex, number>,
  p: Vertex,
  sides: readonly { type: string; out: boolean }[],
): void => {
  into.clear();

  for (const [i, side] of sides.entries()) {
    const edges = (side.out ? p.adjFrom : p.adjTo)?.get(side.type);
    const target = i === 0 ? into : scratch;

    target.clear();

    for (const e of edges ?? []) {
      const q = side.out ? e.to : e.from;

      target.set(q, (target.get(q) ?? 0) + 1);
    }

    if (i > 0) {
      for (const [q, n] of into) {
        const m = scratch.get(q);

        if (m === undefined) {
          into.delete(q);
        } else {
          into.set(q, n * m);
        }
      }
    }
  }
};

/** Every label holds — a loop, not `.every((l) => …)`, which would make an arrow per vertex (item 3493). */
const passes = (v: Vertex, labels: readonly LabelExpr[] | undefined): boolean => {
  for (const l of labels ?? []) {
    if (!matchesLabel(v, l)) {
      return false;
    }
  }

  return true;
};

export const detectTriangleCount = (
  clauses: readonly Clause[],
): ((graph: Graph, params: Params) => Row[]) | null => {
  const [m, ret] = clauses;

  if (
    clauses.length !== 2 ||
    ret?.kind !== 'return' ||
    ret.projection.skip !== undefined ||
    ret.projection.limit !== undefined
  ) {
    return null;
  }

  const parsed = m === undefined ? null : legsAndLabels(m);
  const column = countStarColumn(ret.projection);

  if (parsed === null || column === null) {
    return null;
  }

  const { legs, labels } = parsed;
  const vars = [...labels.keys()];

  if (vars.length !== 3) {
    return null;
  }

  const [x, y, z] = vars;
  const xy = between(legs, x, y);
  const xz = between(legs, x, z);
  const yz = between(legs, y, z);

  if (xy.length === 0 || xz.length === 0 || yz.length === 0) {
    return null;
  }

  const [lx, ly, lz] = [labels.get(x), labels.get(y), labels.get(z)];

  return (graph) => {
    const mxy = new Map<Vertex, number>();
    const mxz = new Map<Vertex, number>();
    const myz = new Map<Vertex, number>();
    const scratch = new Map<Vertex, number>();
    let total = 0;

    for (const a of graph.vertices) {
      if (!passes(a, lx)) {
        continue;
      }

      tallyInto(mxy, scratch, a, xy);

      if (mxy.size === 0) {
        continue;
      }

      tallyInto(mxz, scratch, a, xz);

      if (mxz.size === 0) {
        continue;
      }

      for (const [b, nab] of mxy) {
        if (!passes(b, ly)) {
          continue;
        }

        tallyInto(myz, scratch, b, yz);

        for (const [c, nbc] of myz) {
          const nac = mxz.get(c);

          if (nac !== undefined && passes(c, lz)) {
            total += nab * nbc * nac;
          }
        }
      }
    }

    return [{ [column]: total }];
  };
};
