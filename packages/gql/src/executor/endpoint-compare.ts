/**
 * The chain count's endpoint comparison (item 2972) and, since item 3398, its start-only companions. Split out of
 * `chain-fold-levels.ts` at item 3398 (that module's line cap).
 */
import type { Clause, Expr } from '../ast.js';
import type { CompiledExpr } from './core.js';
import { compileExpr } from './core.js';
import { freePredicateVars } from './expr-analysis.js';

/**
 * Item 3398: the chain count's `WHERE` as ONE endpoint comparison (item 2972) ANDed with conjuncts reading only the
 * start, which become a per-start gate. `MATCH (a:Q WHERE a.k < 50)-[:E]->(b)-[:E]->(c) WHERE a <> c RETURN count(*)`
 * (item 3390 lifts the start into the clause) read 188 ms against the ungated 25 (200,000 vertices / fanout 8).
 * Start conjuncts are admitted ONLY beside an endpoint comparison — that path uses the `WHERE`-free shape; without one,
 * `chainShapeOf` keeps refusing a `WHERE` as before. `null` declines.
 */
export const endpointWithStart = (
  m: Clause,
  startVar: string | undefined,
  farVar: string | undefined,
): { endpoint: 'eq' | 'neq' | undefined; startGate: CompiledExpr | undefined } | null => {
  const where = m.kind === 'match' ? m.where : undefined;

  if (where?.kind !== 'and' || startVar === undefined) {
    const endpoint = endpointCompareOf(m, startVar, farVar);

    return endpoint === null ? null : { endpoint, startGate: undefined };
  }

  let endpoint: 'eq' | 'neq' | undefined;
  const startOnly: Expr[] = [];

  for (const conjunct of where.items) {
    const reads = freePredicateVars(conjunct);

    if (reads.size === 1 && reads.has(startVar)) {
      startOnly.push(conjunct);
      continue;
    }

    const one =
      endpoint === undefined
        ? endpointCompareOf(
            { kind: 'match', optional: false, patterns: [], where: conjunct },
            startVar,
            farVar,
          )
        : null;

    if (one === null || one === undefined) {
      return null;
    }

    endpoint = one;
  }

  if (endpoint === undefined) {
    return null;
  }

  return {
    endpoint,
    startGate: compileExpr(
      startOnly.length === 1 ? startOnly[0] : { kind: 'and', items: startOnly },
    ),
  };
};

export const endpointCompareOf = (
  m: Clause,
  startVar: string | undefined,
  farVar: string | undefined,
): 'eq' | 'neq' | undefined | null => {
  const where = m.kind === 'match' ? m.where : undefined;

  if (where === undefined) {
    return undefined;
  }

  if (
    startVar === undefined ||
    farVar === undefined ||
    startVar === farVar ||
    where.kind !== 'compare' ||
    (where.op !== '<>' && where.op !== '=') ||
    where.left.kind !== 'var' ||
    where.right.kind !== 'var'
  ) {
    return null;
  }

  const names = new Set([where.left.name, where.right.name]);

  if (names.size !== 2 || !names.has(startVar) || !names.has(farVar)) {
    return null;
  }

  return where.op === '<>' ? 'neq' : 'eq';
};
