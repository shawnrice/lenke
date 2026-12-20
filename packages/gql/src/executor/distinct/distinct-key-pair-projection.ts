/**
 * Item 3049: `MATCH (a)-[]->(b)-[]->(z) RETURN DISTINCT <expr on a>, <expr on z>` — the distinct (start key, far key)
 * VALUE pairs over a two-hop chain, as ROWS. Item 3025 counts exactly these pairs per middle vertex
 * (`twoHopKeyPairCounts`: a pair is reached exactly when its cell is non-zero); this rung emits each non-zero cell as a
 * row instead of counting it. The general path built a binding and a deduplication key per WALK: 3.8 s and 12.8
 * million objects at 200,000 nodes / fanout 8, for 9,604 rows.
 *
 * Each key is computed ONCE per vertex and interned by `valueKey`'s equivalence (`objectKeyInterner`, as every sibling
 * rung keys a DISTINCT); a row carries the FIRST value seen for each key id, which is the general path's representative
 * too (`0` / `-0` are one value; which one represents it is walk order, unspecified). Row ORDER is unspecified
 * (2026-11-22). Declined: a `WHERE`, a sort or page, a grouping, an item reading both ends, neither, or a middle node,
 * and any chain that is not exactly two plain hops.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { type KeyIds, labelMask, twoHopKeyPairCounts } from '../aggregate/two-hop-key-pairs.js';
import { chainShapeOf } from '../chain-shape.js';
import type { Level } from '../chain-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import type { RowsFn } from '../match/hop-projection.js';
import { objectKeyInterner } from '../rows.js';

const SHIFT = 2 ** 26;

/**
 * Item 3056: the distinct (start key, far key) cells of ONE hop, as `[a · 2^26 + z, 1]` (the two-hop cells' shape). Each
 * key is computed once per vertex; a pair is one number in a `Set`.
 */
const oneHopKeyPairs = (
  graph: Graph,
  level: Level,
  startLabel: string | undefined,
  ids: KeyIds,
): [number, number][] => {
  const ahead = csrFor(graph, !level.forward, [level.type]);
  const { order } = ahead;
  const sMask = labelMask(order, startLabel);
  const zMask = labelMask(order, level.label);
  const farId = new Int32Array(order.length).fill(-1);
  const pairs = new Set<number>();

  for (let s = 0; s < order.length; s += 1) {
    if (sMask?.[s] === 0 || ahead.off[s] === ahead.off[s + 1]) {
      continue;
    }

    let a = -1;

    for (let k = ahead.off[s], end = ahead.off[s + 1]; k < end; k += 1) {
      const z = ahead.nbr[k];

      if (zMask?.[z] === 0) {
        continue;
      }

      // The start's key only once it has a qualifying edge: a start with none is bound by no walk.
      if (a === -1) {
        a = ids.startKey(order[s]);
      }

      if (farId[z] === -1) {
        farId[z] = ids.farKey(order[z]);
      }

      pairs.add(a * SHIFT + farId[z]);
    }
  }

  return [...pairs].map((cell) => [cell, 1]);
};

/** Interns a value to a dense id, keeping the first value seen for each id. */
const valueIds = (): { idOf: (x: unknown) => number; values: unknown[] } => {
  const key = objectKeyInterner();
  const ids = new Map<unknown, number>();
  const values: unknown[] = [];

  return {
    idOf: (x) => {
      const k = key(x);
      let id = ids.get(k);

      if (id === undefined) {
        id = values.length;
        ids.set(k, id);
        values.push(x);
      }

      return id;
    },
    values,
  };
};

export const detectDistinctKeyPairProjection = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const [m, ret] = clauses;
  const [, cret] = compiled;

  if (
    clauses.length !== 2 ||
    m?.kind !== 'match' ||
    m.where !== undefined ||
    ret?.kind !== 'return'
  ) {
    return null;
  }

  const p = ret.projection;
  // Item 3056: ONE hop as well — each qualifying edge IS a (start, far) pair, so the cells come straight off the edges.
  const shape = chainShapeOf(m, 1);

  if (
    cret?.kind !== 'return' ||
    shape === null ||
    shape.levels.length > 2 ||
    !p.distinct ||
    p.star ||
    p.items.length !== 2 ||
    p.groupBy !== undefined ||
    p.having !== undefined ||
    (p.orderBy?.length ?? 0) > 0 ||
    p.skip !== undefined ||
    p.limit !== undefined
  ) {
    return null;
  }

  const { levels, startLabel, pattern } = shape;
  const startVar = pattern.start.variable;
  const farVar = pattern.segments[pattern.segments.length - 1].node.variable;

  if (startVar === undefined || farVar === undefined || startVar === farVar) {
    return null;
  }

  const sides = p.items.map((item) => {
    const reads = freePredicateVars(item.expr);
    const [only] = reads;

    return reads.size === 1 && (only === startVar || only === farVar) ? only : undefined;
  });
  const startAt = sides.indexOf(startVar);
  const farAt = sides.indexOf(farVar);

  if (startAt === -1 || farAt === -1) {
    return null;
  }

  const startFn = compileExpr(p.items[startAt].expr);
  const farFn = compileExpr(p.items[farAt].expr);
  const names = cret.projection.items.map((item) => item.name);

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const ids = valueIds();
    const keyOf =
      (name: string, fn: typeof startFn) =>
      (v: Vertex): number => {
        binding.set(name, v);

        return ids.idOf(fn(env));
      };
    const keyIds = {
      startKey: keyOf(startVar, startFn),
      farKey: keyOf(farVar, farFn),
      keyCount: () => ids.values.length,
    };
    const cells =
      levels.length === 2
        ? twoHopKeyPairCounts(graph, levels, startLabel, keyIds)
        : oneHopKeyPairs(graph, levels[0], startLabel, keyIds);
    const rows: Row[] = [];

    for (const [cell] of cells) {
      const a = ids.values[Math.floor(cell / SHIFT)];
      const z = ids.values[cell % SHIFT];
      const row: Row = {};

      row[names[0]] = startAt === 0 ? a : z;
      row[names[1]] = startAt === 0 ? z : a;
      rows.push(row);
    }

    return rows;
  };
};
