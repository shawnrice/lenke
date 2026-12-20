/**
 * Item 3235: a `WITH … ORDER BY` with no `SKIP` / `LIMIT`, followed straight by a `RETURN` of nothing but `count` /
 * `sum` / `avg` / `min` / `max` aggregates (no grouping key), DROPS its `ORDER BY`.
 *
 * WHY IT CANNOT CHANGE THE ANSWER: with no `SKIP` / `LIMIT` the sort selects no rows, it only orders them, and an
 * aggregate's input order is not part of its result. `count` ignores order; `min` / `max` are order-insensitive up to
 * which of two EQUAL values is returned; and `sum` / `avg` are covered by the float-aggregate PRECISION contract (item
 * 2401: reassociation is permitted, the bits of a float sum are not contracted). `collect` is excluded: its element
 * order is unspecified by contract (item 2404) but tests pin the walk order. The sort keys must be plain variables or
 * properties, so dropping them skips no evaluation that could raise.
 *
 * WHY IT MATTERS: it runs before `dropPassThroughWith`, so `WITH b ORDER BY b.n RETURN count(*)` loses the sort, then
 * the pass-through `WITH b`, and reaches the hop count. `MATCH (a:P)-[:E]->(b) WITH b ORDER BY b.n RETURN count(*)`
 * read 1575 ms and `… WITH b.n AS n ORDER BY n RETURN max(n)` 1839 at 200,000 nodes / fanout 8, sorting 1.6M rows to
 * produce one number.
 */
import type { Clause, Expr } from '../../ast.js';

const ORDER_FREE: ReadonlySet<string> = new Set(['count', 'sum', 'avg', 'min', 'max']);

const plainKey = (expr: Expr): boolean => expr.kind === 'var' || expr.kind === 'prop';

const onlyOrderFreeAggregates = (clause: Clause | undefined): boolean => {
  if (clause?.kind !== 'return') {
    return false;
  }

  const { projection } = clause;

  if (
    projection.star ||
    projection.distinct ||
    projection.orderBy !== undefined ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.groupBy !== undefined ||
    projection.having !== undefined ||
    projection.items.length === 0
  ) {
    return false;
  }

  return projection.items.every(
    ({ expr }) => expr.kind === 'func' && ORDER_FREE.has(expr.name.toLowerCase()),
  );
};

export const dropWithOrderBeforeAggregate = (clauses: readonly Clause[]): readonly Clause[] => {
  if (
    !clauses.some((clause) => clause?.kind === 'with' && clause.projection.orderBy !== undefined)
  ) {
    return clauses;
  }

  let changed = false;
  const next = clauses.map((clause, i): Clause => {
    if (
      clause?.kind !== 'with' ||
      clause.projection.orderBy === undefined ||
      clause.projection.skip !== undefined ||
      clause.projection.limit !== undefined ||
      !clause.projection.orderBy.every(({ expr }) => plainKey(expr)) ||
      !onlyOrderFreeAggregates(clauses[i + 1])
    ) {
      return clause;
    }

    changed = true;

    const { orderBy: _dropped, ...projection } = clause.projection;

    return { ...clause, projection };
  });

  return changed ? next : clauses;
};
