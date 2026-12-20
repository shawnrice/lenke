/**
 * Item 3298: `EXISTS { P1 WHERE EXISTS { P2 [WHERE W] } }`, with `P1` one hop ending at `b` and `P2` one hop starting at
 * `b`, is `EXISTS { WALK P1·P2 [WHERE W] }` — anywhere under AND / OR / NOT in a MATCH clause's `WHERE`.
 *
 * WHY IT IS THE SAME TEST. The outer holds when some match of `P1` has some match of `P2` from its `b`: exactly when
 * the concatenated two-hop pattern has a match. The two hops sit in SEPARATE subqueries, so nothing forbids them to be
 * the same edge (a self-loop at `b`); the concatenation is therefore WALK, because the parser's default TRAIL would
 * forbid it. Each pattern is ONE plain hop (no quantifier, no path variable), so neither loses a trail constraint of
 * its own. `P2`'s start must be a bare re-reference of `b` (a label or property on it is a condition of the inner
 * subquery, kept only as `W` would keep it), and `P1` carries no `WHERE` besides the inner `EXISTS`. Names keep their
 * meaning: the inner subquery already saw `P1`'s variables and the outer scope, as the concatenation does.
 *
 * The new node takes the original's correlation record (items 3296 / 3297), or it would be memoized per execution.
 * `MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c:Q) } } RETURN count(*)` read 798
 * ms against the flat spelling's 14.5 (200,000 vertices / fanout 8).
 */
import type { Clause, Expr, PathPattern } from '../../ast.js';
import { correlatedSubqueries } from '../core.js';
import { subqueryOuterReads } from '../expr-analysis.js';

type Exists = Extract<Expr, { kind: 'exists' }>;

const oneHop = (p: PathPattern): boolean =>
  p.pathVar === undefined &&
  p.segments.length === 1 &&
  p.segments[0].rel.quantifier === undefined &&
  p.segments[0].hopFrom === undefined &&
  p.segments[0].nested === undefined &&
  (p.selector ?? 'walk') === 'walk' &&
  (p.mode === undefined || p.mode === 'trail' || p.mode === 'walk');

const flattenOne = (e: Exists): Exists | null => {
  const inner = e.where;

  if (
    e.patterns.length !== 1 ||
    inner?.kind !== 'exists' ||
    inner.patterns.length !== 1 ||
    !oneHop(e.patterns[0]) ||
    !oneHop(inner.patterns[0])
  ) {
    return null;
  }

  const [p1] = e.patterns;
  const [p2] = inner.patterns;
  const b = p1.segments[0].node.variable;
  const { start } = p2;

  if (
    b === undefined ||
    start.variable !== b ||
    start.label !== undefined ||
    (start.properties?.length ?? 0) > 0 ||
    start.where !== undefined
  ) {
    return null;
  }

  const flat: Exists = {
    kind: 'exists',
    patterns: [{ ...p1, mode: 'walk', segments: [...p1.segments, ...p2.segments] }],
    ...(inner.where === undefined ? {} : { where: inner.where }),
  };
  const reads = subqueryOuterReads.get(e);

  if (reads !== undefined) {
    subqueryOuterReads.set(flat, reads);
  }

  if (correlatedSubqueries.has(e)) {
    correlatedSubqueries.add(flat);
  }

  return flat;
};

/** `expr` with every flattenable EXISTS under AND / OR / NOT replaced, or `expr` itself when nothing changed. */
const flattenIn = (expr: Expr): Expr => {
  switch (expr.kind) {
    case 'exists': {
      return flattenOne(expr) ?? expr;
    }

    case 'not': {
      const next = flattenIn(expr.expr);

      return next === expr.expr ? expr : { ...expr, expr: next };
    }

    case 'and':
    case 'or': {
      const items = expr.items.map(flattenIn);

      return items.every((x, i) => x === expr.items[i]) ? expr : { ...expr, items };
    }

    default: {
      return expr;
    }
  }
};

export const flattenNestedExists = (clauses: readonly Clause[]): readonly Clause[] => {
  let changed = false;
  const out = clauses.map((c) => {
    if (c.kind !== 'match' || c.where === undefined) {
      return c;
    }

    const where = flattenIn(c.where);

    if (where === c.where) {
      return c;
    }

    changed = true;

    return { ...c, where };
  });

  return changed ? out : clauses;
};
