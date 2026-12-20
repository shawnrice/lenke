/**
 * Item 3646: `labels(x)[i]` (a literal integer `i >= 0`) over a SINGLE-label element is that label at `i = 0` and null
 * past it, read off the element's cached `soleLabel` instead of `labels`' sorted copy per call (`[...labelSet].sort()`).
 * Census cB12 `MATCH ()-[e]->() RETURN labels(e)[0] AS t, avg(e.w) AS a` built ~1.6M lists, one per edge.
 *
 * Anything else — several labels, none, a non-element argument and the function's own per-row checks — runs the
 * GENERAL closure: `labels(x)` as compiled (`baseF`), then the subscript's own rule (in range, else null). `baseF` is
 * compiled by the caller before this is consulted, so the name and arity are validated exactly as before.
 */
import type { Expr } from '../../ast.js';
import type { CompiledExpr, EvalEnv } from '../core.js';
import { isEdge, isVertex } from '../values.js';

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

/**
 * Item 3592's interner, generalized to any label set (moved here from node-scan.ts at item 3658): `labels(x)` per element
 * as ONE canonical sorted list per label combination. No labels share one empty list; ONE label is looked up by that
 * label (no allocation); two or more are sorted and joined into the interning key. The list is `labels()`'s own value.
 *
 * SHARED LISTS ARE SAFE ONLY WHERE EACH LIST REACHES AT MOST ONE OUTPUT ROW: a group key (one row per group) or a
 * value that is never returned. A caller makes a FRESH interner per run, so no list outlives the query that built it.
 */
export const labelSetInterner = (): ((labelSet: ReadonlySet<string>) => readonly string[]) => {
  const empty: string[] = [];
  const single = new Map<string, string[]>();
  const pairs = new Map<string, Map<string, string[]>>();
  const joined = new Map<string, string[]>();
  // Item 3658: TWO labels are looked up by the ordered pair in a nested map, so no sorted copy or joined key is built per
  // call. Census `labels(b)` grouping over P/Q vertices made a list and a key string for each of ~66k two-label vertices.
  const pairOf = (labelSet: ReadonlySet<string>): string[] => {
    let lo = '';
    let hi = '';
    let first = true;

    for (const l of labelSet) {
      if (first) {
        lo = l;
        first = false;
      } else if (l < lo) {
        hi = lo;
        lo = l;
      } else {
        hi = l;
      }
    }

    let inner = pairs.get(lo);

    if (inner === undefined) {
      inner = new Map();
      pairs.set(lo, inner);
    }

    let list = inner.get(hi);

    if (list === undefined) {
      list = [lo, hi];
      inner.set(hi, list);
    }

    return list;
  };

  return (labelSet) => {
    if (labelSet.size === 0) {
      return empty;
    }

    if (labelSet.size === 1) {
      for (const only of labelSet) {
        let list = single.get(only);

        if (list === undefined) {
          list = [only];
          single.set(only, list);
        }

        return list;
      }
    }

    if (labelSet.size === 2) {
      return pairOf(labelSet);
    }

    const sorted = [...labelSet].sort();
    const k = sorted.join('\u0000');
    const hit = joined.get(k);

    if (hit !== undefined) {
      return hit;
    }

    joined.set(k, sorted);

    return sorted;
  };
};

/**
 * Item 3658: a GROUP KEY compiled as a per-run factory. `labels(<var>)` over an element interns its list per run
 * (`labelSetInterner`), so a grouped fold keyed by it builds one list per label combination instead of a sorted copy per
 * reached vertex (census `RETURN labels(b) AS l, count(*)` over a hop: 200,000 lists and their backing stores a run).
 * A non-element value runs the general compiled `labels(…)`, so its own checks hold. Any other key is compiled once and
 * returned as is.
 */
export const groupKeyFactory = (
  expr: Expr,
  compile: (e: Expr) => CompiledExpr,
): (() => CompiledExpr) => {
  const general = compile(expr);
  const [arg] = expr.kind === 'func' ? expr.args : [];

  if (
    expr.kind !== 'func' ||
    expr.name.toLowerCase() !== 'labels' ||
    expr.distinct ||
    expr.star ||
    expr.args.length !== 1 ||
    arg.kind !== 'var'
  ) {
    return () => general;
  }

  const { name } = arg;

  return () => {
    const intern = labelSetInterner();

    return (env: EvalEnv) => {
      const el = env.binding.get(name);

      return isVertex(el) || isEdge(el) ? intern(el.labelSet) : general(env);
    };
  };
};

/** Item 3659: is `expr` exactly `labels(<a variable>)`, the shape `groupKeyFactory` interns? */
export const isLabelsCall = (expr: Expr): boolean => {
  if (
    expr.kind !== 'func' ||
    expr.name.toLowerCase() !== 'labels' ||
    expr.distinct ||
    expr.star ||
    expr.args.length !== 1
  ) {
    return false;
  }

  return expr.args[0].kind === 'var';
};
