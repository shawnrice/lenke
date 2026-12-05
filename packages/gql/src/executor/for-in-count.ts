/**
 * Item 3211: `FOR x IN [v1, v2, …] MATCH (a… {k: x, …}) … RETURN count(*)` is normalized to
 * `MATCH (a… {…}) … WHERE a.k IN [v1, v2, …] RETURN count(*)`.
 *
 * WHY: `FOR` runs the MATCH once per list element and `count(*)` adds the rows up, so the count is
 * `Σ_i |rows with a.k = v_i|`. When the elements are DISTINCT under `=`, the per-element row sets are DISJOINT (a value
 * equals at most one of them), and their sizes add up to exactly the rows where `a.k` equals SOME element, which is `a.k
 * IN [...]`. The IN spelling is a filtered count the count rungs serve: `FOR x IN [1, 2, 3] MATCH (a:P {k: x}) RETURN
 * count(*)` read 81-97 ms at 200,000 vertices against 5.5 for the IN twin.
 *
 * EXACT ONLY FOR:
 * - A list LITERAL of number / string / boolean literals: no null (`{k: null}` is `IS NULL`, which IN is not) and no NaN.
 * - DISTINCT values. SameValueZero merges `0` and `-0`, as `=` does; a duplicate counts its rows twice under FOR and
 *   once under IN, so it declines.
 * - `x` read ONLY as that one inline property's value, with no ordinality.
 * - A non-optional single-pattern MATCH and a bare `count(*)` RETURN.
 */
import type { Clause, Expr } from '../ast.js';
import { freePredicateVars } from './expr-analysis.js';

/** The literal list's values, when every item is a non-null, non-NaN primitive literal and they are distinct. */
const distinctLiterals = (list: Expr): readonly unknown[] | undefined => {
  if (list.kind !== 'list' || list.items.length === 0) {
    return undefined;
  }

  const seen = new Set<unknown>();

  for (const item of list.items) {
    if (item.kind !== 'lit') {
      return undefined;
    }

    const { value } = item;
    const primitive =
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && !Number.isNaN(value));

    if (!primitive || seen.has(value)) {
      return undefined;
    }

    seen.add(value);
  }

  return [...seen];
};

const bareCountStar = (c: Clause | undefined): boolean => {
  if (c?.kind !== 'return') {
    return false;
  }

  const { projection } = c;
  const e = projection.items[0]?.expr;

  return (
    projection.items.length === 1 &&
    !projection.star &&
    !projection.distinct &&
    projection.groupBy === undefined &&
    projection.having === undefined &&
    (projection.orderBy?.length ?? 0) === 0 &&
    projection.skip === undefined &&
    projection.limit === undefined &&
    e?.kind === 'func' &&
    e.name === 'count' &&
    e.star &&
    !e.distinct
  );
};

/** Every expression in a pattern other than the start's inline properties: segment inline props and WHEREs. */
const otherPatternExprs = (p: Extract<Clause, { kind: 'match' }>['patterns'][number]): Expr[] => {
  const out: Expr[] = [];

  if (p.start.where !== undefined) {
    out.push(p.start.where);
  }

  for (const seg of p.segments) {
    for (const prop of [...(seg.rel.properties ?? []), ...(seg.node.properties ?? [])]) {
      out.push(prop.value);
    }

    for (const w of [seg.rel.where, seg.node.where]) {
      if (w !== undefined) {
        out.push(w);
      }
    }
  }

  return out;
};

export const inlineForInCount = (clauses: readonly Clause[]): readonly Clause[] => {
  const [f, m, ret, ...more] = clauses;

  if (
    more.length > 0 ||
    f?.kind !== 'for' ||
    f.ordinality !== undefined ||
    m?.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    !bareCountStar(ret)
  ) {
    return clauses;
  }

  const values = distinctLiterals(f.list);
  const [pattern] = m.patterns;
  const props = pattern.start.properties ?? [];
  const at = props.findIndex((p) => p.value.kind === 'var' && p.value.name === f.alias);
  const a = pattern.start.variable;

  if (values === undefined || at === -1 || a === undefined || a === f.alias) {
    return clauses;
  }

  // `x` read ANYWHERE else (another property, a WHERE, a segment) declines.
  const elsewhere = [
    ...props.filter((_, i) => i !== at).map((p) => p.value),
    ...otherPatternExprs(pattern),
    ...(m.where === undefined ? [] : [m.where]),
  ];

  if (elsewhere.some((e) => freePredicateVars(e).has(f.alias))) {
    return clauses;
  }

  const inList: Expr = {
    kind: 'in',
    expr: { kind: 'prop', variable: a, key: props[at].key },
    list: f.list,
    negated: false,
  };
  const where: Expr = m.where === undefined ? inList : { kind: 'and', items: [m.where, inList] };
  const start = { ...pattern.start, properties: props.filter((_, i) => i !== at) };

  return [{ ...m, patterns: [{ ...pattern, start }], where }, ret];
};
