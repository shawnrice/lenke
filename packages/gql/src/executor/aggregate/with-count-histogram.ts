/**
 * Item 3182: item 3116's per-vertex counts, TALLIED by value — the degree HISTOGRAM and a fold over it.
 *
 *   A.  MATCH <chain> WITH a, count(*) AS d RETURN d, count(*)                 (one row per distinct d)
 *   B.  MATCH <chain> WITH a, count(*) AS d WITH d, count(*) AS c RETURN <fold of c>
 *
 * Each first-`WITH` row is a START vertex with a non-zero walk count `d` (`walksFromStart`'s `f[v]`), so grouping those
 * rows by `d` is a tally of `f` by value: `A` is that tally, and `B` folds `count` / `sum` / `min` / `max` / `avg` over
 * its frequencies. `count(*)` may be spelled `count(<a chain node variable>)` (every node of the chain is bound on
 * every row, item 3140) and the second count `count(a)` (`a` is a bound vertex). The general path built a row per
 * start, then grouped twice: `B` read 50 ms and `A` 48 at 200,000 vertices, where `max(d)` alone read 12.
 *
 * START-keyed only, and only these COUNTS, so every `d` is a positive safe integer: grouping by it is exact and no
 * `-0` / `0` representative question arises (item 3162's). Group order is unspecified. An EMPTY `min` / `max` / `avg` /
 * `sum` declines (the general path's null-or-zero answer stands), as item 3116's fold does. The same second-ask CSR
 * gate as item 3140.
 */
import type { Graph } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { chainShapeOf, walksFromStart } from '../chain-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { csrAskedBefore, csrIsBuilt } from '../csr-cache.js';
import { detectDistinctThenHopCount } from '../distinct/distinct-then-hop-count.js';
import type { RowsFn } from '../match/hop-projection.js';
import { detectWithCountFold } from './with-count-fold.js';

type With = Extract<Clause, { kind: 'with' }>;
type Fold = 'count' | 'sum' | 'min' | 'max' | 'avg';

const plain = (p: With['projection']): boolean =>
  !p.distinct &&
  !p.star &&
  p.groupBy === undefined &&
  (p.orderBy?.length ?? 0) === 0 &&
  p.skip === undefined &&
  p.limit === undefined;

/** `count(*)`, or `count(<one of these variables>)` (a bound vertex, so the same count). */
const isRowCount = (e: Expr, vars: ReadonlySet<string | undefined>): boolean =>
  e.kind === 'func' &&
  e.name.toLowerCase() === 'count' &&
  !e.distinct &&
  (e.star || (e.args.length === 1 && e.args[0].kind === 'var' && vars.has(e.args[0].name)));

/** `<var>, <row count> AS <alias>` (either order), as the var and the alias, else `null`. */
const keyAndCount = (
  w: { readonly projection: With['projection']; readonly where?: unknown },
  vars: ReadonlySet<string | undefined>,
): { key: string; count: string; keyAt: number } | null => {
  const { items } = w.projection;

  if (!plain(w.projection) || w.where !== undefined || items.length !== 2) {
    return null;
  }

  const keyAt = items.findIndex((it) => it.expr.kind === 'var');
  const keyItem = items[keyAt];
  const countItem = items[1 - keyAt];

  if (keyAt === -1 || keyItem.expr.kind !== 'var' || !isRowCount(countItem.expr, vars)) {
    return null;
  }

  return { key: keyItem.alias ?? keyItem.expr.name, count: countItem.alias ?? '', keyAt };
};

const foldOf = (e: Expr, countVar: string): Fold | null => {
  if (e.kind !== 'func' || e.distinct) {
    return null;
  }

  const name = e.name.toLowerCase();

  if (name === 'count' && e.star) {
    return 'count';
  }

  return e.args.length === 1 &&
    e.args[0].kind === 'var' &&
    e.args[0].name === countVar &&
    (name === 'count' || name === 'sum' || name === 'min' || name === 'max' || name === 'avg')
    ? name
    : null;
};

