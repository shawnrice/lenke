/**
 * Item 3448: a WITH's aggregate whose alias NOTHING later reads, and which cannot raise (`collect` / `collect_list` /
 * `count`), becomes `count(*)` under the same alias. The WITH's rows are its groups, which depend on its keys alone, so
 * the rows that continue are the same; a WITH column is never output. `MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs
 * RETURN count(*)` read 266-292 ms building a list per group, where `WITH a, count(*) AS d` reads 11 (census bU18).
 *
 * "Reads" is `mentionsName` over everything after the item: the WITH's own `WHERE`, `HAVING` and `ORDER BY`, and every
 * later clause. That walk is deliberately over-broad (a string literal equal to the alias counts as a read), so its
 * only failure is a declined rewrite.
 */
import type { Clause, Expr } from '../../ast.js';
import { mentionsName } from '../expr-analysis.js';

const QUIET = new Set(['collect', 'collect_list', 'count']);

const STAR_COUNT: Expr = { kind: 'func', name: 'count', args: [], distinct: false, star: true };

const quietAggregate = (e: Expr): boolean =>
  e.kind === 'func' &&
  QUIET.has(e.name.toLowerCase()) &&
  !(e.star && e.name.toLowerCase() === 'count');

export const unreadWithAggregateAsCount = (clauses: readonly Clause[]): readonly Clause[] => {
  let out: Clause[] | undefined;

  for (let i = 0; i < clauses.length; i += 1) {
    const w = clauses[i];

    if (w.kind !== 'with' || w.projection.star) {
      continue;
    }

    const p = w.projection;
    const after = {
      where: w.where,
      having: p.having,
      orderBy: p.orderBy,
      rest: clauses.slice(i + 1),
    };
    let changed = false;
    const items = p.items.map((item) => {
      if (
        item.alias === undefined ||
        !quietAggregate(item.expr) ||
        mentionsName(after, item.alias)
      ) {
        return item;
      }

      changed = true;

      return { ...item, expr: STAR_COUNT };
    });

    if (changed) {
      out ??= [...clauses];
      out[i] = { ...w, projection: { ...p, items } };
    }
  }

  return out ?? clauses;
};
