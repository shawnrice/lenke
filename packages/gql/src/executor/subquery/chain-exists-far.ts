/**
 * Item 3393: `MATCH <chain of 1+ hops ending at b> WHERE [NOT] EXISTS { <chain from b> } [AND <start-only conjuncts>]
 * RETURN count(*)` — a hop chain BEFORE the `EXISTS`. Every walk of the outer chain ends at some `b`, and the walk is
 * kept exactly when `b` passes the `EXISTS`, which is a property of `b` alone. So the count is
 * `Σ over b of u(b) · [b passes]`, with `u` the outer chain's forward walk counts (`levelWalk`, the start-only conjuncts
 * as its per-start keep, item 2936) and the pass test item 2985's backward walk counts (`existsPasses`).
 *
 * Census row P9, `MATCH (a:Q WHERE a.k < 50)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c) WHERE c.k = 3 }
 * RETURN count(*)`, read 349 ms and its ungated twin 379 (200,000 vertices / fanout 8): the zero-hop form had item
 * 2985's rung (40 ms), any hop before the `EXISTS` ran the subquery per row.
 *
 * DECLINED: an `EXISTS` from any node but the far one, a second `EXISTS`, any conjunct reading something other than the
 * start alone, and an inner pattern variable that NAMES an outer one (an equality the walk counts cannot see — in the
 * zero-hop rung the only outer name is the start, which `existsChainOf` already refuses). The start conjuncts run on
 * every labelled start and the far gate on every far-labelled vertex: the accepted raise asymmetry of a reordered
 * filter (items 2936 / 3145).
 */
import type { Clause, Expr } from '../../ast.js';
import { levelWalk, reversedChainMatch } from '../aggregate/chain-fold-levels.js';
import { chainShapeOf } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import { compileExpr } from '../core.js';
import type { CClause } from '../core.js';
import { freePredicateVars } from '../expr-analysis.js';
import type { RowsFn } from '../match/hop-projection.js';
import { asTruth } from '../scalars.js';
import { existsChainOf, existsPasses } from './exists-chain-count.js';

const conjunctsOf = (where: Expr | undefined): readonly Expr[] => {
  if (where === undefined) {
    return [];
  }

  return where.kind === 'and' ? where.items : [where];
};

/** The bare `count(*)` RETURN this rung answers, or `undefined`. */
const countStarOnly = (ret: Clause): boolean => {
  if (ret.kind !== 'return') {
    return false;
  }

  const { projection } = ret;
  const [item] = projection.items;

  return (
    projection.items.length === 1 &&
    !projection.distinct &&
    projection.groupBy === undefined &&
    (projection.orderBy?.length ?? 0) === 0 &&
    projection.skip === undefined &&
    projection.limit === undefined &&
    item.expr.kind === 'func' &&
    item.expr.name === 'count' &&
    item.expr.star &&
    !item.expr.distinct
  );
};

/**
 * Item 3445: the written chain, else the same chain READ BACKWARD (`reversedChainMatch`, which keeps the `WHERE`), so an
 * `EXISTS` on the START becomes one on the far node. The same walks either way, so the same count:
 * `MATCH (b)-[:F]->(c) WHERE EXISTS { (:Q)-[:E]->(b) } RETURN count(*)` read 356-368 ms evaluating the subquery per row.
 */
export const detectChainExistsFarCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const written = existsFarCountOf(clauses, compiled);

  if (written !== null) {
    return written;
  }

  const reversed = clauses.length === 2 ? reversedChainMatch(clauses[0]) : null;

  return reversed === null ? null : existsFarCountOf([reversed, clauses[1]], compiled);
};

const existsFarCountOf = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const two = twoClauseReturn(clauses, compiled);

  if (two === null) {
    return null;
  }

  const { first: m, ret, cret } = two;

  if (m.kind !== 'match' || m.optional || m.patterns.length !== 1 || !countStarOnly(ret)) {
    return null;
  }

  const chain = chainShapeOf({ ...m, where: undefined }, 1);
  const farVar = chain?.pattern.segments.at(-1)?.node.variable;

  if (chain === null || farVar === undefined) {
    return null;
  }

  const { pattern } = chain;
  const startVar = pattern.start.variable;
  const outerNames = new Set(
    [
      startVar,
      ...pattern.segments.flatMap(({ rel, node }) => [rel.variable, node.variable]),
    ].filter((n): n is string => n !== undefined),
  );
  let found: ReturnType<typeof existsChainOf>;
  const startConjuncts: Expr[] = [];

  for (const conjunct of conjunctsOf(m.where)) {
    const exists = found === undefined ? existsChainOf(conjunct, farVar) : undefined;

    if (exists !== undefined) {
      found = exists;
      continue;
    }

    const reads = freePredicateVars(conjunct);

    if (startVar === undefined || startVar === farVar || reads.size !== 1 || !reads.has(startVar)) {
      return null;
    }

    startConjuncts.push(conjunct);
  }

  if (found === undefined) {
    return null;
  }

  // The inner pattern's own names, past its start (which IS `farVar`), must all be LOCAL to the subquery.
  const innerNames = found.chain.pattern.segments
    .flatMap(({ rel, node }) => [rel.variable, node.variable])
    .filter((n): n is string => n !== undefined);

  if (innerNames.some((n) => outerNames.has(n))) {
    return null;
  }

  const passes = existsPasses(found);
  const keepFn =
    startConjuncts.length === 0
      ? undefined
      : compileExpr(
          startConjuncts.length === 1 ? startConjuncts[0] : { kind: 'and', items: startConjuncts },
        );
  const outName = cret.projection.items[0].name;

  return (graph, params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const startKeep =
      keepFn === undefined || startVar === undefined
        ? undefined
        : (v: unknown): boolean => {
            binding.set(startVar, v);

            return asTruth(keepFn(env)) === true;
          };
    const { u, order } = levelWalk(graph, chain.levels, chain.startLabel, startKeep);
    const { order: passOrder, pass } = passes(graph, params);

    // Every `csrFor` table shares one vertex numbering; a mismatch would be a wrong answer, so decline instead.
    if (passOrder.length !== order.length) {
      return null;
    }

    let total = 0;

    for (let v = 0; v < order.length; v += 1) {
      if (u[v] !== 0 && pass(v)) {
        total += u[v];
      }
    }

    return Number.isSafeInteger(total) ? [{ [outName]: total }] : null;
  };
};
