/**
 * Item 3294: `MATCH (a[:L])-[:T]->{m,n}(b[:M]) RETURN a.k AS g, count(*) AS c` (either item order; `count(b)` too, a
 * quantified end is never null), `0 <= m <= n <= 2`, a directed single-type hop, plain ends, TRAIL (the default) or
 * WALK mode, as a per-start count grouped on the start's key. The far-keyed grouping is item 2984's level fold; the
 * start-keyed one reached no rung: `MATCH (a:Q)-[:E]->{1,2}(b) RETURN a.k, count(*)` enumerated 1267 ms at 200,000
 * vertices / fanout 8, against the ungrouped count's 13.
 *
 * PER START `s`, with `pass(v)` = `v` carries `M` (every vertex without one):
 *   L0 = pass(s)                                  (a zero-length path binds b = s)
 *   L1 = #{ e in out_T(s) : pass(e.to) }
 *   L2 = Σ over e in out_T(s) of P(e.to), P(u) = #{ e' in out_T(u) : pass(e'.to) } (memoized per u)
 *        − loops(s) · pass(s) under TRAIL
 * THE TRAIL TERM: a length-2 walk reuses an edge exactly when e' = e, which needs e.to = s (a self-loop at `s`) and
 * ends at `s`; each self-loop is one such walk. Directed only: `both` makes an edge reusable in reverse, which is the
 * general corrections' job (`trailCorrectionAt`). Parallel edges are distinct positions and need no term (item 600).
 * A start with no path opens no group. `edgesOfTypes` yields a multi-label edge once, and one named type is required.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes, relTypeNames } from '../adjacency.js';
import type { Params, Row } from '../core.js';
import { plainNode } from '../hop-sides.js';
import { hopKeyedCountStar, keyedCountRow } from '../optional/optional-hop.js';
import { groupIndex, type ReachFn } from '../shortcuts.js';
import { propOf } from '../values.js';
import { degreeCountShape } from './var-length-count.js';

export const detectStartGroupedVarLengthCount = (clauses: readonly Clause[]): ReachFn | null => {
  const [m, ret] = clauses;

  if (
    clauses.length !== 2 ||
    m.kind !== 'match' ||
    m.optional ||
    m.where !== undefined ||
    m.patterns.length !== 1 ||
    ret.kind !== 'return'
  ) {
    return null;
  }

  const [pattern] = m.patterns;

  if (
    !degreeCountShape(pattern) ||
    (pattern.mode !== undefined && pattern.mode !== 'trail' && pattern.mode !== 'walk')
  ) {
    return null;
  }

  const { start } = pattern;
  const [{ rel, node: far }] = pattern.segments;
  const q = rel.quantifier!;
  const types = relTypeNames(rel.label);
  const { label } = start;

  if (
    q.max === null ||
    q.max > 2 ||
    q.min > q.max ||
    types?.length !== 1 ||
    start.variable === undefined ||
    !plainNode(start) ||
    !plainNode(far) ||
    (label !== undefined && label.kind !== 'label')
  ) {
    return null;
  }

  const picked = hopKeyedCountStar(ret.projection, start.variable, far.variable);

  if (picked === null || picked.onFar) {
    return null;
  }

  const { keyProp } = picked;
  const out = rel.direction === 'out';
  const trail = pattern.mode !== 'walk';
  const { min, max } = q;
  const farLabel = far.label;
  const name = label?.name;

  return (graph: Graph, _params: Params): Row[] => {
    const pass = (v: Vertex): boolean => farLabel === undefined || matchesLabel(v, farLabel);
    const passing = new Map<Vertex, number>();
    const passingOut = (u: Vertex): number => {
      let n = passing.get(u);

      if (n === undefined) {
        n = 0;

        for (const e of edgesOfTypes(out ? u.adjFrom : u.adjTo, types)) {
          if (pass(out ? e.to : e.from)) {
            n += 1;
          }
        }

        passing.set(u, n);
      }

      return n;
    };
    const groups = groupIndex();
    const starts: Iterable<Vertex> =
      name === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(name) ?? []);

    for (const s of starts) {
      const selfPass = pass(s);
      let n = min === 0 && selfPass ? 1 : 0;

      if (max >= 1) {
        let loops = 0;

        for (const e of edgesOfTypes(out ? s.adjFrom : s.adjTo, types)) {
          const u = out ? e.to : e.from;

          if (min <= 1 && pass(u)) {
            n += 1;
          }

          if (max >= 2) {
            n += passingOut(u);

            if (u === s) {
              loops += 1;
            }
          }
        }

        if (max >= 2 && trail && selfPass) {
          n -= loops;
        }
      }

      if (n > 0) {
        groups.bump(propOf(s, keyProp) ?? null, n, s);
      }
    }

    return groups.slots.map((slot) => keyedCountRow(picked, slot.key, slot.n));
  };
};
