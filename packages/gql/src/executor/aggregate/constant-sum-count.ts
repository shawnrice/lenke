/**
 * Item 3239: `sum(<integer literal c>)` is `c * count(*)`, in any aliased RETURN / WITH item.
 *
 * WHY IT IS THE SAME VALUE: `sum` adds `c` once per row of its group, and `count(*)` counts those rows; with no row
 * both answer 0. EXACT ONLY for a safe-integer `c` that is not `-0` and whose magnitude is at most 2^21: the product
 * then stays within 2^53 for up to 2^32 rows, far past any graph this engine holds, so the left fold and the product
 * are the same integer. A float `c` (rounding per addition), `-0`, `DISTINCT` and an UN-aliased item (its column is
 * NAMED after its text) decline.
 *
 * WHY: `count(*)` has the walk-count rungs and `sum` of a literal did not. `MATCH (a:Q)-[:E]->(b) RETURN sum(1)` read
 * 37 ms against `count(*)`'s 10, and over two hops `sum(2)` read 684 against `2 * count(*)`'s 9.2 (200,000 nodes /
 * fanout 8). Item 3237's `path_length(p)` fold produces exactly this shape.
 *
 * Item 3247: and `min(c)` / `max(c)` / `avg(c)`, which are `c` over a non-empty group and NULL over an empty one, as
 * `nullif(count(*), 0) * 0 + c` (no CASE: the split's whitelist has none, and this lands on the count rungs). `min` /
 * `max` are exact for any FINITE number but `-0` (`0 + -0` is `0`); `avg` folds `c` once per row then divides, which is
 * `c` exactly only for the same safe integers `sum` admits. `min(2)` over two hops read 620 ms.
 */
import type { Clause, Expr, ReturnItem } from '../../ast.js';

const LIMIT = 2 ** 21;

const isConstantSum = (expr: Expr): number | undefined => {
  if (
    expr.kind !== 'func' ||
    expr.name.toLowerCase() !== 'sum' ||
    expr.distinct ||
    expr.args.length !== 1
  ) {
    return undefined;
  }

  const [arg] = expr.args;

  if (arg.kind !== 'lit' || typeof arg.value !== 'number') {
    return undefined;
  }

  const c = arg.value;

  return Number.isSafeInteger(c) && !Object.is(c, -0) && Math.abs(c) <= LIMIT ? c : undefined;
};

/** `min(c)` / `max(c)` / `avg(c)` of a literal number, as `c` when exact (see the header), else `undefined`. */
const constantExtremum = (expr: Expr): number | undefined => {
  if (expr.kind !== 'func' || expr.distinct || expr.args.length !== 1) {
    return undefined;
  }

  const name = expr.name.toLowerCase();
  const [arg] = expr.args;

  if (
    (name !== 'min' && name !== 'max' && name !== 'avg') ||
    arg.kind !== 'lit' ||
    typeof arg.value !== 'number'
  ) {
    return undefined;
  }

  const c = arg.value;

  if (!Number.isFinite(c) || Object.is(c, -0)) {
    return undefined;
  }

  return name === 'avg' && !(Number.isSafeInteger(c) && Math.abs(c) <= LIMIT) ? undefined : c;
};

const COUNT_STAR: Expr = { kind: 'func', name: 'count', args: [], distinct: false, star: true };

const rewrite = (expr: Expr): Expr => {
  const extremum = constantExtremum(expr);

  if (extremum !== undefined) {
    return {
      kind: 'arith',
      head: {
        kind: 'arith',
        head: {
          kind: 'func',
          name: 'nullif',
          args: [COUNT_STAR, { kind: 'lit', value: 0 }],
          distinct: false,
          star: false,
        },
        tail: [['*', { kind: 'lit', value: 0 }]],
      },
      tail: [['+', { kind: 'lit', value: extremum }]],
    };
  }

  const c = isConstantSum(expr);

  if (c !== undefined) {
    return {
      kind: 'arith',
      head: { kind: 'lit', value: c },
      tail: [['*', { kind: 'func', name: 'count', args: [], distinct: false, star: true }]],
    };
  }

  // Arrays nest (`arith.tail` holds `[op, expr]` pairs), so descend into every array, not just one level.
  const deep = (x: unknown): unknown => {
    if (Array.isArray(x)) {
      const mapped = x.map(deep);

      return mapped.some((y, i) => y !== x[i]) ? mapped : x;
    }

    return x !== null && typeof x === 'object' && 'kind' in x ? rewrite(x as Expr) : x;
  };
  let changed = false;
  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(expr)) {
    if (Array.isArray(v)) {
      const mapped = v.map(deep);

      changed ||= mapped.some((x, i) => x !== v[i]);
      out[k] = mapped;
    } else if (v !== null && typeof v === 'object' && 'kind' in v) {
      const mapped = rewrite(v as Expr);

      changed ||= mapped !== v;
      out[k] = mapped;
    } else {
      out[k] = v;
    }
  }

  return changed ? (out as Expr) : expr;
};

const rewriteItems = (items: readonly ReturnItem[]): readonly ReturnItem[] => {
  let changed = false;
  const next = items.map((item) => {
    if (item.alias === undefined) {
      return item;
    }

    const expr = rewrite(item.expr);

    changed ||= expr !== item.expr;

    return expr === item.expr ? item : { ...item, expr };
  });

  return changed ? next : items;
};

export const constantSumAsCount = (clauses: readonly Clause[]): readonly Clause[] => {
  let changed = false;
  const next = clauses.map((clause): Clause => {
    if (clause?.kind !== 'return' && clause?.kind !== 'with') {
      return clause;
    }

    const items = rewriteItems(clause.projection.items);

    if (items === clause.projection.items) {
      return clause;
    }

    changed = true;

    return { ...clause, projection: { ...clause.projection, items } };
  });

  return changed ? next : clauses;
};
