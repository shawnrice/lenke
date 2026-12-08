import type { CompiledExpr } from './core.js';
import { concatStep, dataException } from './scalars.js';
import { isNullish } from './values.js';

const MIXED = '|| requires all operands to be strings or all lists (values are not coerced)';

/**
 * `||` no longer JS-coerces. The NON-NULL operands must be homogeneous and concatenable — all strings OR all lists —
 * checked first and order-independently, matching the native engine: a number/bool/temporal operand, or a string/list
 * mix, is a data exception even when a NULL is also present. A NULL operand then makes the whole result NULL
 * (propagation), handled by `concatStep`. `true` when the operands are admissible.
 */
const homogeneous = (vals: readonly unknown[]): boolean => {
  let strings = false;
  let lists = false;

  for (const v of vals) {
    if (isNullish(v)) {
      continue;
    }

    if (typeof v === 'string') {
      strings = true;
    } else if (Array.isArray(v)) {
      lists = true;
    } else {
      return false;
    }
  }

  return !(strings && lists);
};

/**
 * The compiled `||`, moved out of core.ts at item 3655.
 *
 * Item 3655: PLAIN LOOPS, and no array at all for the two-operand form. The closure did `parts.map(p => p(env))`,
 * `vals.filter(…)` and two `every(…)` per CALL: two arrays, three functions and a scope per evaluation (census S11
 * `RETURN b.s || '-' AS k, count(*)` made 491,775 functions a run). Every operand is still evaluated, in order, before
 * the homogeneity check, so a raising operand raises first exactly as before, and the check reads all non-null operands
 * as the old `filter` + `every` pair did.
 */
export const compileConcat = (parts: readonly CompiledExpr[]): CompiledExpr => {
  if (parts.length === 2) {
    const [left, right] = parts;

    return (env) => {
      const lv = left(env);
      const rv = right(env);

      if (!homogeneous2(lv, rv)) {
        return dataException(MIXED);
      }

      return concatStep(lv, rv);
    };
  }

  return (env) => {
    const vals: unknown[] = [];

    for (const p of parts) {
      vals.push(p(env));
    }

    if (!homogeneous(vals)) {
      return dataException(MIXED);
    }

    let [acc] = vals;

    for (let i = 1; i < vals.length; i++) {
      acc = concatStep(acc, vals[i]);
    }

    return acc;
  };
};

/** `homogeneous` for exactly two operands, with no array. */
const homogeneous2 = (lv: unknown, rv: unknown): boolean => {
  if (isNullish(lv) || isNullish(rv)) {
    const v = isNullish(lv) ? rv : lv;

    return isNullish(v) || typeof v === 'string' || Array.isArray(v);
  }

  return typeof lv === 'string' ? typeof rv === 'string' : Array.isArray(lv) && Array.isArray(rv);
};
