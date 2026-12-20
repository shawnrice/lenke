/**
 * Item 3297: `MATCH M OPTIONAL MATCH P WITH <vars> WHERE b IS NULL RETURN count(*)`, with `b` a variable FIRST bound by
 * `P`, is `MATCH M WHERE [M's WHERE AND] NOT EXISTS { P } RETURN count(*)`.
 *
 * WHY THE COUNT IS THE SAME. For one row of `M`, the OPTIONAL clause yields every match of `P` — each binds `b` to an
 * element, never null — or, when there is none, ONE row with `P`'s new variables null. `b IS NULL` keeps exactly that
 * null-padded row. So each `M` row contributes 1 when `P` has no match from it and 0 otherwise: the anti-join count.
 * The `WITH` must be bare variables (no aggregate, `DISTINCT`, page or sort) so it neither groups nor reorders rows.
 *
 * NARROWED AWAY FROM TWO OPEN QUESTIONS:
 * - the OPTIONAL clause carries no `WHERE` (whether its padding is per-row or per-match is item 2638's open owner
 *   decision);
 * - a variable `P` shares with `M` must be a BARE re-reference: a label, properties or a `WHERE` on it is a condition
 *   the engine's own paths disagree on (item 2787's registered divergence).
 *
 * `MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(b) WITH a, b WHERE b IS NULL RETURN count(*)` read 137 ms against the
 * `NOT EXISTS` spelling's ~18 (200,000 vertices / fanout 8).
 */
import type { Clause, Expr, NodePattern, PathPattern } from '../../ast.js';
import { correlatedSubqueries } from '../core.js';
import { subqueryOuterReads } from '../expr-analysis.js';

const nodesOf = (p: PathPattern): readonly NodePattern[] => [
  p.start,
  ...p.segments.map((s) => s.node),
];

/** The variables a match binds: nodes, relationships and path variables. */
const boundBy = (patterns: readonly PathPattern[]): Set<string> => {
  const out = new Set<string>();

  for (const p of patterns) {
    for (const n of nodesOf(p)) {
      if (n.variable !== undefined) {
        out.add(n.variable);
      }
    }

    for (const s of p.segments) {
      if (s.rel.variable !== undefined) {
        out.add(s.rel.variable);
      }
    }

    if (p.pathVar !== undefined) {
      out.add(p.pathVar);
    }
  }

  return out;
};

const bareRef = (n: NodePattern): boolean =>
  n.label === undefined && (n.properties?.length ?? 0) === 0 && n.where === undefined;

const loneCountStar = (c: Clause): boolean => {
  if (c.kind !== 'return') {
    return false;
  }

  const p = c.projection;
  const [item] = p.items;

  return (
    p.items.length === 1 &&
    !p.star &&
    !p.distinct &&
    p.groupBy === undefined &&
    p.having === undefined &&
    (p.orderBy?.length ?? 0) === 0 &&
    p.skip === undefined &&
    p.limit === undefined &&
    item.expr.kind === 'func' &&
    item.expr.name === 'count' &&
    item.expr.star &&
    !item.expr.distinct
  );
};

export const optionalNullAntiJoinCount = (clauses: readonly Clause[]): readonly Clause[] => {
  if (clauses.length !== 4) {
    return clauses;
  }

  const [m, om, w, r] = clauses;

  if (
    m.kind !== 'match' ||
    m.optional ||
    om.kind !== 'match' ||
    !om.optional ||
    om.where !== undefined ||
    w.kind !== 'with' ||
    w.where?.kind !== 'isNull' ||
    w.where.negated ||
    w.where.expr.kind !== 'var' ||
    !loneCountStar(r)
  ) {
    return clauses;
  }

  const wp = w.projection;

  if (
    wp.star ||
    wp.distinct ||
    wp.groupBy !== undefined ||
    wp.having !== undefined ||
    (wp.orderBy?.length ?? 0) !== 0 ||
    wp.skip !== undefined ||
    wp.limit !== undefined ||
    !wp.items.every(
      (i) => i.expr.kind === 'var' && (i.alias === undefined || i.alias === i.expr.name),
    )
  ) {
    return clauses;
  }

  const outer = boundBy(m.patterns);
  const inner = boundBy(om.patterns);
  const b = w.where.expr.name;
  const shared = om.patterns
    .flatMap(nodesOf)
    .filter((n) => n.variable !== undefined && outer.has(n.variable));

  if (
    !inner.has(b) ||
    outer.has(b) ||
    !shared.every(bareRef) ||
    !wp.items.some((i) => (i.expr as { name: string }).name === b)
  ) {
    return clauses;
  }

  const exists: Extract<Expr, { kind: 'exists' }> = { kind: 'exists', patterns: om.patterns };
  const reads = new Set([...inner].filter((name) => outer.has(name)));

  /*
   * THE NEW NODE IS MARKED, because the compile-time scope check never saw it (`rewrite-pass-correlation-mark`): an
   * unmarked subquery is MEMOIZED once per execution, so the first `M` row's verdict would serve every row. The first
   * cut of this pass shipped that to its own tests: 24 against 18 on a relationship-variable null test. Its outer reads
   * are the variables `P` shares with `M` (item 3296's record).
   */
  subqueryOuterReads.set(exists, reads);

  if (reads.size > 0) {
    correlatedSubqueries.add(exists);
  }

  const absent: Expr = { kind: 'not', expr: exists };
  const where: Expr = m.where === undefined ? absent : { kind: 'and', items: [m.where, absent] };

  return [{ ...m, where }, r];
};
