/**
 * Inline pattern conditions that read ANOTHER element of their own pattern: `(a)-[:E]->(b {k: a.k})`,
 * `(a)-[r:E]->(b WHERE b.k = r.w)` (item 3778).
 *
 * Nearly every specialized route, and the choice of which end a walk starts from, treats an element's inline conditions
 * as a test of that element alone. For these they are not: read before the other variable is bound, the condition is
 * UNKNOWN and the row is lost. So a ONE-HOP pattern (and every subquery's pattern) gives such a condition to the clause
 * `WHERE`, which asks the same question and which the routes understand. A longer pattern keeps it, because the general
 * matcher then prunes at that hop instead of after the last one (57 ms against 351 on a two-hop projection over 200,000
 * edges); `readsAcrossPattern` is what keeps that pattern off the routes and in its written direction.
 */
import type {
  Expr,
  NodePattern,
  PathPattern,
  PropertyConstraint,
  RelPattern,
  Segment,
} from './ast.js';
import { freePredicateVars, patternBoundVars } from './executor/expr-analysis.js';

const boundBy = (pattern: PathPattern): ReadonlySet<string> => {
  const bound = new Set<string>();
  patternBoundVars(pattern, bound);

  return bound;
};

/** Does `e` read a name other than `own`, one of `bound` if that is given? */
const readsOther = (e: Expr, own: string | undefined, bound?: ReadonlySet<string>): boolean => {
  if (e.kind === 'lit' || e.kind === 'param') {
    return false;
  }

  for (const name of freePredicateVars(e)) {
    if (name !== own && (bound === undefined || bound.has(name))) {
      return true;
    }
  }

  return false;
};

const elementReadsOther = (el: NodePattern | RelPattern, bound?: ReadonlySet<string>): boolean => {
  for (const p of el.properties ?? []) {
    if (readsOther(p.value, el.variable, bound)) {
      return true;
    }
  }

  return el.where !== undefined && readsOther(el.where, el.variable, bound);
};

/** The same of a pattern's nodes and edges. Without `bound` it is the cheap first question, which most patterns end at. */
const patternReadsOther = (pattern: PathPattern, bound?: ReadonlySet<string>): boolean =>
  elementReadsOther(pattern.start, bound) ||
  pattern.segments.some(
    (seg) => elementReadsOther(seg.rel, bound) || elementReadsOther(seg.node, bound),
  );

const hasConditions = (el: NodePattern | RelPattern): boolean =>
  (el.properties?.length ?? 0) > 0 || el.where !== undefined;

const elementsOf = (pattern: PathPattern): readonly (NodePattern | RelPattern)[] => [
  pattern.start,
  ...pattern.segments.flatMap((seg) => [seg.rel, seg.node]),
];

/** Every inline condition on the pattern's nodes and edges: each `WHERE` and each `{…}` value. */
export const patternConditions = (pattern: PathPattern): readonly Expr[] =>
  elementsOf(pattern)
    .filter(hasConditions)
    .flatMap((el) => [
      ...(el.properties ?? []).map((p) => p.value),
      ...(el.where === undefined ? [] : [el.where]),
    ]);

/** Does any node or edge of this pattern carry a condition that reads another variable of the same pattern? */
export const readsAcrossPattern = (pattern: PathPattern): boolean =>
  patternReadsOther(pattern) && patternReadsOther(pattern, boundBy(pattern));

/** A segment that binds one edge: no quantifier and no repeated sub-path. */
const isPlain = (seg: Segment): boolean =>
  seg.rel.quantifier === undefined && seg.hopFrom === undefined && seg.nested === undefined;

/**
 * Give the clause `WHERE` the conditions described above. `everywhere` (a subquery) lifts them from a pattern of any
 * length, those reading another pattern of its list too. In a longer clause pattern only a condition that reads a LATER
 * element is lifted, which is the one the walk cannot answer in place. A selector (`ANY SHORTEST`, …) picks among the paths that PASS the conditions, so under one
 * nothing moves. A property of an element with no name stays too: the `WHERE` cannot name it.
 */
export const liftCrossConditions = (
  patterns: PathPattern[],
  where: Expr | undefined,
  everywhere: boolean,
): { patterns: PathPattern[]; where?: Expr } => {
  if (!patterns.some((p) => patternReadsOther(p))) {
    return { patterns, where };
  }

  const lifted: Expr[] = [];
  const boundByAny = new Set(patterns.flatMap((p) => [...boundBy(p)]));

  const liftFrom = (pattern: PathPattern): PathPattern => {
    const all = everywhere ? boundByAny : boundBy(pattern);

    if (
      (pattern.selector !== undefined && pattern.selector !== 'walk') ||
      !patternReadsOther(pattern, all)
    ) {
      return pattern;
    }

    const anyReader = everywhere || (pattern.segments.length === 1 && isPlain(pattern.segments[0]));
    const later = new Set(all);

    const strip = <T extends NodePattern | RelPattern>(el: T): T => {
      const moves = (e: Expr): boolean => readsOther(e, el.variable, anyReader ? all : later);
      const moving = (p: PropertyConstraint): boolean =>
        el.variable !== undefined && moves(p.value);
      const { properties, where: own, ...rest } = el;
      const kept = properties?.filter((p) => !moving(p));

      for (const p of properties ?? []) {
        if (moving(p)) {
          const left: Expr = { kind: 'prop', variable: el.variable!, key: p.key };
          lifted.push({ kind: 'compare', op: '=', left, right: p.value });
        }
      }

      const moveWhere = own !== undefined && moves(own);

      if (moveWhere) {
        lifted.push(own);
      }

      return {
        ...rest,
        ...(kept !== undefined && kept.length > 0 ? { properties: kept } : {}),
        ...(own !== undefined && !moveWhere ? { where: own } : {}),
      } as T;
    };

    const visit = <T extends NodePattern | RelPattern>(el: T): T => {
      later.delete(el.variable ?? '');

      return hasConditions(el) ? strip(el) : el;
    };

    const start = visit(pattern.start);
    const segments = pattern.segments.map((seg) => ({
      ...seg,
      rel: isPlain(seg) ? visit(seg.rel) : seg.rel,
      node: visit(seg.node),
    }));

    return { ...pattern, start, segments };
  };

  const out = patterns.map(liftFrom);

  if (lifted.length === 0) {
    return { patterns: out, where };
  }

  const items = where === undefined ? lifted : [...lifted, where];

  return { patterns: out, where: items.length === 1 ? items[0] : { kind: 'and', items } };
};
