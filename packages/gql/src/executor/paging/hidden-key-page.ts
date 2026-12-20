/**
 * Item 3094: `MATCH <chain> RETURN <far element …> ORDER BY <far>.p LIMIT n`, where the key is a property of an
 * ELEMENT output column rather than an output column itself. `outputColumnSorts` declines such a key, so the page
 * fell to the general path: 1,242 ms at one hop, 11,080 at two (200,000 nodes / fanout 8) for `RETURN z ORDER BY z.n
 * LIMIT 10`.
 *
 * `elementPropSorts` resolves it as a HIDDEN key (item 3006's `ColSort.from`), and the level-walk page (items
 * 2920 / 2922) fills it per far vertex. No output column is then a key, so item 3093's run-time tie check guards the
 * page: two DIFFERENT vertices tying on the keys decline to the general path. Only a literal window is taken, and it
 * is sliced here. The level rows are already ranked, and `sortedRows` cannot re-sort on a column it has stripped.
 */
import type { Clause } from '../../ast.js';
import { orderedLevelRows } from '../aggregate/chain-fold-levels.js';
import type { CClause } from '../core.js';
import type { RowsFn } from '../match/hop-projection.js';
import { elementPropSorts } from '../ordered-rows.js';

export const hiddenKeyPage = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
  ret: Extract<Clause, { kind: 'return' }>,
  cols: readonly string[],
  segments?: readonly [min: number, max: number],
): RowsFn | null => {
  const plan = elementPropSorts(ret, cols);

  if (
    plan?.limit === undefined ||
    plan.page !== undefined ||
    !plan.sorts.some((sort) => sort.from !== undefined)
  ) {
    return null;
  }

  const { skip, limit } = plan;
  const rows = orderedLevelRows(clauses, compiled, plan, skip + limit, segments);

  if (rows === null) {
    return null;
  }

  return (graph, params) => {
    const ranked = rows(graph, params);

    return ranked === null ? null : ranked.slice(skip, skip + limit);
  };
};
