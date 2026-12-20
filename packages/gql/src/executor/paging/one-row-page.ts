/**
 * Item 3242: an UNGROUPED aggregating RETURN delivers exactly ONE row, whether or not anything matched, so its own
 * `ORDER BY`, a literal `LIMIT n >= 1` and `SKIP 0` cannot change the answer, and are dropped. `LIMIT 0`, `SKIP n >= 1`
 * and a parameter are kept: they can empty the result.
 *
 * ONE ROW: not `*`, no GROUP BY / HAVING, and every item carries an aggregate (an item without one is an implicit
 * group key). Unlike `oneOrderFreeRow`, which guards a sort IN FRONT of the aggregation, this sort runs AFTER it, over
 * the one output row, so every aggregate (`collect` included) qualifies. The sort keys must be fault-free
 * (`faultFreeSortKey`: a variable or one property read), so dropping them skips nothing that could raise.
 *
 * WHY: the page kept the query off every count rung. `MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(*) AS c ORDER BY c`
 * read 197 ms and `… LIMIT 1` 189, against the bare count's 9, at 200,000 nodes / fanout 8.
 */
import type { Clause } from '../../ast.js';
import { faultFreeSortKey } from '../core.js';
import { hasAggregate } from '../scalars.js';

const oneRow = (ret: Extract<Clause, { kind: 'return' }>): boolean => {
  const proj = ret.projection;

  return (
    !proj.star &&
    proj.groupBy === undefined &&
    proj.having === undefined &&
    proj.items.length > 0 &&
    proj.items.every((it) => hasAggregate(it.expr))
  );
};

export const dropOneRowPage = (clauses: readonly Clause[]): readonly Clause[] => {
  const ret = clauses.at(-1);

  if (ret?.kind !== 'return' || !oneRow(ret)) {
    return clauses;
  }

  const { orderBy, skip, limit, ...rest } = ret.projection;
  const keepOrder =
    orderBy !== undefined && orderBy.length > 0 && !orderBy.every((s) => faultFreeSortKey(s.expr));
  const keepSkip = skip !== undefined && skip !== 0;
  const keepLimit = limit !== undefined && !(typeof limit === 'number' && limit >= 1);

  if (
    (orderBy === undefined || keepOrder) &&
    (skip === undefined || keepSkip) &&
    (limit === undefined || keepLimit)
  ) {
    return clauses;
  }

  const projection = {
    ...rest,
    ...(keepOrder ? { orderBy } : {}),
    ...(keepSkip ? { skip } : {}),
    ...(keepLimit ? { limit } : {}),
  };

  return [...clauses.slice(0, -1), { ...ret, projection }];
};
