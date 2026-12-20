/**
 * Item 3499: `count(*)` of a two-hop chain whose MIDDLE and FAR nodes are joined by a closing edge — the one pattern
 * `MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(b)` (census D13, 2.3 s) or the comma `MATCH (a:Q)-[:E]->(b)-[:E]->(c),
 * (b)-[:F]->(c)` (D11, 1.8 s), at 200,000 nodes / fanout 8. Item 3273's splice closes only onto the START, and a
 * repeated node variable hands every detector an empty clause list, so both took the general join.
 *
 * THE COUNT FACTORS PER MIDDLE VERTEX `b`: W(b) walks of the first hop end at `b` (each a start passing its label, along
 * one edge), and every one of them continues the same way, so
 *
 *     count = Σ_b W(b) · Σ_{c reached from b by hop 2} (closing edges between b and c, in the written direction)
 *
 * counted with multiplicity. The engine counts WALKS on a fixed-length pattern (item 3298: no edge-distinctness), so an
 * edge carrying both hop 2's type and the closing type serves both, as here (it sits in both type buckets). Labels on
 * `a`, `b` and `c` are tested on the walk; the closing pattern's own ends must be bare. Single-type, directed hops only.
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause, LabelExpr, NodePattern, PathPattern, RelPattern } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { relTypeNames } from '../adjacency.js';
import type { CClause, Params, Row } from '../core.js';
import { plainNode, plainRel } from '../hop-sides.js';
import { countStarColumn } from '../shortcuts.js';

/** One directed single-type hop as read FROM a vertex: its type, and whether the edge points away from that vertex. */
type Hop = { readonly type: string; readonly away: boolean };

type Spec = {
  readonly startLabel: LabelExpr | undefined;
  readonly midLabel: LabelExpr | undefined;
  readonly farLabel: LabelExpr | undefined;
  /** Hop 1 read from the MIDDLE back to the start (so `away` is the reverse of the written direction). */
  readonly back: Hop;
  /** Hop 2 read from the middle. */
  readonly next: Hop;
  /** The closing edge read from the middle. */
  readonly close: Hop;
};

/** A plain, directed, single-type relationship with no variable, read from its LEFT node. */
const hopOf = (rel: RelPattern): Hop | null => {
  const types = relTypeNames(rel.label);

  return plainRel(rel) &&
    rel.variable === undefined &&
    rel.direction !== 'both' &&
    types !== undefined &&
    types !== null &&
    types.length === 1
    ? { type: types[0], away: rel.direction === 'out' }
    : null;
};

/** A plain node carrying at most a single label. */
const plainLabelled = (n: NodePattern): boolean =>
  plainNode(n) && (n.label === undefined || n.label.kind === 'label');

/** `(a)-[h1]->(b)-[h2]->(c)` with three distinct variables, read into the chain half of the spec. */
const chainOf = (
  p: PathPattern,
): {
  a: string;
  b: string;
  c: string;
  spec: Omit<Spec, 'close'>;
} | null => {
  const [s1, s2] = p.segments;
  const a = p.start.variable;
  const b = s1?.node.variable;
  const c = s2?.node.variable;
  const h1 = s1 === undefined ? null : hopOf(s1.rel);
  const h2 = s2 === undefined ? null : hopOf(s2.rel);

  if (
    p.pathVar !== undefined ||
    a === undefined ||
    b === undefined ||
    c === undefined ||
    a === b ||
    b === c ||
    a === c ||
    h1 === null ||
    h2 === null ||
    !plainLabelled(p.start) ||
    !plainLabelled(s1.node) ||
    !plainLabelled(s2.node)
  ) {
    return null;
  }

  return {
    a,
    b,
    c,
    spec: {
      startLabel: p.start.label,
      midLabel: s1.node.label,
      farLabel: s2.node.label,
      back: { type: h1.type, away: !h1.away },
      next: h2,
    },
  };
};

