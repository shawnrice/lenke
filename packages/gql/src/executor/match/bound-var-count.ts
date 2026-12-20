/**
 * Item 3246 (built at 3243, parked until 3245 lifted item 2497's refusal): in `<non-optional MATCHes> RETURN …`, `count(v)` of a NODE or EDGE variable those matches bind is
 * `count(*)`: a bound element is never null, so it counts every row.
 *
 * GUARDS: every clause before the RETURN is a non-optional MATCH (an OPTIONAL one can bind null); no pattern carries
 * a quantified segment (its variables are GROUP variables, bound to lists); `v` is not a path variable; the count is
 * not DISTINCT; and only ALIASED items are rewritten (an un-aliased column is NAMED after its text). The count rungs
 * take `count(*)`: `MATCH (a:Q)-[r:E]->(b)-[:E]->(c) RETURN count(r)` read 192 ms against `count(*)`'s 9 (200,000
 * nodes / fanout 8).
 */
import type { Clause, Expr, ReturnItem } from '../../ast.js';
import { patternVars } from '../core.js';

const STAR: Expr = { kind: 'func', name: 'count', args: [], distinct: false, star: true };

const boundElements = (clauses: readonly Clause[]): ReadonlySet<string> | undefined => {
  const bound = new Set<string>();

  for (const c of clauses) {
    if (c?.kind !== 'match' || c.optional) {
      return undefined;
    }

    for (const p of c.patterns) {
      if (p.segments.some((s) => s.rel.quantifier !== undefined || s.hopFrom !== undefined)) {
        return undefined;
      }
    }

    const paths = new Set(c.patterns.flatMap((p) => (p.pathVar === undefined ? [] : [p.pathVar])));

    for (const v of patternVars(c.patterns)) {
      if (!paths.has(v)) {
        bound.add(v);
      }
    }
  }

  return bound;
};

const rewriteItem = (item: ReturnItem, bound: ReadonlySet<string>): ReturnItem => {
  const { expr } = item;
  const [arg] = expr.kind === 'func' ? expr.args : [];

  return item.alias !== undefined &&
    expr.kind === 'func' &&
    expr.name.toLowerCase() === 'count' &&
    !expr.distinct &&
    !expr.star &&
    expr.args.length === 1 &&
    arg?.kind === 'var' &&
    bound.has(arg.name)
    ? { ...item, expr: STAR }
    : item;
};

export const boundVarCountAsStar = (clauses: readonly Clause[]): readonly Clause[] => {
  const ret = clauses.at(-1);

  if (ret?.kind !== 'return' || clauses.length < 2) {
    return clauses;
  }

  const bound = boundElements(clauses.slice(0, -1));

  if (bound === undefined || bound.size === 0) {
    return clauses;
  }

  const items = ret.projection.items.map((item) => rewriteItem(item, bound));

  return items.every((it, i) => it === ret.projection.items[i])
    ? clauses
    : [...clauses.slice(0, -1), { ...ret, projection: { ...ret.projection, items } }];
};
