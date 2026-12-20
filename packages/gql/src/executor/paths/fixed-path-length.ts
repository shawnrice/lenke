/**
 * Item 3237: in `<non-optional MATCH binding p = FIXED pattern> RETURN …`, `path_length(p)` is the literal number of
 * hops the pattern writes. A pattern is FIXED when no segment carries a quantifier, a multi-hop unit or an inner
 * subpath (`rel.quantifier`, `unitRest`, `hopFrom` / `hopTo`): every match then has exactly `segments.length` edges.
 * With `p` no longer read, `dropUnreadPathVar` can drop the path binding, and the RETURN reaches the plain hop's rungs.
 *
 * GUARDS: the clauses are exactly `MATCH…, RETURN` (nothing can rebind `p`); the binding MATCH is not OPTIONAL (a null
 * `p` has a null length); and only ALIASED return items are rewritten, because an un-aliased column is NAMED after its
 * expression text. `MATCH p = (a:Q)-[:E]->(b) RETURN sum(path_length(p))` read 268 ms against `sum(1)`'s 39, and the
 * two-hop spelling 1534, at 200,000 nodes / fanout 8.
 */
import type { Clause, Expr, PathPattern } from '../../ast.js';

const fixedLength = (p: PathPattern): number | undefined =>
  p.segments.every(
    (s) =>
      s.rel.quantifier === undefined &&
      (s.unitRest?.length ?? 0) === 0 &&
      s.hopFrom === undefined &&
      s.hopTo === undefined,
  )
    ? p.segments.length
    : undefined;

const isPathLength = (expr: Expr, name: string): boolean =>
  expr.kind === 'func' &&
  expr.name.toLowerCase() === 'path_length' &&
  expr.args.length === 1 &&
  expr.args[0].kind === 'var' &&
  expr.args[0].name === name;

const SIZE_FNS = new Set(['size', 'cardinality']);

/**
 * Item 3303: `size(nodes(p))` / `size(edges(p))` (or `cardinality(…)`) of a FIXED pattern is its node / edge count:
 * `nodes(p)` keeps a repeated node (probed: a self-loop walk `b->b->b` has three nodes) and `edges(p)` a repeated edge, so
 * the sizes are exactly `segments + 1` and `segments`. Returns the offset from the hop count, or `undefined`.
 */
const sizeOfPathList = (expr: Expr, name: string): number | undefined => {
  if (expr.kind !== 'func' || !SIZE_FNS.has(expr.name.toLowerCase()) || expr.args.length !== 1) {
    return undefined;
  }

  const [inner] = expr.args;

  if (
    inner.kind !== 'func' ||
    inner.args.length !== 1 ||
    inner.args[0].kind !== 'var' ||
    inner.args[0].name !== name
  ) {
    return undefined;
  }

  const fn = inner.name.toLowerCase();

  if (fn === 'nodes') {
    return 1;
  }

  return fn === 'edges' ? 0 : undefined;
};

/** `expr` with every `path_length(<name>)` replaced by `value`, or the SAME object when none occurs. */
const substitute = (expr: Expr, name: string, value: number): Expr => {
  if (isPathLength(expr, name)) {
    return { kind: 'lit', value };
  }

  const offset = sizeOfPathList(expr, name);

  if (offset !== undefined) {
    return { kind: 'lit', value: value + offset };
  }

  // Item 3239: arrays nest (`arith.tail` holds `[op, expr]` pairs), so descend into every array, not just one level.
  const deep = (x: unknown): unknown => {
    if (Array.isArray(x)) {
      const mapped = x.map(deep);

      return mapped.some((y, i) => y !== x[i]) ? mapped : x;
    }

    return x !== null && typeof x === 'object' && 'kind' in x
      ? substitute(x as Expr, name, value)
      : x;
  };
  let changed = false;
  const out: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(expr)) {
    if (Array.isArray(v)) {
      const mapped = v.map(deep);

      changed ||= mapped.some((x, i) => x !== v[i]);
      out[k] = mapped;
    } else if (v !== null && typeof v === 'object' && 'kind' in v) {
      const mapped = substitute(v as Expr, name, value);

      changed ||= mapped !== v;
      out[k] = mapped;
    } else {
      out[k] = v;
    }
  }

  return changed ? (out as Expr) : expr;
};

export const foldFixedPathLength = (clauses: readonly Clause[]): readonly Clause[] => {
  const ret = clauses.at(-1);
  const matches = clauses.slice(0, -1);

  if (
    ret?.kind !== 'return' ||
    matches.length === 0 ||
    !matches.every((c) => c?.kind === 'match') ||
    ret.projection.star
  ) {
    return clauses;
  }

  const lengths = new Map<string, number>();

  for (const c of matches) {
    if (c?.kind === 'match' && !c.optional) {
      for (const p of c.patterns) {
        const n = p.pathVar === undefined ? undefined : fixedLength(p);

        if (n !== undefined && p.pathVar !== undefined) {
          lengths.set(p.pathVar, n);
        }
      }
    }
  }

  if (lengths.size === 0) {
    return clauses;
  }

  let changed = false;
  const items = ret.projection.items.map((item) => {
    if (item.alias === undefined) {
      return item;
    }

    let { expr } = item;

    for (const [name, n] of lengths) {
      expr = substitute(expr, name, n);
    }

    changed ||= expr !== item.expr;

    return expr === item.expr ? item : { ...item, expr };
  });

  return changed ? [...matches, { ...ret, projection: { ...ret.projection, items } }] : clauses;
};
