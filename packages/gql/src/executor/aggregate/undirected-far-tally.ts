/**
 * Item 3106: the UNDIRECTED one-hop grouped count keyed on the FAR end (`MATCH (a:P)-[:E]-(z:P) RETURN z.k, count(*)`)
 * from per-far-vertex WEIGHTS, not a bump per edge.
 *
 * Item 3096 walks both buckets per start and bumps the far vertex's group once per edge: 551 ms at 200,000 nodes /
 * fanout 8 on a mixed schema, while the directed twin's CSR fold reads 34. Here:
 *
 *   - WEIGHTS. `w[z]` is the number of matches ending at `z`: over each admitted start `s`, `s`'s out-neighbours (the
 *     `>` table) plus its in-neighbours (the `<` table) EXCEPT `s` itself, so an undirected self-loop counts once,
 *     which is `expand`'s rule and item 3096's `walkBothBuckets`.
 *   - ORDER. First-seen group order is this tally's PINNED contract (`grouped-hop.ts`, item 1313; `paged-count`), and a
 *     group's key value is its first-seen member. Weights are order-free, so the order comes from a DISCOVERY walk,
 *     the same per-edge walk in the same start order, that only opens groups (weight 0, first-seen member as the
 *     representative) and stops once every group with a non-zero weight is open. Then each far vertex's weight is
 *     added to its open group. Typically a few starts see every group.
 *
 * Declined (`false`, the per-edge walk answers): a multi-type or non-single-type hop, a far inline gate (it could
 * RAISE, and which error is an order question; a tally cannot decline mid-run), and a NARROW start label on a cold
 * CSR (the build is O(|V| + |E|), item 2005's rule with item 1941's `EDGE_DRIVEN_MIN_COVERAGE`).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { LabelExpr } from '../../ast.js';
import { candidateVertexSource, matchesLabel } from '../../graph-queries.js';
import { csrFor, csrIsBuilt } from '../csr-cache.js';
import { EDGE_DRIVEN_MIN_COVERAGE, labelCoverage } from '../labels.js';
import { groupIndex } from '../shortcuts.js';

export type UndirectedFarTally = {
  readonly graph: Graph;
  readonly types: readonly string[] | undefined;
  readonly startLabel: LabelExpr | undefined;
  readonly farLabel: LabelExpr | undefined;
  readonly gated: boolean;
  readonly keyOf: (v: Vertex) => unknown;
  readonly groups: {
    readonly bump: (raw: unknown, by: number, rep: Vertex) => void;
    readonly slots: readonly unknown[];
  };
  /** Item 3096's per-start walk, out then in, visiting each far vertex once per match. */
  readonly walk: (v: Vertex, visit: (v: Vertex, node: Vertex) => void) => boolean;
};

const worthBuilding = (graph: Graph, type: string, startLabel: LabelExpr | undefined): boolean => {
  if (csrIsBuilt(graph, false, [type]) && csrIsBuilt(graph, true, [type])) {
    return true;
  }

  const coverage = startLabel === undefined ? 1 : labelCoverage(graph, startLabel);

  return coverage !== undefined && coverage >= EDGE_DRIVEN_MIN_COVERAGE;
};

/** Per-vertex match counts ending at each far vertex, indexed by the CSR's `order`. */
const farWeights = (
  graph: Graph,
  type: string,
  startLabel: LabelExpr | undefined,
): { w: Int32Array; order: readonly Vertex[] } => {
  const outT = csrFor(graph, false, [type]);
  const inT = csrFor(graph, true, [type]);
  const w = new Int32Array(outT.order.length);

  for (const s of candidateVertexSource(graph, startLabel)) {
    const i = outT.idx.get(s);

    if (i === undefined) {
      continue;
    }

    for (let k = outT.off[i]; k < outT.off[i + 1]; k += 1) {
      w[outT.nbr[k]] += 1;
    }

    for (let k = inT.off[i]; k < inT.off[i + 1]; k += 1) {
      const x = inT.nbr[k];

      if (x !== i) {
        w[x] += 1;
      }
    }
  }

  return { w, order: outT.order };
};

/** `true` when the groups were filled here; `false` to keep the per-edge walk. */
export const tallyUndirectedFar = (t: UndirectedFarTally): boolean => {
  const { graph, types, startLabel, farLabel, keyOf, groups } = t;

  if (t.gated || types?.length !== 1 || !worthBuilding(graph, types[0], startLabel)) {
    return false;
  }

  const { w, order } = farWeights(graph, types[0], startLabel);
  const eligible = new Uint8Array(order.length);
  const probe = groupIndex();

  for (let z = 0; z < order.length; z += 1) {
    if (w[z] > 0 && (farLabel === undefined || matchesLabel(order[z], farLabel))) {
      eligible[z] = 1;
      probe.bump(keyOf(order[z]), 0, order[z]);
    }
  }

  const total = probe.slots.length;
  const index = csrFor(graph, false, types as string[]).idx;
  const discover = (_: Vertex, node: Vertex): void => {
    const z = index.get(node);

    if (z !== undefined && eligible[z] === 1) {
      groups.bump(keyOf(node), 0, node);
    }
  };

  for (const s of candidateVertexSource(graph, startLabel)) {
    if (groups.slots.length >= total) {
      break;
    }

    t.walk(s, discover);
  }

  for (let z = 0; z < order.length; z += 1) {
    if (eligible[z] === 1) {
      groups.bump(keyOf(order[z]), w[z], order[z]);
    }
  }

  return true;
};
