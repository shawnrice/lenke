/**
 * Item 3160: `sum(coalesce(e, 0))` IS `sum(e)` in this engine, exactly, so it is normalized to it.
 *
 * WHY IT IS AN IDENTITY, each step checked against the general path rather than assumed:
 *
 *   - `sum` drops nulls before folding and answers 0 for an EMPTY or ALL-NULL input (`MATCH (x:None) RETURN sum(x.n)`
 *     and `… WHERE x.n IS NULL RETURN sum(x.n)` both read `0`). So a row whose `e` is null contributes nothing to
 *     `sum(e)` and an exact 0 to the coalesced sum, and the two agree even when EVERY row is null.
 *   - Adding an exact 0 never changes a partial sum: the fold starts at 0, so the accumulator is never `-0`, and
 *     `x + 0 === x` for every other f64 including NaN and the infinities.
 *   - `coalesce(e, 0)` evaluates `e` either way, so whatever `e` raises it raises in both spellings, and a non-numeric
 *     `e` reaches `sum` unchanged in both.
 *
 * WHAT IT BUYS: `unoptionalizeForAggregate` treats an OPTIONAL MATCH's null-padded rows as invisible to an
 * argument-taking aggregate, which `coalesce(z.n, 0)` is not — it turns the padding into zeros. So `MATCH (a:Q)
 * OPTIONAL MATCH (a)-[:F]->(z:Q) RETURN sum(coalesce(z.n, 0))` took no rung (134 ms at 200,000 vertices) where
 * `sum(z.n)` took one (18). The default MUST be the literal 0: any other `c` adds `c` per null row.
 *
 * `sum(DISTINCT …)` is left alone. It is also an identity, but nothing measured asks for it. So is a THREE-argument
 * `coalesce(e, 0, …)`, which stops at the 0; only the two-argument form is matched.
 */
import type { Clause, Expr } from '../../ast.js';

const unwrap = (e: Expr): Expr => {
  if (e.kind !== 'func' || e.name !== 'sum' || e.distinct || e.star || e.args.length !== 1) {
    return e;
  }

  const [arg] = e.args;

  if (arg.kind !== 'func' || arg.name !== 'coalesce' || arg.args.length !== 2) {
    return e;
  }

  const [inner, dflt] = arg.args;

  if (dflt.kind !== 'lit' || dflt.value !== 0) {
    return e;
  }

  return { ...e, args: [inner] };
};

export const normalizeSumCoalesceZero = (clauses: readonly Clause[]): readonly Clause[] => {
  let changed = false;
  const out = clauses.map((clause) => {
    if (clause.kind !== 'return' && clause.kind !== 'with') {
      return clause;
    }

    const { projection } = clause;
    let touched = false;
    const items = projection.items.map((it) => {
      const expr = unwrap(it.expr);

      if (expr === it.expr) {
        return it;
      }

      touched = true;

      // No alias is needed to keep an un-aliased column's name: `columnName` names EVERY call `expr`, so `sum(z.n)` and
      // `sum(coalesce(z.n, 0))` share it (a mutant adding one survived as equivalent).
      return { ...it, expr };
    });

    if (!touched) {
      return clause;
    }

    changed = true;

    return { ...clause, projection: { ...projection, items } };
  });

  return changed ? out : clauses;
};
