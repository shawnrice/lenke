/**
 * Item 3646: `labels(x)[i]` (a literal integer `i >= 0`) over a SINGLE-label element is that label at `i = 0` and null
 * past it, read off the element's cached `soleLabel` instead of `labels`' sorted copy per call (`[...labelSet].sort()`).
 * Census cB12 `MATCH ()-[e]->() RETURN labels(e)[0] AS t, avg(e.w) AS a` built ~1.6M lists, one per edge.
 *
 * Anything else — several labels, none, a non-element argument and the function's own per-row checks — runs the
 * GENERAL closure: `labels(x)` as compiled (`baseF`), then the subscript's own rule (in range, else null). `baseF` is
 * compiled by the caller before this is consulted, so the name and arity are validated exactly as before.
 */
import type { Expr } from '../ast.js';
import type { CompiledExpr, EvalEnv } from './core.js';
import { isEdge, isVertex } from './values.js';

const shapeOf = (expr: Extract<Expr, { kind: 'index' }>): { arg: Expr; at: number } | undefined => {
  const { base, index } = expr;

  if (
    base.kind !== 'func' ||
    base.name !== 'labels' ||
    base.args.length !== 1 ||
    base.distinct ||
    base.star ||
    index.kind !== 'lit' ||
    typeof index.value !== 'number' ||
    !Number.isInteger(index.value) ||
    index.value < 0
  ) {
    return undefined;
  }

  return { arg: base.args[0], at: index.value };
};

export const soleLabelIndex = (
  expr: Extract<Expr, { kind: 'index' }>,
  baseF: CompiledExpr,
  compile: (e: Expr) => CompiledExpr,
): CompiledExpr | undefined => {
  const shape = shapeOf(expr);

  if (shape === undefined) {
    return undefined;
  }

  const argF = compile(shape.arg);
  const { at } = shape;
  const general = (env: EvalEnv): unknown => {
    const base = baseF(env);

    return Array.isArray(base) && at < base.length ? (base[at] ?? null) : null;
  };

  return (env) => {
    const el = argF(env);
    const sole = isVertex(el) || isEdge(el) ? el.soleLabel : undefined;

    if (sole === undefined) {
      return general(env);
    }

    return at === 0 ? sole : null;
  };
};
