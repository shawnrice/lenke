/**
 * Item 3390's `predicateCannotRaise`, a leaf module since item 3392 (`chain-fold-levels.ts` reads it too, and importing
 * `rewrites.ts` there would close a module cycle).
 */
import type { Expr } from '../ast.js';
import { isSyntheticParam } from '../auto-param.js';
import { cannotRaise } from './core.js';

/**
 * Item 3390: can evaluating this PREDICATE raise? A leaf is `cannotRaise`'s (a literal, a property read, a variable) or a
 * SYNTHETIC auto-parameter (always bound); the six comparisons never raise (the settled cross-type rule), and neither do
 * `and` / `or` / `xor` / `not` / `IS [NOT] NULL` over such operands. Anything else counts as raising.
 *
 * WHY IT MATTERS HERE: an element `WHERE` runs on EVERY candidate start, a clause `WHERE` only on starts that complete a
 * path, so a raising predicate raises in one placement and not the other — `seed-prefilter.test.ts` pins exactly that
 * (`CAST(p.st AS INTEGER)` on an edgeless vertex raises inline, not as a clause). Moving a predicate that cannot raise
 * changes nothing observable.
 */
export const predicateCannotRaise = (e: Expr): boolean => {
  switch (e.kind) {
    case 'and':
    case 'or':
    case 'xor':
      return e.items.every(predicateCannotRaise);
    case 'not':
    case 'isNull':
      return predicateCannotRaise(e.expr);
    case 'compare':
      return predicateCannotRaise(e.left) && predicateCannotRaise(e.right);
    case 'param':
      return isSyntheticParam(e.name);
    default:
      return cannotRaise(e);
  }
};
