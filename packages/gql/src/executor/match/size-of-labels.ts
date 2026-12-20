/**
 * Item 3688: `size(labels(x))` / `cardinality(labels(x))` is the element's LABEL COUNT, read without building the list.
 *
 * `labels(x)` spreads the element's `labelSet` into a fresh array and SORTS it (`scalars.ts`), so a grouping key or a
 * projection of its size paid an array (and a sort) per row only to read its length: census bX20
 * `MATCH (a:Q)-[:E]->(b) RETURN size(labels(b)) AS k, count(*) AS c` made ~164k arrays a run. The set and the sorted
 * list have the same members, so `labelSet.size` is the same number.
 *
 * ONLY for an element. Any other value takes the compiled `labels(x)` call and `lengthOf` over it, the generic
 * `size` / `cardinality` path's own arithmetic (`labels` never returns a `Path`), so a null, a non-element and any raise
 * are exactly the generic expression's.
 */
import type { CompiledExpr } from '../core.js';
import type { FuncExpr } from '../scalars.js';
import { lengthOf } from '../scalars.js';
import { isEdge, isVertex } from '../values.js';

export const sizeOfLabelsCall = (
  expr: FuncExpr,
  compile: (e: FuncExpr['args'][number]) => CompiledExpr,
): CompiledExpr | undefined => {
  const [labelsCall] = expr.args;

  if (
    (expr.name !== 'size' && expr.name !== 'cardinality') ||
    expr.args.length !== 1 ||
    labelsCall.kind !== 'func' ||
    labelsCall.name !== 'labels' ||
    labelsCall.distinct ||
    labelsCall.args.length !== 1
  ) {
    return undefined;
  }

  const element = compile(labelsCall.args[0]);
  const general = compile(labelsCall);

  return (env) => {
    const x = element(env);

    return isVertex(x) || isEdge(x) ? x.labelSet.size : lengthOf(general(env));
  };
};
