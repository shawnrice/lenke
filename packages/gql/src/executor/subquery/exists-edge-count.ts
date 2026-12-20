/**
 * Item 3193: `MATCH (a…) WHERE EXISTS { [MATCH] (a)-[r…]-(z…) WHERE <f> } RETURN count(*) AS c` is normalized to
 * `MATCH (a…)-[r…]-(z…) WHERE <f> RETURN count(DISTINCT a) AS c`.
 *
 * WHY: both count the starts that have at least one matching edge. The EXISTS form ran the subquery per start
 * (400-416 ms at 200,000 vertices / fanout 8 for `EXISTS { MATCH (a)-[r:E]->() WHERE r.w > 2 }`), while the
 * `count(DISTINCT a)` form is item 3192's per-start existence rung (89). Spelled as a REWRITE rather than a rung of its
 * own because one was tried first and never ran: an earlier `runLinear` rung answers the EXISTS shape before the slot
 * it sat in, and that list is at its complexity budget. The rewritten query is admitted or declined by item 3192's
 * gates exactly as if written that way.
 *
 * ONLY: exactly `[match, return]`; the outer match one node-only pattern with a variable and no path variable; the
 * `WHERE` exactly the `exists` (carrying only its pattern and `WHERE`); its one pattern starting at the outer variable
 * itself with no label / properties / `WHERE` of its own (the correlation, nothing more), then ONE hop; the inner
 * variables distinct from the outer one; a `WHERE` inside (without one, the plain existence rungs already serve the
 * shape); and a bare single-row `RETURN count(*)` WITH an alias, so the output column keeps its name.
 */
import type { Clause, Expr } from '../../ast.js';

const countStarAliased = (c: Clause): boolean => {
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
    item.alias !== undefined &&
    e?.kind === 'func' &&
    e.name === 'count' &&
    e.star
  );
};

export const normalizeExistsEdgeCount = (clauses: readonly Clause[]): readonly Clause[] => {
  const [m, ret, ...more] = clauses;

  if (
    more.length > 0 ||
    m?.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    ret?.kind !== 'return' ||
    !countStarAliased(ret)
  ) {
    return clauses;
  }

  const [outer] = m.patterns;
  const a = outer.start.variable;
  const ex: Expr | undefined = m.where;

  if (
    a === undefined ||
    outer.segments.length !== 0 ||
    outer.pathVar !== undefined ||
    ex?.kind !== 'exists' ||
    Object.keys(ex).some((k) => k !== 'kind' && k !== 'patterns' && k !== 'where') ||
    ex.where === undefined ||
    ex.patterns.length !== 1
  ) {
    return clauses;
  }

  const [inner] = ex.patterns;
  const [seg, ...rest] = inner.segments;

  if (
    seg === undefined ||
    rest.length > 0 ||
    inner.pathVar !== undefined ||
    inner.start.variable !== a ||
    inner.start.label !== undefined ||
    (inner.start.properties?.length ?? 0) > 0 ||
    inner.start.where !== undefined ||
    seg.rel.variable === a ||
    seg.node.variable === a
  ) {
    return clauses;
  }

  const rewritten: Clause = {
    ...m,
    patterns: [{ ...outer, segments: [seg] }],
    where: ex.where,
  };
  const counted: Clause = {
    ...ret,
    projection: {
      ...ret.projection,
      items: [
        {
          ...ret.projection.items[0],
          expr: {
            kind: 'func',
            name: 'count',
            args: [{ kind: 'var', name: a }],
            distinct: true,
            star: false,
          },
        },
      ],
    },
  };

  return [rewritten, counted];
};