/** The two spellings of the closing hop, read into one spec, or `null`. */
const specOf = (m: Clause): Spec | null => {
  if (m.kind !== 'match' || m.optional || m.where !== undefined) {
    return null;
  }

  const [p, q] = m.patterns;

  // One pattern: a third segment returning to the MIDDLE variable, `…->(c)<-[:F]-(b)`.
  if (m.patterns.length === 1 && p.segments.length === 3) {
    const chain = chainOf({ ...p, segments: p.segments.slice(0, 2) });
    const [, , s3] = p.segments;
    const h3 = hopOf(s3.rel);

    // Written from `c` to `b`: read from the middle, the edge points away from `b` when it points INTO the right node.
    return chain === null ||
      h3 === null ||
      s3.node.variable !== chain.b ||
      s3.node.label !== undefined ||
      !plainNode(s3.node)
      ? null
      : { ...chain.spec, close: { type: h3.type, away: !h3.away } };
  }

  // Two patterns: the chain, then `(b)-[:F]-(c)`.
  if (m.patterns.length !== 2 || p.segments.length !== 2 || q.segments.length !== 1) {
    return null;
  }

  const chain = chainOf(p);
  const [s] = q.segments;
  const h = hopOf(s.rel);
  const ends = [q.start.variable, s.node.variable];

  if (
    chain === null ||
    h === null ||
    q.pathVar !== undefined ||
    q.start.label !== undefined ||
    s.node.label !== undefined ||
    !plainNode(q.start) ||
    !plainNode(s.node)
  ) {
    return null;
  }

  // ONLY `(b)-[:F]-(c)`: the reversed `(c)-[:F]-(b)` starts at the chain's far node, so `spliceChainedPatterns` has
  // already joined it into the one-pattern spelling above (a branch for it here survived its mutant, item 1016).
  return ends[0] === chain.b && ends[1] === chain.c ? { ...chain.spec, close: h } : null;
};

const bucket = (v: Vertex, hop: Hop): ReadonlySet<Edge> | undefined =>
  (hop.away ? v.adjFrom : v.adjTo)?.get(hop.type);

const otherOf = (e: Edge, hop: Hop): Vertex => (hop.away ? e.to : e.from);

export const detectMiddleClosedCount = (
  clauses: readonly Clause[],
  _compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  const [m, ret] = clauses;

  if (
    clauses.length !== 2 ||
    ret?.kind !== 'return' ||
    ret.projection.skip !== undefined ||
    ret.projection.limit !== undefined
  ) {
    return null;
  }

  const spec = m === undefined ? null : specOf(m);
  const column = countStarColumn(ret.projection);

  if (spec === null || column === null) {
    return null;
  }

  const { startLabel, midLabel, farLabel, back, next, close } = spec;

  return (graph) => {
    // Per middle vertex, its closing edges' far ends with multiplicity; reused across middles.
    const closing = new Map<Vertex, number>();
    let total = 0;

    for (const b of graph.vertices) {
      const ins = bucket(b, back);
      const outs = bucket(b, next);

      if (
        ins === undefined ||
        outs === undefined ||
        (midLabel !== undefined && !matchesLabel(b, midLabel))
      ) {
        continue;
      }

      let w = 0;

      for (const e of ins) {
        if (startLabel === undefined || matchesLabel(otherOf(e, back), startLabel)) {
          w += 1;
        }
      }

      const shut = bucket(b, close);

      if (w === 0 || shut === undefined) {
        continue;
      }

      closing.clear();

      for (const e of shut) {
        const c = otherOf(e, close);

        closing.set(c, (closing.get(c) ?? 0) + 1);
      }

      let pairs = 0;

      for (const e of outs) {
        const c = otherOf(e, next);

        if (farLabel === undefined || matchesLabel(c, farLabel)) {
          pairs += closing.get(c) ?? 0;
        }
      }

      total += w * pairs;
    }

    return [{ [column]: total }];
  };
};
