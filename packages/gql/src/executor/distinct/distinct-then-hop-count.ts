/**
 * Item 3441: `MATCH <plain chain to b> WITH DISTINCT b MATCH (b)-[:T]->(c) RETURN count(*)` is the sum, over the
 * DISTINCT reached set of `b`, of each vertex's `T` degree in the hop's direction: one reached-set expansion (item
 * 3090's) and a run length per kept vertex. The general path built the first match's rows (2.7M at 200,000 vertices /
 * fanout 8), deduplicated them, and re-expanded every survivor: 758 ms, where the reached set alone reads ~29.
 *
 * EXACT. `WITH DISTINCT b` leaves one row per reached vertex, and the second `MATCH` is a separate clause, so its hop
 * carries no edge-uniqueness tie to the first: each survivor contributes exactly its degree. An undirected hop reads
 * item 3125's SYMMETRIC table, whose run length counts a self-loop once, `expand`'s rule.
 *
 * Admitted: the first `MATCH` as item 3090's plain chain (any direction, one named type per segment, no `WHERE`); a
 * `WITH DISTINCT` of exactly the bare far variable, with no `WHERE`, sort or page; a second `MATCH`, not optional, no
 * `WHERE`, one path from a BARE reference of `b` over one plain hop of one named type to a plain, unlabelled node that is
 * not `b`; and a lone `RETURN count(*)`.
 */
import type { Clause } from '../../ast.js';
import { UNDIRECTED_MARK } from '../chain-shape.js';
import type { CClause } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { plainNode, plainRel } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';
import { chainStepsOf, reachedSet } from './undirected-distinct-count.js';

/** The second `MATCH`'s one hop out of `b`: its type and direction, or `null`. */
const hopOutOf = (
  m: Clause,
  b: string,
): { readonly type: string; readonly direction: 'out' | 'in' | 'both' } | null => {
  if (m.kind !== 'match' || m.optional || m.where !== undefined || m.patterns.length !== 1) {
    return null;
  }

  const [p] = m.patterns;
  const { start } = p;
  const [seg] = p.segments;

  if (
    p.segments.length !== 1 ||
    p.pathVar !== undefined ||
    (p.selector ?? 'walk') !== 'walk' ||
    start.variable !== b ||
    start.label !== undefined ||
    !plainNode(start) ||
    !plainRel(seg.rel) ||
    seg.rel.variable !== undefined ||
    seg.rel.label?.kind !== 'label' ||
    !plainNode(seg.node) ||
    seg.node.label !== undefined ||
    seg.node.variable === b
  ) {
    return null;
  }

  return { type: seg.rel.label.name, direction: seg.rel.direction };
};

const isLoneStarCount = (ret: Clause): boolean => {
  if (ret.kind !== 'return') {
    return false;
  }

  const p = ret.projection;
  const [item] = p.items;
  const e = item?.expr;

  return (
    p.items.length === 1 &&
    !p.distinct &&
    !p.star &&
    p.groupBy === undefined &&
    p.having === undefined &&
    (p.orderBy?.length ?? 0) === 0 &&
    p.skip === undefined &&
    p.limit === undefined &&
    e?.kind === 'func' &&
    e.name.toLowerCase() === 'count' &&
    e.star &&
    !e.distinct
  );
};

export const detectDistinctThenHopCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const [m1, w, m2, ret] = clauses;
  const [, , , cret] = compiled;

  if (
    clauses.length !== 4 ||
    w?.kind !== 'with' ||
    cret?.kind !== 'return' ||
    !isLoneStarCount(ret)
  ) {
    return null;
  }

  const chain = chainStepsOf(m1);
  const wp = w.projection;
  const [only] = wp.items;

  if (
    chain === null ||
    !wp.distinct ||
    wp.star ||
    wp.items.length !== 1 ||
    w.where !== undefined ||
    (wp.orderBy?.length ?? 0) > 0 ||
    wp.skip !== undefined ||
    wp.limit !== undefined ||
    only.expr.kind !== 'var' ||
    only.expr.name !== chain.far ||
    (only.alias !== undefined && only.alias !== chain.far)
  ) {
    return null;
  }

  const hop = hopOutOf(m2, chain.far);

  if (hop === null) {
    return null;
  }

  const outName = cret.projection.items[0].name;
  const { steps, startLabel } = chain;

  return (graph) => {
    const reached = reachedSet(graph, steps, startLabel);
    const { off } =
      hop.direction === 'both'
        ? csrFor(graph, false, [`${UNDIRECTED_MARK}${hop.type}`])
        : csrFor(graph, hop.direction === 'in', [hop.type]);
    let total = 0;

    for (let v = 0; v < reached.length; v += 1) {
      if (reached[v] === 1) {
        total += off[v + 1] - off[v];
      }
    }

    return [{ [outName]: total }];
  };
};
