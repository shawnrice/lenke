// Item 2803: a ROW-RETURNING one-segment quantified hop, `MATCH (a…)-[:T]->{m,n}(y…) RETURN <reads y>`,
// enumerated over the cached CSR instead of the general matcher.
//
// WHY A RUNG AND NOT A TWEAK. The bench row `project var-length 1-3 hops + start filter [ENUMERATES]`
// read 231 ms in TS against native's 26.8 — ~670 ns a row over ~344,000 rows — and items 733/735/736
// profiled the general matcher on it as "three comparable thirds, no hot spot": the walk, the binding
// and the yield. No small change moves that, so this replaces all three for the shape it admits: a
// depth-first walk over integer CSR tables, ONE reused binding, and `projectRow` per emitted path.
//
// THE SEMANTICS IT MUST KEEP.
//   - One row PER PATH, not per endpoint: a far vertex reached by three paths yields three rows.
//   - TRAIL (lenke's default restrictor, `ast.ts`) forbids a repeated EDGE. Over one edge type in one
//     direction an edge is identified by its CSR POSITION `k` — each directed edge occupies exactly one
//     slot of the source's adjacency — so "no repeated edge" is "no repeated k on the stack". Parallel
//     edges are distinct slots and so distinct edges, and a self-loop is one slot, usable once.
//   - WALK (explicit) allows repeats; ACYCLIC and SIMPLE restrict NODES and are declined.
//   - Only the ENDPOINT carries the far label; interior vertices of a quantified hop are unconstrained.
//   - Row order is the walk's, which the cross-engine contract leaves unspecified (a multiset).
//
// WHEN IT DECLINES AT RUN TIME. A cold CSR build is O(|V| + |E|), which a narrow start filter's handful
// of seeds may never repay, so the tables are used only when already built or when the shape's ask
// history says a build amortizes (items 1889/2093's policy, under `csrHopRoute`'s key for these tables).
// Otherwise it returns `null` and the general matcher answers, exactly as before this item.
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, LabelExpr, Segment } from '../../ast.js';
import { candidateVertices, matchesLabel } from '../../graph-queries.js';
import { onePatternMatchReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { csrAskedBefore, csrFor, csrIsBuilt } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import { plainNode } from '../hop-sides.js';
import { vacuousLabel } from '../labels.js';
import type { RowsFn } from '../match/hop-projection.js';
import { seekedSeeds } from '../matching.js';
import { inlineHolds } from '../routes/inline-gate.js';
import { plainRowProjection, projectRow } from '../rows.js';
import { gateWith } from '../shortcuts.js';

/** Everything the walk reads, so the recursive step takes one argument. */
type Walk = {
  readonly off: Int32Array;
  readonly nbr: Int32Array;
  readonly order: readonly Vertex[];
  readonly min: number;
  readonly max: number;
  readonly trail: boolean;
  readonly farLabel: LabelExpr | undefined;
  /** The CSR positions of the edges on the current path, `stack[0..depth)`. */
  readonly stack: Int32Array;
  readonly emit: (far: Vertex) => void;
};

const usedOnPath = (w: Walk, depth: number, k: number): boolean => {
  for (let i = 0; i < depth; i += 1) {
    if (w.stack[i] === k) {
      return true;
    }
  }

  return false;
};

const descend = (w: Walk, v: number, depth: number): void => {
  const end = w.off[v + 1];

  for (let k = w.off[v]; k < end; k += 1) {
    if (w.trail && usedOnPath(w, depth, k)) {
      continue;
    }

    const n = w.nbr[k];
    const d = depth + 1;

    w.stack[depth] = k;

    if (d >= w.min && (w.farLabel === undefined || matchesLabel(w.order[n], w.farLabel))) {
      w.emit(w.order[n]);
    }

    if (d < w.max) {
      descend(w, n, d);
    }
  }
};

/**
 * The hop this rung admits: one typed relationship in one direction, a finite quantifier from at least
 * one, nothing on the relationship to test, and a plain far node. Extracted for the complexity cap.
 */
const quantifiedHop = (
  seg: Segment,
): { readonly min: number; readonly max: number; readonly type: string } | null => {
  const { rel, node } = seg;
  const q = rel.quantifier;

  if (q?.max === undefined || q.max === null || q.min < 1 || q.max < q.min) {
    return null;
  }

  if (
    seg.hopFrom !== undefined ||
    seg.hopTo !== undefined ||
    rel.variable !== undefined ||
    (rel.properties?.length ?? 0) > 0 ||
    rel.where !== undefined ||
    rel.label?.kind !== 'label' ||
    (rel.direction !== 'out' && rel.direction !== 'in') ||
    !plainNode(node)
  ) {
    return null;
  }

  return { min: q.min, max: q.max, type: rel.label.name };
};

export const detectVarLengthProjection = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const matchRet = onePatternMatchReturn(clauses, compiled);

  if (matchRet === null) {
    return null;
  }

  const { m, ret, cm, cret } = matchRet;

  if (m.where !== undefined) {
    return null;
  }

  const [pattern] = m.patterns;

  if (
    pattern.pathVar !== undefined ||
    pattern.segments.length !== 1 ||
    (pattern.selector !== undefined && pattern.selector !== 'walk')
  ) {
    return null;
  }

  const mode = pattern.mode ?? 'trail';

  if (mode !== 'trail' && mode !== 'walk') {
    return null;
  }

  const [seg] = pattern.segments;
  const q = quantifiedHop(seg);

  if (q === null) {
    return null;
  }

  const { rel, node: far } = seg;

  const farVar = far.variable;

  if (farVar === undefined || farVar === pattern.start.variable) {
    return null;
  }

  const { projection } = cret;

  if (
    !plainRowProjection(ret.projection) ||
    projection.aggregating ||
    projection.items.length === 0
  ) {
    return null;
  }

  for (const item of ret.projection.items) {
    for (const name of freePredicateVars(item.expr)) {
      if (name !== farVar) {
        return null;
      }
    }
  }

  const startPred = gateWith(pattern.start, undefined);

  if (startPred === null) {
    return null;
  }

  const { min, max, type } = q;
  const startLabel = pattern.start.label;
  const farLabelExpr = far.label;
  const inward = rel.direction === 'in';
  const types = [type];
  const key = `hop:${inward ? '<' : '>'}${type}`;
  const trail = mode === 'trail';

  // The compiled start node, whose predicate an index may serve (item 2820).
  const startNode =
    startPred !== undefined && cm.kind === 'match' && cm.patterns.length === 1
      ? cm.patterns[0].start
      : undefined;

  return (graph: Graph, params: Params): Row[] | null => {
    // AN INDEX-SEEKABLE START DECLINES (item 2820): this rung scans every start candidate and tests the predicate,
    // where the general matcher seeks — `(a:Person WHERE element_id(a) = $k)-[:KNOWS]->{1,2}(b) RETURN b.k` read
    // 7,095 us here against 43 us for the clause spelling the general matcher answers, a 164x spelling gap.
    if (startNode !== undefined && seekedSeeds(graph, startNode, new Map(), params) !== undefined) {
      return null;
    }

    if (!csrIsBuilt(graph, inward, types) && !csrAskedBefore(graph, key)) {
      return null;
    }

    const { off, nbr, order, idx } = csrFor(graph, inward, types);
    const binding = new Map<string, unknown>();
    const out: Row[] = [];
    const farLabel =
      farLabelExpr !== undefined &&
      !(farLabelExpr.kind === 'label' && vacuousLabel(graph, farLabelExpr))
        ? farLabelExpr
        : undefined;
    const walk: Walk = {
      off,
      nbr,
      order,
      min,
      max,
      trail,
      farLabel,
      stack: new Int32Array(max),
      emit: (v: Vertex): void => {
        binding.set(farVar, v);
        out.push(projectRow(projection, binding, params, graph));
      },
    };

    for (const a of candidateVertices(graph, startLabel)) {
      if (!inlineHolds(startPred, a, binding, params, graph)) {
        continue;
      }

      const at = idx.get(a);

      if (at !== undefined) {
        descend(walk, at, 0);
      }
    }

    return out;
  };
};
