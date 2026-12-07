/**
 * Item 3577: moved out of `hop-projection.ts` unchanged, to keep that file under its line cap.
 */
import type { Clause, Expr } from '../ast.js';
import { freePredicateVars, hasSubquery } from './expr-analysis.js';

/**
 * Does the RETURN clause read this name? — item 1850.
 *
 * THE RETURN IS THE ONLY POSSIBLE READER HERE, and that is a property of `optionalHopShape`'s
 * other refusals rather than an assumption: both clauses' `WHERE`s are refused outright
 * (`m.where !== undefined`, `om.where !== undefined`), and `plainRowProjection` refuses a `star`
 * projection, which would bind every name in scope. So nothing but these expressions can mention
 * the edge variable.
 *
 * A SUBQUERY ANYWHERE REFUSES, because `freePredicateVars` does not see inside one — the same
 * guard `nameIsUnread` makes in `rewrites.ts`, restated here rather than imported because that
 * module imports THIS one and the cycle is the larger cost.
 *
 * THE SORT KEYS ARE SEARCHED AND THAT IS UNREACHABLE TODAY — a mutant removing them SURVIVES
 * (item 1850), and the reason is worth stating so the line is not later read as load-bearing or
 * deleted as dead. Two gates get there first: the unordered rung refuses any `orderBy` at all
 * (`plainRowProjection`), and the ordered one (item 1849) refuses a sort key that does not name an
 * OUTPUT COLUMN — so `ORDER BY e.w` is already declined by `outputColumnSorts`, and a key that
 * DOES name an output column is reachable through `projection.items`, which is searched above.
 * The line stays because it costs nothing and the day either gate relaxes it becomes the guard
 * that matters; `groupBy`/`having` are included for the same reason.
 */
export const returnReadsName = (
  ret: Extract<Clause, { kind: 'return' }>,
  name: string,
): boolean => {
  const { projection } = ret;
  const exprs: Expr[] = [
    ...projection.items.map((it) => it.expr),
    ...(projection.orderBy ?? []).map((o) => o.expr),
    ...(projection.groupBy ?? []),
    ...(projection.having === undefined ? [] : [projection.having]),
  ];

  if (exprs.some(hasSubquery)) {
    return true;
  }

  return exprs.some((e) => freePredicateVars(e).has(name));
};