const fold = (kind: Fold, freqs: readonly number[]): number | null => {
  if (kind === 'count') {
    return freqs.length;
  }

  if (freqs.length === 0) {
    return null;
  }

  const sum = freqs.reduce((s, x) => s + x, 0);

  if (kind === 'sum') {
    return sum;
  }

  if (kind === 'avg') {
    return sum / freqs.length;
  }

  return kind === 'min' ? Math.min(...freqs) : Math.max(...freqs);
};

type Tail = { kind: 'rows'; keyAt: number } | { kind: 'fold'; fold: Fold };

/** The clauses after the first `WITH`: form A (`RETURN d, count(*)`) or form B (`WITH d, count(*) AS c RETURN <fold>`). */
const tailShape = (
  rest: readonly Clause[],
  last: Extract<Clause, { kind: 'return' }>,
  firstCount: string,
  startVar: string,
): Tail | null => {
  const keyed = new Set([startVar]);
  const readsFirst = (c: { readonly projection: With['projection'] }, at: number): boolean => {
    const e = c.projection.items[at]?.expr;

    return e?.kind === 'var' && e.name === firstCount;
  };

  if (rest.length === 1) {
    const ret = keyAndCount(last, keyed);

    return ret !== null && readsFirst(last, ret.keyAt) ? { kind: 'rows', keyAt: ret.keyAt } : null;
  }

  const [w2] = rest;

  if (w2.kind !== 'with' || last.projection.items.length !== 1) {
    return null;
  }

  const second = keyAndCount(w2, keyed);

  if (second === null || !readsFirst(w2, second.keyAt)) {
    return null;
  }

  const f = foldOf(last.projection.items[0].expr, second.count);

  return f === null ? null : { kind: 'fold', fold: f };
};

export const detectWithCountHistogram = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const [m, w1, ...rest] = clauses;
  const shape = m?.kind === 'match' ? chainShapeOf(m, 1) : null;

  if (shape === null || w1?.kind !== 'with' || (rest.length !== 1 && rest.length !== 2)) {
    return null;
  }

  const startVar = shape.pattern.start.variable;
  const nodeVars = new Set([startVar, ...shape.pattern.segments.map((s) => s.node.variable)]);
  const first = keyAndCount(w1, nodeVars);

  if (first === null || first.key !== startVar || startVar === undefined) {
    return null;
  }

  const last = rest.at(-1);
  const cret = compiled.at(-1);

  if (last?.kind !== 'return' || cret?.kind !== 'return' || !plain(last.projection)) {
    return null;
  }

  const names = cret.projection.items.map((it) => it.name);
  const shapeKind = tailShape(rest, last, first.count, startVar);

  if (shapeKind === null) {
    return null;
  }

  const [lvl] = shape.levels;
  const askKey = `withhist:${shape.startLabel ?? ''}:${shape.levels
    .map((l) => `${l.forward ? '>' : '<'}${l.type}:${l.label ?? ''}`)
    .join('|')}`;
  const result = shapeKind;

  return (graph: Graph, _params: Params) => {
    if (
      !csrIsBuilt(graph, lvl.forward, [lvl.type]) &&
      !csrIsBuilt(graph, !lvl.forward, [lvl.type]) &&
      !csrAskedBefore(graph, askKey)
    ) {
      return null;
    }

    const { f } = walksFromStart(graph, shape.levels, shape.startLabel);
    const tally = new Map<number, number>();

    for (const d of f) {
      if (d !== 0) {
        tally.set(d, (tally.get(d) ?? 0) + 1);
      }
    }

    if (result.kind === 'rows') {
      return [...tally].map(([d, n]): Row => {
        const row: Row = {};

        for (const [i, out] of names.entries()) {
          row[out] = i === result.keyAt ? d : n;
        }

        return row;
      });
    }

    const value = fold(result.fold, [...tally.values()]);

    return value === null ? null : [{ [names[0]]: value }];
  };
};

/** Item 3116's fold, else item 3182's histogram, else item 3441's distinct-then-hop count: one slot in `compileLinear`. */
export const detectWithCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null =>
  detectWithCountFold(clauses, compiled) ??
  detectWithCountHistogram(clauses, compiled) ??
  // Item 3441: `WITH DISTINCT <far> MATCH (<far>)-[:T]->(c) RETURN count(*)`, from the reached set's degrees.
  detectDistinctThenHopCount(clauses, compiled);
