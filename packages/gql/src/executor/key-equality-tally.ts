/**
 * Item 3108: the one-hop grouped count under a start-far KEY EQUALITY (`MATCH (a:P)-[:E]->(z:P) WHERE a.k = z.k
 * RETURN z.k, count(*)`) by comparing interned key ids per edge, not by evaluating the `WHERE` per edge.
 *
 * Item 3097 evaluates a two-end `WHERE` per edge through the general evaluator (two binding writes and an expression
 * per edge): 455 ms at 200,000 nodes / fanout 8 on a mixed schema. Here each end's property is read ONCE per vertex
 * and interned to an integer, and the single-type CSR is scanned in CANDIDATE-START order. For one type a start's CSR
 * range lists its bucket in the bucket's own order (`buildCsr` reads the same set), so the matches are met in exactly
 * the per-edge walk's order and first-seen group order (this tally's pinned contract) is unchanged. A group is bumped
 * only on a matching edge.
 *
 * WHEN `=` IS ID EQUALITY. Only finite-or-infinite numbers, strings and booleans are interned, in ONE map for both
 * ends: `Map` keys by SameValueZero, so `0` and `-0` share an id (`0 = -0` is TRUE) and `1` and `'1'` do not (a
 * cross-type `=` is never TRUE). A null or absent value gets no id and never matches (`null = x` is NULL). NaN gets
 * none either (`NaN = NaN` is not TRUE). ANY other value (a temporal, a list, a record) declines the whole run to the
 * per-edge walk (`false`), since structural `=` there is not id equality.
 *
 * Declined statically: an undirected hop, more than one type, any inline gate on the keyed end (a raising gate's
 * error would move: the walk evaluates it before the pair test, on edges this scan skips). At run time: a cold CSR
 * under a narrow start label (item 2005's rule with `EDGE_DRIVEN_MIN_COVERAGE`).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Expr, LabelExpr } from '../ast.js';
import { candidateVertexSource, matchesLabel } from '../graph-queries.js';
import { csrFor, csrIsBuilt } from './csr-cache.js';
import { EDGE_DRIVEN_MIN_COVERAGE, labelCoverage } from './labels.js';
import { propOf } from './values.js';

/** `a.p = z.q` (either order), as the start's and the far end's property names; `undefined` for anything else. */
export const keyEquality = (
  where: Expr | undefined,
  startVar: string | undefined,
  farVar: string | undefined,
): { readonly startKey: string; readonly farKey: string } | undefined => {
  if (
    where?.kind !== 'compare' ||
    where.op !== '=' ||
    startVar === undefined ||
    farVar === undefined
  ) {
    return undefined;
  }

  const { left, right } = where;

  if (left.kind !== 'prop' || right.kind !== 'prop' || startVar === farVar) {
    return undefined;
  }

  if (left.variable === startVar && right.variable === farVar) {
    return { startKey: left.key, farKey: right.key };
  }

  if (left.variable === farVar && right.variable === startVar) {
    return { startKey: right.key, farKey: left.key };
  }

  return undefined;
};

export type KeyEqualityTally = {
  readonly graph: Graph;
  readonly eq: { readonly startKey: string; readonly farKey: string } | undefined;
  readonly forward: boolean;
  readonly types: readonly string[] | undefined;
  readonly startLabel: LabelExpr | undefined;
  readonly farLabel: LabelExpr | undefined;
  readonly onStart: boolean;
  readonly keyOf: (v: Vertex) => unknown;
  readonly add: (raw: unknown, by: number, rep: Vertex) => void;
};

/** An interned id, `-1` for a value that never compares TRUE, or `null` for one this scan cannot decide. */
const idOf = (ids: Map<unknown, number>, value: unknown): number | null => {
  if (value === null || value === undefined || (typeof value === 'number' && Number.isNaN(value))) {
    return -1;
  }

  if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'boolean') {
    return null;
  }

  let id = ids.get(value);

  if (id === undefined) {
    id = ids.size;
    ids.set(value, id);
  }

  return id;
};

/** Per-vertex ids of one property, or `null` when some value is one `=` would compare structurally. */
const internSide = (
  order: readonly Vertex[],
  key: string,
  ids: Map<unknown, number>,
): Int32Array | null => {
  const out = new Int32Array(order.length);

  for (let i = 0; i < order.length; i += 1) {
    const id = idOf(ids, propOf(order[i], key));

    if (id === null) {
      return null;
    }

    out[i] = id;
  }

  return out;
};

const worthBuilding = (
  graph: Graph,
  inward: boolean,
  type: string,
  startLabel: LabelExpr | undefined,
): boolean => {
  if (csrIsBuilt(graph, inward, [type])) {
    return true;
  }

  const coverage = startLabel === undefined ? 1 : labelCoverage(graph, startLabel);

  return coverage !== undefined && coverage >= EDGE_DRIVEN_MIN_COVERAGE;
};

/** `true` when the groups were filled here; `false` to keep the per-edge walk. */
export const tallyKeyEquality = (t: KeyEqualityTally): boolean => {
  const { graph, eq, types, startLabel, farLabel, onStart, keyOf, add } = t;

  if (
    eq === undefined ||
    types?.length !== 1 ||
    !worthBuilding(graph, !t.forward, types[0], startLabel)
  ) {
    return false;
  }

  const { order, idx, off, nbr } = csrFor(graph, !t.forward, [types[0]]);
  const ids = new Map<unknown, number>();
  const startIds = internSide(order, eq.startKey, ids);
  const farIds = startIds === null ? null : internSide(order, eq.farKey, ids);

  if (startIds === null || farIds === null) {
    return false;
  }

  for (const s of candidateVertexSource(graph, startLabel)) {
    const i = idx.get(s);
    const want = i === undefined ? -1 : startIds[i];

    if (i === undefined || want < 0) {
      continue;
    }

    for (let k = off[i]; k < off[i + 1]; k += 1) {
      const z = nbr[k];

      if (farIds[z] === want && (farLabel === undefined || matchesLabel(order[z], farLabel))) {
        const keyed = onStart ? s : order[z];

        add(keyOf(keyed), 1, keyed);
      }
    }
  }

  return true;
};
