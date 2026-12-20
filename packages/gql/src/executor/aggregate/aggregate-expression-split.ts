/**
 * Item 3210: an UNGROUPED `RETURN` whose items are EXPRESSIONS over aggregates (`sum(a.n) / count(*)`) is split into an
 * aggregating `WITH` of the bare aggregates and a `RETURN` of the expression over their names:
 *
 *   MATCH <p> RETURN f(agg1, agg2) AS c   ->   MATCH <p> WITH agg1 AS ' agg0', agg2 AS ' agg1' RETURN f(' agg0', ' agg1') AS c
 *
 * WHY: the bare-aggregate projection is what the aggregate rungs answer (`multiNodeAggregate` folds several over one
 * scan), and item 2977's aggregating-WITH prefix runs `MATCH … RETURN <that projection>` on its rung and feeds the
 * one row to the clauses after it. An expression around the aggregates sent the whole query to the general path, a
 * binding per row for ONE row of output: `MATCH (a:P) RETURN sum(a.n) / count(*)` read 66-82 ms at 200,000 vertices.
 *
 * EXACT: an ungrouped aggregation has exactly ONE row whether or not anything matched, on both sides, and `f` is
 * evaluated once over the same aggregate values. Each output column keeps its NAME (an un-aliased item gets
 * `columnName` of its original expression as the alias). The hidden aliases start with a space, which no GQL
 * identifier can contain.
 *
 * ONLY: `[match, return]`; a RETURN with no GROUP BY / HAVING / DISTINCT / ORDER BY / SKIP / LIMIT and no `*`; every
 * item's aggregates lie inside a WHITELISTED wrapper (arithmetic, negation, comparison, concatenation, boolean
 * connectives, scalar function calls, literals, parameters) with NOTHING outside an aggregate reading a variable (no
 * group key); at least one item that is not already a bare aggregate; and TWO or more aggregates in all (one wrapped
 * aggregate is item 1197's route).
 */
import type { Clause, Expr } from '../../ast.js';
import { columnName } from '../rows.js';
import { AGGREGATES, hasAggregate } from '../scalars.js';

type Agg = Extract<Expr, { kind: 'func' }>;

/** Aggregates that cannot raise, so computing them eagerly ahead of a lazy CASE changes nothing (item 3248). */
const NON_RAISING: ReadonlySet<string> = new Set(['count', 'min', 'max']);

const loneCountStar = (agg: Agg): boolean =>
  agg.name.toLowerCase() === 'count' && agg.star && !agg.distinct;

/** `e` with each aggregate replaced by a hidden name (recorded in `aggs`), or `undefined` outside the whitelist. */
const replaceAggregates = (e: Expr, aggs: Agg[]): Expr | undefined => {
  const all = (xs: readonly Expr[]): Expr[] | undefined => {
    const out: Expr[] = [];

    for (const x of xs) {
      const r = replaceAggregates(x, aggs);

      if (r === undefined) {
        return undefined;
      }

      out.push(r);
    }

    return out;
  };

  switch (e.kind) {
    case 'lit':
    case 'param':
      return e;
    case 'func': {
      if (AGGREGATES.has(e.name)) {
        aggs.push(e);

        return { kind: 'var', name: ` agg${aggs.length - 1}` };
      }

      const args = all(e.args);

      return args === undefined ? undefined : { ...e, args };
    }
    case 'arith': {
      const head = replaceAggregates(e.head, aggs);
      const tail = all(e.tail.map(([, t]) => t));

      return head === undefined || tail === undefined
        ? undefined
        : { ...e, head, tail: e.tail.map(([op], i) => [op, tail[i]] as const) };
    }
    case 'index': {
      // Item 3657: a SUBSCRIPT over an aggregate (`collect(b.n)[0]`). Both the base and the index go through the same
      // whitelist, so an index reading a variable still declines; the subscript is evaluated once per group after the
      // split, over the same aggregate value, exactly as the general path evaluates the item once per group.
      const base = replaceAggregates(e.base, aggs);
      const index = replaceAggregates(e.index, aggs);

      return base === undefined || index === undefined ? undefined : { ...e, base, index };
    }
    case 'neg': {
      const expr = replaceAggregates(e.expr, aggs);

      return expr === undefined ? undefined : { ...e, expr };
    }
    case 'compare': {
      const left = replaceAggregates(e.left, aggs);
      const right = replaceAggregates(e.right, aggs);

      return left === undefined || right === undefined ? undefined : { ...e, left, right };
    }
    case 'concat':
    case 'and':
    case 'or':
    case 'xor': {
      const items = all(e.items);

      return items === undefined ? undefined : { ...e, items };
    }
    case 'case': {
      // Item 3248: a CASE whose aggregates cannot RAISE. The general path evaluates a CASE LAZILY (an aggregate in an
      // untaken branch is never computed: `CASE WHEN true THEN count(*) ELSE sum(a.s) END` over strings answers), while
      // the split computes every aggregate up front, so a raising one (`sum` / `avg` over a non-number) would raise
      // where the general path does not. `count`, `min` and `max` (the total order) never raise.
      const before = aggs.length;
      const subject = e.subject === undefined ? undefined : replaceAggregates(e.subject, aggs);
      const whens = e.whens.map(({ when, then }) => ({
        when: replaceAggregates(when, aggs),
        // `then` is the AST's own field name for a WHEN arm, not a Promise protocol.
        // eslint-disable-next-line unicorn/no-thenable
        then: replaceAggregates(then, aggs),
      }));
      const elseExpr = e.elseExpr === undefined ? undefined : replaceAggregates(e.elseExpr, aggs);

      if (
        (e.subject !== undefined && subject === undefined) ||
        whens.some((w) => w.when === undefined || w.then === undefined) ||
        (e.elseExpr !== undefined && elseExpr === undefined) ||
        aggs.slice(before).some((a) => !NON_RAISING.has(a.name.toLowerCase()))
      ) {
        return undefined;
      }

      return {
        ...e,
        ...(subject === undefined ? {} : { subject }),
        whens: whens as { when: Expr; then: Expr }[],
        ...(elseExpr === undefined ? {} : { elseExpr }),
      };
    }
    default:
      return undefined;
  }
};

