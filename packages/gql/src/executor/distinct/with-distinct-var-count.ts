/**
 * Item 3236: `<non-optional MATCHes binding v> WITH DISTINCT v RETURN count(*)` is `… RETURN count(DISTINCT v)`.
 *
 * WHY IT IS THE SAME NUMBER: `WITH DISTINCT v` keeps one row per distinct `v`, and `count(*)` counts those rows;
 * `count(DISTINCT v)` counts the distinct non-null values of `v`. The two differ only on a NULL `v` (kept as a row by
 * the first, ignored by the second), so the pass requires every clause before the `WITH` to be a NON-OPTIONAL `MATCH`
 * and `v` to be bound by one of their patterns: a node or edge a match binds is never null (a match WHERE only drops
 * rows). The `WITH` must carry nothing else (no alias, WHERE, ORDER BY, SKIP, LIMIT) and the RETURN must be exactly one `count(*)`.
 *
 * Item 3047 took the property-read spelling (`WITH DISTINCT a.k AS k`); a whole node was left: `MATCH
 * (a:P)-[:E]->(b) WITH DISTINCT b RETURN count(*)` read 1525 ms against `count(DISTINCT b)`'s 85 at 200,000 nodes /
 * fanout 8.
 */
import type { Clause, Expr } from '../../ast.js';
import { patternVars } from '../core.js';

const countStar = (expr: Expr): boolean =>
  expr.kind === 'func' && expr.name.toLowerCase() === 'count' && expr.star && !expr.distinct;

export const withDistinctVarCount = (clauses: readonly Clause[]): readonly Clause[] => {
  const [ret, withClause] = [clauses.at(-1), clauses.at(-2)];
  const prefix = clauses.slice(0, -2);

  if (
    withClause?.kind !== 'with' ||
    ret?.kind !== 'return' ||
    prefix.length === 0 ||
    !prefix.every((c) => c?.kind === 'match' && !c.optional)
  ) {
    return clauses;
  }

  const w = withClause.projection;
  const r = ret.projection;
  const [item] = w.items;

  if (
    !w.distinct ||
    w.star ||
    w.items.length !== 1 ||
    item.expr.kind !== 'var' ||
    (item.alias !== undefined && item.alias !== item.expr.name) ||
    withClause.where !== undefined ||
    w.orderBy !== undefined ||
    w.skip !== undefined ||
    w.limit !== undefined ||
    r.star ||
    r.distinct ||
    r.items.length !== 1 ||
    !countStar(r.items[0].expr) ||
    r.orderBy !== undefined ||
    r.skip !== undefined ||
    r.limit !== undefined ||
    r.groupBy !== undefined ||
    r.having !== undefined
  ) {
    return clauses;
  }

  const { name } = item.expr;
  const bound = new Set<string>();

  // A PATH variable is excluded: a path's DISTINCT key and its `count(DISTINCT …)` key are not shown to agree here.
  const paths = new Set<string>();

  for (const c of prefix) {
    if (c?.kind === 'match') {
      for (const v of patternVars(c.patterns)) {
        bound.add(v);
      }

      for (const p of c.patterns) {
        if (p.pathVar !== undefined) {
          paths.add(p.pathVar);
        }
      }
    }
  }

  if (!bound.has(name) || paths.has(name)) {
    return clauses;
  }

  const counted: Expr = {
    kind: 'func',
    name: 'count',
    args: [{ kind: 'var', name }],
    distinct: true,
    star: false,
  };
  const replaced: Clause = {
    ...ret,
    projection: { ...r, items: [{ ...r.items[0], expr: counted }] },
  };

  return [...prefix, replaced];
};
