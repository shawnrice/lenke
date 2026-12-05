import type { Clause } from '../ast.js';
import {
  detectChainStartGroupedFold,
  detectOptionalChainGroupedCount,
} from './chain-fold-levels.js';
import type { CClause } from './core.js';

type RowsFn = NonNullable<ReturnType<typeof detectChainStartGroupedFold>>;

/**
 * Item 3268: `MATCH (a[:L]) OPTIONAL MATCH (a)-[:T]->(b…) RETURN <a-only key>, <aggregates of b>` GROUPED, as
 * `detectChainStartGroupedFold` over the ONE-hop chain `(a[:L])-[:T]->(b…)` with `openEmpty`: a start whose optional
 * hop finds nothing keeps one null-filled row, which opens its group and folds nothing into any aggregate of `b`
 * (`sum` / `avg` / `min` / `max` null, `count(b.x)` 0). `count(*)` DIFFERS (that row counts 1) and declines; `count(b)`
 * alone stays with `optionalGroupedHopCount`; and so do a
 * WHERE on either clause, a chain anchor, and an optional anchor that is not a bare re-reference (item 2787's rule).
 * `… OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k, max(b.n)` read 325 ms against the plain hop's 51 (200,000 / fanout 8).
 */
export const detectOptionalStartGroupedFold = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  if (clauses.length !== 3 || compiled.length !== 3) {
    return null;
  }

  const [m, om, ret] = clauses;

  if (
    m.kind !== 'match' ||
    m.optional ||
    m.where !== undefined ||
    m.patterns.length !== 1 ||
    om.kind !== 'match' ||
    !om.optional ||
    om.where !== undefined ||
    om.patterns.length !== 1 ||
    ret.kind !== 'return'
  ) {
    return null;
  }

  const [anchor] = m.patterns;
  const [hop] = om.patterns;
  const a = anchor.start.variable;

  if (
    a === undefined ||
    anchor.segments.length !== 0 ||
    anchor.pathVar !== undefined ||
    hop.pathVar !== undefined ||
    // Item 3269: a CHAIN too (`OPTIONAL MATCH (a)-[:E]->()-[:E]->(c)`): a start with no walk keeps one null row as well.
    hop.segments.length === 0 ||
    hop.start.variable !== a ||
    hop.start.label !== undefined ||
    (hop.start.properties?.length ?? 0) > 0 ||
    hop.start.where !== undefined ||
    ret.projection.items.some((it) => it.expr.kind === 'func' && it.expr.star)
  ) {
    return null;
  }

  // `count(<variable>)` ALONE is `optionalGroupedHopCount`'s shape (items 2123 / 2785), answered faster from degrees; it
  // keeps it, as item 2979's route test and `routes-fired` pin.
  const aggregates = ret.projection.items.filter((it) => it.expr.kind === 'func');

  if (
    aggregates.every(
      (it) =>
        it.expr.kind === 'func' && it.expr.name === 'count' && it.expr.args[0]?.kind === 'var',
    )
  ) {
    return null;
  }

  const merged: Clause = { ...m, patterns: [{ ...anchor, segments: hop.segments }] };

  return detectChainStartGroupedFold([merged, ret], [compiled[0], compiled[2]], 1, true);
};

/**
 * The OPTIONAL grouped folds, in their precedence: item 2979's chain count, then item 3268's one-hop fold. One helper
 * so `compileLinear`'s rung chain stays one link long.
 */
export const optionalGroupedFolds = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null =>
  detectOptionalChainGroupedCount(clauses, compiled) ??
  detectOptionalStartGroupedFold(clauses, compiled);