export const splitAggregateExpressions = (clauses: readonly Clause[]): readonly Clause[] => {
  const [m, ret, ...more] = clauses;

  // Item 3251: an aggregating WITH followed by more clauses splits the same way: [MATCH, WITH(keys, bare aggregates),
  // WITH(keys, expressions), …rest]. The rest is untouched, and the second WITH produces the same columns under the same
  // names. A WITH carrying its own WHERE declines (its filter would read the expressions).
  const viaWith = ret?.kind === 'with' && more.length > 0 && ret.where === undefined;

  if (m?.kind !== 'match' || !((ret?.kind === 'return' && more.length === 0) || viaWith)) {
    return clauses;
  }

  const { projection } = ret;

  if (
    projection.star ||
    projection.distinct ||
    projection.groupBy !== undefined ||
    projection.having !== undefined ||
    projection.items.length === 0 ||
    projection.items.every((it) => it.expr.kind === 'func' && AGGREGATES.has(it.expr.name))
  ) {
    return clauses;
  }

  const aggs: Agg[] = [];
  const items = [];
  // Item 3249: GROUP KEYS. An item with no aggregate that is a plain variable or property is a key: it is carried
  // through the WITH under a hidden name and read back under its own, so the WITH groups exactly as the RETURN would
  // have (one row per distinct key tuple) and the RETURN maps each group's row once. Any other aggregate-free item
  // declines, and a key read INSIDE an aggregate expression still fails the whitelist (no variable outside an
  // aggregate), as item 3210 required.
  const keys: { expr: Expr; alias: string }[] = [];
  let wrapped = false;

  for (const it of projection.items) {
    if (!hasAggregate(it.expr)) {
      if (it.expr.kind !== 'var' && it.expr.kind !== 'prop') {
        return clauses;
      }

      const hidden = ` key${keys.length}`;

      keys.push({ expr: it.expr, alias: hidden });
      items.push({
        ...it,
        expr: { kind: 'var', name: hidden } as Expr,
        alias: it.alias ?? columnName(it.expr),
      });
      continue;
    }

    wrapped ||= !(it.expr.kind === 'func' && AGGREGATES.has(it.expr.name));

    const expr = replaceAggregates(it.expr, aggs);

    if (expr === undefined) {
      return clauses;
    }

    items.push({ ...it, expr, alias: it.alias ?? columnName(it.expr) });
  }

  // TWO OR MORE aggregates: ONE wrapped aggregate (`size(collect(…))`, `abs(min(…) - 10)`) is item 1197's, which routes
  // it to `nodeAggregate` directly, and its route tests pin that. Item 3240: EXCEPT a lone bare `count(*)`, which item
  // 1197 does not route and which the count rungs answer only BARE (item 3238 made them refuse `2 * count(*)`, so a
  // wrapped two-hop count fell to the general path: ~970 ms against the bare count's 9).
  // Item 3241: and ANY lone wrapped aggregate when the MATCH walks an EDGE. Item 1197's routes are node-only matches
  // (`MATCH (a:P) RETURN abs(min(a.k) - 10)`); over a hop, a lone wrapped aggregate reached no rung at all:
  // `MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN avg(c.n) + 1` read 1672 ms against `avg(c.n)`'s fold.
  const walksAnEdge = m.patterns.some((p) => p.segments.length > 0);

  // Item 3549: ONE wrapped aggregate is item 1197's route only UNGROUPED. With a group key nothing took it:
  // `MATCH (n:P) RETURN n.k AS k, round(avg(n.n)) AS a` read 56-60 ms and 3.0M objects on the general path, against
  // 12.7 for the bare `avg` on `groupedNodeAggregate`. Split, it is that rung plus a per-group `round`.
  if (
    !wrapped ||
    (aggs.length < 2 &&
      !(aggs.length === 1 && (loneCountStar(aggs[0]) || walksAnEdge || keys.length > 0)))
  ) {
    return clauses;
  }

  // Item 3250: ORDER BY / SKIP / LIMIT stay on the RETURN, which still produces the same columns under the same names, so
  // a sort key that is a bare OUTPUT ALIAS means the same thing after the split. A key reading an original variable or
  // an aggregate (`ORDER BY count(*)`, `ORDER BY a.n`) would be out of scope past the WITH, so it declines.
  const outputs = new Set(items.map((it) => it.alias));

  if (!(projection.orderBy ?? []).every((o) => o.expr.kind === 'var' && outputs.has(o.expr.name))) {
    return clauses;
  }

  const w: Clause = {
    kind: 'with',
    projection: {
      star: false,
      distinct: false,
      items: [...keys, ...aggs.map((agg, i) => ({ expr: agg, alias: ` agg${i}` }))],
    },
  };

  return [m, w, { ...ret, projection: { ...projection, items } }, ...more];
};
