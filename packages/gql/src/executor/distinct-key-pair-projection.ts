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

import type { Clause } from '../ast.js';
import { chainShapeOf } from './chain-shape.js';
import type { CClause, Params, Row } from './core.js';
import { compileExpr } from './core.js';
import { freePredicateVars } from './expr-analysis.js';
import type { RowsFn } from './hop-projection.js';
import { objectKeyInterner } from './rows.js';
import { twoHopKeyPairCounts } from './two-hop-key-pairs.js';

const SHIFT = 2 ** 26;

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
  const shape = chainShapeOf(m, 2);

  if (
    cret?.kind !== 'return' ||
    shape?.levels.length !== 2 ||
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
    const cells = twoHopKeyPairCounts(graph, levels, startLabel, {
      startKey: keyOf(startVar, startFn),
      farKey: keyOf(farVar, farFn),
      keyCount: () => ids.values.length,
    });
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
