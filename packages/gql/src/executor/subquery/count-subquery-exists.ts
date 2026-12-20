/**
 * Item 3164: a `COUNT { … }` subquery compared against 0 or 1 is an EXISTS test, and is normalized to one:
 *
 *     COUNT {p} > 0,  COUNT {p} >= 1,  COUNT {p} <> 0    ->  EXISTS {p}
 *     COUNT {p} = 0,  COUNT {p} < 1,   COUNT {p} <= 0    ->  NOT EXISTS {p}
 *
 * and the mirrored spellings with the literal on the left (`0 < COUNT {p}`, …).
 *
 * EXACT: a count subquery is the number of matches of its (correlated) pattern, an integer >= 0 and NEVER null, so the
 * comparison is a total boolean that is TRUE exactly when there is (or is not) a match, which is what `EXISTS` / `NOT
 * EXISTS` answer. Only the literals 0 and 1 are matched; any other bound (`> 2`, `> 0.5`) keeps the count.
 *
 * WHY: `EXISTS` has rungs (a semi-join stopping at the first match) and the count spelling had none, so
 * `MATCH (a:P) WHERE COUNT { (a)-[:F]->(:Q) } > 0 RETURN count(*)` read 88-92 ms where the `EXISTS` spelling read 15 at
 * 200,000 vertices — CLAUDE.md's equivalent-spelling class.
 *
 * WHERE: a MATCH clause's `WHERE` (and a pattern node's own), through `and` / `or` / `xor` / `not`, which is where the
 * EXISTS rungs read. A count in a projection is a VALUE and is left alone.
 */
import type { Clause, CompareOp, Expr, PathPattern } from '../../ast.js';
import { correlatedSubqueries } from '../core.js';

type Test = 'exists' | 'absent';

/** `COUNT {…} <op> n` (count on the LEFT) as a test, or `undefined`. */
const testOf = (op: CompareOp, n: unknown): Test | undefined => {
  if (n === 0) {
    if (op === '>' || op === '<>') {
      return 'exists';
    }

    return op === '=' || op === '<=' ? 'absent' : undefined;
  }

  if (n === 1) {
    if (op === '>=') {
      return 'exists';
    }

    return op === '<' ? 'absent' : undefined;
  }

  return undefined;
};

/** The operator with its operands swapped: `n < C` is `C > n`. */
const FLIP: Record<CompareOp, CompareOp> = {
  '=': '=',
  '<>': '<>',
  '<': '>',
  '>': '<',
  '<=': '>=',
  '>=': '<=',
};

const rewrite = (e: Expr): Expr => {
  switch (e.kind) {
    case 'and':
    case 'or':
    case 'xor': {
      const items = e.items.map(rewrite);

      return items.every((it, i) => it === e.items[i]) ? e : { ...e, items };
    }
    case 'not': {
      const inner = rewrite(e.expr);

      return inner === e.expr ? e : { ...e, expr: inner };
    }
    case 'compare': {
      const onLeft = e.left.kind === 'countSubquery' && e.right.kind === 'lit';
      const sub = onLeft ? e.left : e.right;
      const lit = onLeft ? e.right : e.left;

      if (sub.kind !== 'countSubquery' || lit.kind !== 'lit') {
        return e;
      }

      const test = testOf(onLeft ? e.op : FLIP[e.op], lit.value);

      if (test === undefined) {
        return e;
      }

      const exists: Expr = {
        kind: 'exists',
        patterns: sub.patterns,
        ...(sub.where === undefined ? {} : { where: sub.where }),
      };

      /*
       * CARRY THE CORRELATION MARK, OR THIS IS A WRONG ANSWER. Scope checking ran on the ORIGINAL AST, before any pass,
       * and recorded the COUNT node in `correlatedSubqueries`; the new EXISTS node is not in it, so a read-only plan
       * memoized it as UNCORRELATED — one value for every row. Found by this item's own test before it shipped:
       * `WHERE a.n > 30 OR COUNT { (a)-[:E]->(:Q) } > 0` answered 9 where the count answers 16, and `NOT (…)` kept every
       * row. `inlineAggregateCall` marks the subquery it builds for the same reason.
       */
      if (correlatedSubqueries.has(sub)) {
        correlatedSubqueries.add(exists);
      }

      return test === 'exists' ? exists : { kind: 'not', expr: exists };
    }
    default:
      return e;
  }
};

const rewritePattern = (p: PathPattern): PathPattern => {
  const where = p.start.where === undefined ? undefined : rewrite(p.start.where);

  return where === p.start.where ? p : { ...p, start: { ...p.start, where } };
};

export const normalizeCountSubqueryTest = (clauses: readonly Clause[]): readonly Clause[] => {
  let changed = false;
  const out = clauses.map((c) => {
    if (c.kind !== 'match') {
      return c;
    }

    const where = c.where === undefined ? undefined : rewrite(c.where);
    const patterns = c.patterns.map(rewritePattern);

    if (where === c.where && patterns.every((p, i) => p === c.patterns[i])) {
      return c;
    }

    changed = true;

    return { ...c, where, patterns };
  });

  return changed ? out : clauses;
};
