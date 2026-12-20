/**
 * Item 3288: `MATCH <P> WITH <keys…>, collect(v) AS xs FOR x IN xs RETURN count(*) AS c` is `MATCH <P> RETURN count(*)
 * AS c`, when `v` is a NODE variable of the required `MATCH`.
 *
 * WHY THE COUNT IS THE SAME. Every row of a required match binds `v` to a node, never null, so `collect(v)` drops
 * nothing: each group's list holds exactly that group's rows. `FOR` emits one row per element, so the total is Σ over
 * the groups of their sizes — the match's row count, whatever the keys partition it by. With no rows, a keyed `WITH`
 * makes no group and a key-less one makes one EMPTY list; `FOR` emits nothing either way, and `count(*)` is 0, as the
 * bare match answers.
 *
 * The keys must be bare variables or properties (nothing that could raise or change the row set); the `WITH` carries
 * no `WHERE`, page, sort, `DISTINCT`, `GROUP BY` or `HAVING`; `FOR` has no ordinality; the `RETURN` is one bare
 * `count(*)` with nothing else. `MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN bs RETURN count(*)` read
 * 299 ms at 200,000 vertices / fanout 8, building a list per start and a row per element.
 */
import type { Clause, Expr, Projection } from '../../ast.js';

const bare = (p: Projection): boolean =>
  !p.star &&
  !p.distinct &&
  p.groupBy === undefined &&
  p.having === undefined &&
  (p.orderBy?.length ?? 0) === 0 &&
  p.skip === undefined &&
  p.limit === undefined;

const nodeVars = (c: Extract<Clause, { kind: 'match' }>): Set<string> => {
  const out = new Set<string>();

  for (const p of c.patterns) {
    if (p.start.variable !== undefined) {
      out.add(p.start.variable);
    }

    for (const s of p.segments) {
      if (s.node.variable !== undefined) {
        out.add(s.node.variable);
      }
    }
  }

  return out;
};

const isCountStar = (e: Expr): boolean =>
  e.kind === 'func' && e.name === 'count' && e.star && !e.distinct;

export const collectUnwindCount = (clauses: readonly Clause[]): readonly Clause[] => {
  if (clauses.length !== 4) {
    return clauses;
  }

  const [m, w, f, r] = clauses;

  if (
    m.kind !== 'match' ||
    m.optional ||
    w.kind !== 'with' ||
    w.where !== undefined ||
    !bare(w.projection) ||
    f.kind !== 'for' ||
    f.ordinality !== undefined ||
    f.list.kind !== 'var' ||
    r.kind !== 'return' ||
    !bare(r.projection) ||
    r.projection.items.length !== 1 ||
    !isCountStar(r.projection.items[0].expr)
  ) {
    return clauses;
  }

  const listName = f.list.name;
  const vars = nodeVars(m);
  let collects = 0;

  for (const item of w.projection.items) {
    const e = item.expr;

    if (e.kind === 'func' && e.name === 'collect') {
      const [arg] = e.args;

      if (
        e.distinct ||
        e.star ||
        e.args.length !== 1 ||
        arg.kind !== 'var' ||
        !vars.has(arg.name) ||
        item.alias !== listName
      ) {
        return clauses;
      }

      collects += 1;
    } else if (e.kind !== 'var' && e.kind !== 'prop') {
      return clauses;
    }
  }

  // `=== 1` against `>= 1` is an EQUIVALENT mutant (item 3288): a second collect needs a second alias, which the
  // `item.alias !== listName` test above already refuses. It stays as the statement that ONE list is unwound.
  return collects === 1 ? [m, r] : clauses;
};
