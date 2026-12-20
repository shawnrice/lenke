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

import type { Expr, LabelExpr } from '../../ast.js';
import { candidateVertexSource, matchesLabel } from '../../graph-queries.js';
import { csrFor, csrIsBuilt } from '../csr-cache.js';
import { EDGE_DRIVEN_MIN_COVERAGE, labelCoverage } from '../labels.js';
import { propOf } from '../values.js';

/** `a.p = z.q` (either order), as the start's and the far end's property names; `undefined` for anything else. */
/** The comparison as written START-on-the-left: `z.n < a.n` is `a.n > z.n`. `<>` is not admitted. */
type StartOp = '=' | '<' | '>' | '<=' | '>=';

const MIRROR: Readonly<Record<StartOp, StartOp>> = {
  '=': '=',
  '<': '>',
  '>': '<',
  '<=': '>=',
  '>=': '<=',
};

/**
 * `a.p <op> z.q` (either order) as the start's and the far end's property names and a START-relative operator;
 * `undefined` for anything else. Item 3109 widened item 3108's `=` to the four order comparisons.
 */
export const keyComparison = (
  where: Expr | undefined,
  startVar: string | undefined,
  farVar: string | undefined,
): { readonly startKey: string; readonly farKey: string; readonly op: StartOp } | undefined => {
  if (
    where?.kind !== 'compare' ||
    where.op === '<>' ||
    startVar === undefined ||
    farVar === undefined
  ) {
    return undefined;
  }

  const { left, right, op } = where;

  if (left.kind !== 'prop' || right.kind !== 'prop' || startVar === farVar) {
    return undefined;
  }

  if (left.variable === startVar && right.variable === farVar) {
    return { startKey: left.key, farKey: right.key, op };
  }

  if (left.variable === farVar && right.variable === startVar) {
    return { startKey: right.key, farKey: left.key, op: MIRROR[op] };
  }

  return undefined;
};

export type KeyEqualityTally = {
  readonly graph: Graph;
  readonly eq: ReturnType<typeof keyComparison>;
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

/**
 * Per-vertex comparable numbers of one property, NaN where the comparison can never be TRUE, or `null` when some
 * value is one this scan cannot decide. For `=`, the interned id (`-1` becomes NaN). For an order comparison
 * (item 3109), the NUMBER itself: GQL's numeric model is f64, so JS `<` is GQL `<` on two numbers. A NULL or absent
 * value is NaN (`null < x` is NULL). A STORED NaN, or any non-number, declines: NaN's ordering is policy this scan
 * does not decide, and a string or temporal orders by rules these doubles do not carry.
 */
const sideValues = (
  order: readonly Vertex[],
  key: string,
  op: StartOp,
  ids: Map<unknown, number>,
): Float64Array | null => {
  const out = new Float64Array(order.length);

  for (let i = 0; i < order.length; i += 1) {
    const value = propOf(order[i], key);

    if (op === '=') {
      const id = idOf(ids, value);

      if (id === null) {
        return null;
      }

      out[i] = id < 0 ? Number.NaN : id;
    } else if (value === null || value === undefined) {
      out[i] = Number.NaN;
    } else if (typeof value === 'number' && !Number.isNaN(value)) {
      out[i] = value;
    } else {
      return null;
    }
  }

  return out;
};

/** The start-relative comparison as a predicate on two doubles; NaN on either side is never TRUE. */
const COMPARE: Readonly<Record<StartOp, (a: number, b: number) => boolean>> = {
  '=': (a, b) => a === b,
  '<': (a, b) => a < b,
  '>': (a, b) => a > b,
  '<=': (a, b) => a <= b,
  '>=': (a, b) => a >= b,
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
  const startIds = sideValues(order, eq.startKey, eq.op, ids);
  const farIds = startIds === null ? null : sideValues(order, eq.farKey, eq.op, ids);

  if (startIds === null || farIds === null) {
    return false;
  }

  const holds = COMPARE[eq.op];

  // An ORDER comparison matches about half the edges, so the far label is folded once per VERTEX into the far values
  // as NaN (item 3102's mask). An equality matches few (1 in 97 here), where testing the label on a match is cheaper
  // than |V| tests: folding it for `=` too measured 22 -> 28 ms warm.
  const masked = farLabel !== undefined && eq.op !== '=';

  if (masked) {
    for (let z = 0; z < order.length; z += 1) {
      if (!matchesLabel(order[z], farLabel)) {
        farIds[z] = Number.NaN;
      }
    }
  }

  // Item 3110: keyed on the FAR end, matches become per-far-vertex WEIGHTS plus the far vertices in FIRST-MATCH order.
  // The scan meets matches in the per-edge walk's order, so a group's first-seen member is its earliest entry in
  // `firstSeen`: one bump per entry, in that order, opens every group first-seen with its first-seen representative
  // and adds its weight. A bump per matching edge (about 800k for an order comparison) was most of the cost.
  const weights = onStart ? undefined : new Int32Array(order.length);
  const firstSeen: number[] = [];

  for (const s of candidateVertexSource(graph, startLabel)) {
    const i = idx.get(s);
    const want = i === undefined ? Number.NaN : startIds[i];

    if (i === undefined || Number.isNaN(want)) {
      continue;
    }

    // Item 3109: keyed on the START, the matches are COUNTED and added once (item 3101's count-then-add): an order
    // comparison matches about half the edges, and a bump per match was most of the remaining cost.
    let n = 0;

    for (let k = off[i]; k < off[i + 1]; k += 1) {
      const z = nbr[k];

      if (
        holds(want, farIds[z]) &&
        (masked || farLabel === undefined || matchesLabel(order[z], farLabel))
      ) {
        if (weights === undefined) {
          n += 1;
        } else {
          if (weights[z] === 0) {
            firstSeen.push(z);
          }

          weights[z] += 1;
        }
      }
    }

    if (n > 0) {
      add(keyOf(s), n, s);
    }
  }

  for (const z of weights === undefined ? [] : firstSeen) {
    add(keyOf(order[z]), weights![z], order[z]);
  }

  return true;
};
