import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { AggFold, CClause, CompiledExpr, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { freePredicateVars } from '../expr-analysis.js';
import { plainNode } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';
import { foldFor } from '../projection.js';
import { objectKeyInterner } from '../rows.js';
import { asTruth } from '../scalars.js';
import { isNullish } from '../values.js';

let multiKeyRuns = 0;

/** How many times the multi-key node grouping ran: a test's machine-independent evidence of the route (item 3550). */
export const multiKeyNodeGroupRunsForTest = (): number => multiKeyRuns;

/** Per item: a key (its compiled expression), `count(*)`, or a foldable aggregate (`foldFor`'s set) and its argument. */
type Slot =
  | { readonly kind: 'key'; readonly fn: CompiledExpr }
  | { readonly kind: 'star' }
  | { readonly kind: 'fold'; readonly fold: AggFold; readonly argFn: CompiledExpr };

type Group = { readonly keys: unknown[]; n: number; readonly accs: unknown[] };

const slotOf = (expr: Expr, isAgg: boolean, nodeVar: string): Slot | null => {
  if (!isAgg) {
    const reads = freePredicateVars(expr);

    return reads.size === 1 && reads.has(nodeVar) ? { kind: 'key', fn: compileExpr(expr) } : null;
  }

  if (expr.kind !== 'func') {
    return null;
  }

  if (expr.star) {
    return expr.name.toLowerCase() === 'count' && !expr.distinct ? { kind: 'star' } : null;
  }

  const fold = foldFor(expr.name.toLowerCase(), false, Boolean(expr.distinct));
  const [arg] = expr.args;

  if (fold === undefined || expr.args.length !== 1 || arg === undefined) {
    return null;
  }

  const reads = freePredicateVars(arg);

  return reads.size === 1 && reads.has(nodeVar)
    ? { kind: 'fold', fold, argFn: compileExpr(arg) }
    : null;
};

/**
 * Item 3550: `MATCH (n[:L]) [WHERE <reads only n>] RETURN <k1>, <k2>, …, <aggregates>` — a node scan GROUPED by TWO
 * OR MORE keys. Every grouped node rung keys on ONE item, so the general path answered it with a binding per vertex:
 * `MATCH (n:P) RETURN n.k AS a, n.s AS b, count(*)` read 111 ms and 3.8M objects at 200,000 vertices, against ~11
 * for one key. One reused binding, a nested `Map` per key position over `objectKeyInterner` ids (the general path's
 * own key equivalence), and the general path's own folds (`foldFor`: `count` / `min` / `max` / `count(DISTINCT)`,
 * nulls skipped exactly as `stepFolded` skips them) plus `count(*)`.
 *
 * The `WHERE` is the clause's own compiled expression, tested per vertex before its keys are read (where the general
 * path filters). Declined: a pattern with a segment, inline properties, a label expression, DISTINCT, `*`, an
 * explicit GROUP BY, HAVING, a key or argument reading anything but `n`, any aggregate `foldFor` refuses (`sum` /
 * `avg`: their last ulp depends on order), an expression around an aggregate (item 3549's split takes that), and
 * fewer than two keys. ORDER BY / SKIP / LIMIT come through `groupedSortedOrPaged`.
 */
export const detectMultiKeyNodeGroup = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;

  if (m.kind !== 'match' || m.optional || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;
  const { start } = pattern;
  const nodeVar = start.variable;
  const { projection } = ret;

  if (
    pattern.segments.length !== 0 ||
    pattern.pathVar !== undefined ||
    nodeVar === undefined ||
    !plainNode(start) ||
    (start.label !== undefined && start.label.kind !== 'label') ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    projection.having !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    (m.where !== undefined && [...freePredicateVars(m.where)].some((v) => v !== nodeVar))
  ) {
    return null;
  }

  const slots: Slot[] = [];

  for (let i = 0; i < projection.items.length; i += 1) {
    const slot = slotOf(projection.items[i].expr, cret.projection.items[i].isAgg, nodeVar);

    if (slot === null) {
      return null;
    }

    slots.push(slot);
  }

  const keyAt = slots.flatMap((s, i) => (s.kind === 'key' ? [i] : []));

  if (keyAt.length < 2 || keyAt.length === slots.length) {
    return null;
  }

  const where = m.where === undefined ? undefined : compileExpr(m.where);
  const names = cret.projection.items.map((it) => it.name);
  const labelName = start.label?.name;

  return (graph: Graph, params: Params) => {
    multiKeyRuns += 1;

    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const idOf = objectKeyInterner();
    const root = new Map<unknown, unknown>();
    const groups: Group[] = [];
    const keys: unknown[] = Array.from({ length: keyAt.length });
    const vertices: Iterable<Vertex> =
      labelName === undefined
        ? graph.verticesById.values()
        : (graph.verticesByLabel.get(labelName) ?? []);

    for (const v of vertices) {
      binding.set(nodeVar, v);

      if (where !== undefined && asTruth(where(env)) !== true) {
        continue;
      }

      let level = root;
      let group: Group | undefined;

      for (let k = 0; k < keyAt.length; k += 1) {
        const slot = slots[keyAt[k]] as Extract<Slot, { kind: 'key' }>;
        const key = slot.fn(env);
        const id = idOf(key);

        keys[k] = key;

        if (k === keyAt.length - 1) {
          group = level.get(id) as Group | undefined;

          if (group === undefined) {
            group = {
              keys: [...keys],
              n: 0,
              accs: slots.map((s) => (s.kind === 'fold' ? s.fold.init() : undefined)),
            };
            level.set(id, group);
            groups.push(group);
          }
        } else {
          let next = level.get(id) as Map<unknown, unknown> | undefined;

          if (next === undefined) {
            next = new Map();
            level.set(id, next);
          }

          level = next;
        }
      }

      const g = group!;

      g.n += 1;

      for (let i = 0; i < slots.length; i += 1) {
        const slot = slots[i];

        if (slot.kind === 'fold') {
          const value = slot.argFn(env);

          if (!isNullish(value)) {
            g.accs[i] = slot.fold.step(g.accs[i], value);
          }
        }
      }
    }

    return groups.map((g): Row => {
      const row: Row = {};
      let k = 0;

      for (let i = 0; i < slots.length; i += 1) {
        const slot = slots[i];

        if (slot.kind === 'key') {
          row[names[i]] = g.keys[k];
          k += 1;
        } else {
          row[names[i]] = slot.kind === 'star' ? g.n : slot.fold.finish(g.accs[i]);
        }
      }

      return row;
    });
  };
};
