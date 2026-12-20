/**
 * Item 3209: `MATCH <p> [WHERE w] WITH <x1> AS a1, … WHERE f(a1, …) RETURN count(*) AS c` is normalized to
 * `MATCH <p> WHERE [w AND] f(x1, …) RETURN count(*) AS c`.
 *
 * WHY: a NON-aggregating `WITH` keeps every row and only renames, so filtering its aliases is filtering the
 * expressions they name, row for row, in the same order after the MATCH's own filter. And `count(*)` reads nothing the
 * `WITH` dropped. The rewritten query is a plain filtered count, which the count rungs already serve. `MATCH (a:P) WITH
 * a.k AS k WHERE k > 50 RETURN count(*)` built a row per vertex and a projection per row (63 ms warm, 140 cold at
 * 200,000 vertices).
 *
 * WHAT KEEPS IT EXACT:
 * - Only `prop` / `var` WITH items, which cannot RAISE. The original evaluates EVERY item for every row, so an unused
 *   item that raises would raise there and not here.
 * - The substitution is `substituteVarsDeep`, which leaves a name inside an arm it does not descend into, and the
 *   free-variable re-check then DECLINES. A missed arm costs the rewrite, never an answer.
 * - The new `WHERE` may read only the MATCH's own variables.
 * - No DISTINCT / ORDER BY / SKIP / LIMIT on the WITH. The RETURN must be a bare single `count(*)`.
 */
import type { Clause, Expr } from '../../ast.js';
import { freePredicateVars, substituteVarsDeep } from '../expr-analysis.js';

const patternVariables = (m: Extract<Clause, { kind: 'match' }>): Set<string> => {
  const names = new Set<string>();

  for (const p of m.patterns) {
    if (p.start.variable !== undefined) {
      names.add(p.start.variable);
    }

    for (const seg of p.segments) {
      if (seg.rel.variable !== undefined) {
        names.add(seg.rel.variable);
      }

      if (seg.node.variable !== undefined) {
        names.add(seg.node.variable);
      }
    }

    if (p.pathVar !== undefined) {
      names.add(p.pathVar);
    }
  }

  return names;
};

const bareCountStar = (c: Clause): boolean => {
  if (c.kind !== 'return') {
    return false;
  }

  const { projection } = c;
  const [item] = projection.items;
  const e = item?.expr;

  return (
    projection.items.length === 1 &&
    !projection.star &&
    !projection.distinct &&
    projection.groupBy === undefined &&
    projection.having === undefined &&
    (projection.orderBy?.length ?? 0) === 0 &&
    projection.skip === undefined &&
    projection.limit === undefined &&
    e?.kind === 'func' &&
    e.name === 'count' &&
    e.star &&
    !e.distinct
  );
};

export const inlineWithFilterCount = (clauses: readonly Clause[]): readonly Clause[] => {
  const [m, w, ret, ...more] = clauses;

  if (
    more.length > 0 ||
    m?.kind !== 'match' ||
    m.optional ||
    w?.kind !== 'with' ||
    w.where === undefined ||
    ret === undefined ||
    !bareCountStar(ret)
  ) {
    return clauses;
  }

  const { projection } = w;

  if (
    projection.star ||
    projection.distinct ||
    projection.groupBy !== undefined ||
    projection.having !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length === 0 ||
    !projection.items.every((it) => it.expr.kind === 'prop' || it.expr.kind === 'var')
  ) {
    return clauses;
  }

  // An item's name: its alias, or a bare variable's own name (`WITH b` keeps `b`); a prop needs an alias.
  const named = projection.items.map((it) => ({
    name: it.alias ?? (it.expr.kind === 'var' ? it.expr.name : undefined),
    expr: it.expr,
  }));

  if (named.some((it) => it.name === undefined)) {
    return clauses;
  }

  const bound = new Map<string, Expr>(named.map((it) => [it.name!, it.expr]));
  const { expr: filter } = substituteVarsDeep(w.where, bound);
  const own = patternVariables(m);

  if ([...freePredicateVars(filter)].some((name) => !own.has(name))) {
    return clauses;
  }

  const where: Expr = m.where === undefined ? filter : { kind: 'and', items: [m.where, filter] };

  return [{ ...m, where }, ret];
};
