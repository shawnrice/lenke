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
import {
  freePredicateVars,
  patternBoundVars,
  segmentConditions,
} from './executor/expr-analysis.js';
import { RESERVED_PREFIX } from './executor/paths/enforce-fixed-path-mode.js';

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

/** A segment that binds one edge: no quantifier and no repeated sub-path. */
const isPlain = (seg: Segment): boolean =>
  seg.rel.quantifier === undefined && seg.hopFrom === undefined && seg.nested === undefined;

const NO_NAMES: ReadonlySet<string> = new Set();

/** Every inline condition of the pattern: each `WHERE` and each `{…}` value, those of its repeated parts included. */
export const patternConditions = (pattern: PathPattern): readonly Expr[] => [
  ...(pattern.start.properties ?? []).map((p) => p.value),
  ...(pattern.start.where === undefined ? [] : [pattern.start.where]),
  ...pattern.segments.flatMap(segmentConditions),
];

/**
 * The names the conditions of the pattern's REPEATED parts read that the pattern has not bound by then, though it may
 * bind them further on: `(a), (b)-[e:E WHERE e.w > a.n]->{1,2}(a)`. Such a condition is tested during the walk and
 * cannot move to the clause `WHERE`, so another pattern has to bind the name first (item 3779).
 */
export const readsBeforeWalk = (pattern: PathPattern): ReadonlySet<string> => {
  if (pattern.segments.every(isPlain)) {
    return NO_NAMES;
  }

  const reads = new Set<string>();
  const bound = new Set<string>();
  const seen: Segment[] = [];

  for (const seg of pattern.segments) {
    if (!isPlain(seg)) {
      // The repeated part's own names, without the node it ends at.
      const own: PathPattern = { start: pattern.start, segments: [...seen, { ...seg, node: {} }] };
      patternBoundVars(own, bound);

      for (const e of segmentConditions({ ...seg, node: {} })) {
        for (const name of freePredicateVars(e)) {
          if (!bound.has(name)) {
            reads.add(name);
          }
        }
      }
    }

    seen.push(seg);
  }

  return reads;
};

/** The names a pattern gives the lists of its repeated parts. */
export const groupNames = (pattern: PathPattern): ReadonlySet<string> => {
  if (pattern.segments.every(isPlain)) {
    return NO_NAMES;
  }

  const names = new Set<string>();

  for (const seg of pattern.segments) {
    if (!isPlain(seg)) {
      patternBoundVars({ start: {}, segments: [{ ...seg, node: {} }] }, names);
    }
  }

  return names;
};

/**
 * Under a selector, does the far end have a condition on what lies between the two ends, as in
 * `ANY SHORTEST (a)-[e:E]->{1,3}(z WHERE size(e) = 2)`? The paths it refuses are not chosen from. The choice was made
 * first, and the condition read `e` as null, so nothing was found (item 3779).
 */
export const endReadsWalk = (pattern: PathPattern): boolean => {
  const end = pattern.segments.at(-1)?.node;

  if (pattern.selector === undefined || pattern.selector === 'walk' || !hasConditions(end ?? {})) {
    return false;
  }

  const between = new Set(boundBy(pattern));
  between.delete(pattern.start.variable ?? '');
  between.delete(end?.variable ?? '');

  return [...(end?.properties ?? []).map((p) => p.value), ...(end?.where ? [end.where] : [])].some(
    (e) => readsOther(e, undefined, between),
  );
};

/** One name for a node and for an edge, as in `(x)-[x:E]->(b)`: no element is both, so the pattern matches nothing. */
const namesNodeAndEdge = ({ start, segments }: PathPattern): boolean =>
  segments.some(
    ({ rel }) =>
      rel.variable !== undefined &&
      (start.variable === rel.variable || segments.some((s) => s.node.variable === rel.variable)),
  );

/**
 * Must the general matcher run this pattern? It must when a node or edge of it carries a condition that reads another
 * variable of the pattern, and when one name is a node and an edge: the routes took the two for different elements and
 * returned rows (item 3779).
 */
export const readsAcrossPattern = (pattern: PathPattern): boolean =>
  (patternReadsOther(pattern) && patternReadsOther(pattern, boundBy(pattern))) ||
  namesNodeAndEdge(pattern);

/**
 * In a repeated group, `-[e {w: x.n}]->` as `-[e WHERE e.w = x.n]->`, which waits until the repetition is bound. The
 * `{…}` test did not, so reading `x` or `y` there matched nothing (item 3779). An edge with no name gets one that no
 * query can write.
 */
const spellGroupEdge = (rel: RelPattern, i: number): RelPattern => {
  if (rel.quantifier !== undefined && i > 0) {
    return rel; // an edge repeated inside the group
  }

  const moving = rel.properties?.filter((p) => readsOther(p.value, rel.variable)) ?? [];

  if (moving.length === 0) {
    return rel;
  }

  const variable = rel.variable ?? `${RESERVED_PREFIX}edge${i}`;
  const { properties, where, ...rest } = rel;
  const kept = properties!.filter((p) => !moving.includes(p));
  const items: Expr[] = moving.map((p) => ({
    kind: 'compare',
    op: '=',
    left: { kind: 'prop', variable, key: p.key },
    right: p.value,
  }));

  if (where !== undefined) {
    items.push(where);
  }

  return {
    ...rest,
    variable,
    ...(kept.length > 0 ? { properties: kept } : {}),
    where: items.length === 1 ? items[0] : { kind: 'and', items },
  };
};

const spellGroup = (seg: Segment): Segment => {
  if (seg.nested !== undefined) {
    return { ...seg, nested: spellGroup(seg.nested) };
  }

  if (seg.hopFrom === undefined || seg.innerQ !== undefined) {
    return seg;
  }

  return {
    ...seg,
    rel: spellGroupEdge(seg.rel, 0),
    ...(seg.unitRest === undefined
      ? {}
      : {
          unitRest: seg.unitRest.map((hop, i) => ({ ...hop, rel: spellGroupEdge(hop.rel, i + 1) })),
        }),
  };
};

const spellGroups = (pattern: PathPattern): PathPattern =>
  pattern.segments.some((seg) => seg.hopFrom !== undefined || seg.nested !== undefined)
    ? { ...pattern, segments: pattern.segments.map(spellGroup) }
    : pattern;

/**
 * The names a pattern reads from one that comes after it in every order: patterns that read each other, such as
 * `(a {n: b.n}), (b {k: a.k})`. Empty for nearly every clause.
 */
const waitsInCycle = (
  patterns: readonly PathPattern[],
): ReadonlyMap<PathPattern, ReadonlySet<string>> => {
  const out = new Map<PathPattern, ReadonlySet<string>>();
  const bound = patterns.map(boundBy);
  const reads = patterns.map((p, i) => {
    const others = new Set(bound.flatMap((names, j) => (j === i ? [] : [...names])));
    bound[i].forEach((name) => others.delete(name));

    return new Set(
      patternConditions(p)
        .flatMap((e) => [...freePredicateVars(e)])
        .filter((name) => others.has(name)),
    );
  });
  const left = new Set(patterns.keys());

  while (left.size > 1) {
    const ready = [...left].find((i) => reads[i].size === 0);
    const next = ready ?? [...left][0];

    if (ready === undefined) {
      out.set(patterns[next], reads[next]);
    }

    left.delete(next);

    for (const i of left) {
      bound[next].forEach((name) => reads[i].delete(name));
    }
  }

  return out;
};

/**
 * Give the clause `WHERE` the conditions described above. `everywhere` (a subquery) lifts them from a pattern of any
 * length, those reading another pattern of its list too. In a longer clause pattern only a condition that reads a LATER
 * element is lifted, which is the one the walk cannot answer in place. A selector (`ANY SHORTEST`, …) picks among the
 * paths that PASS the conditions, so under one only a condition on the two ends moves: it holds for every path between
 * them or for none. An element with no name keeps what the walk can answer in place, and gets a name that no query can
 * write for the rest. Of two patterns that read each other, the first gives up the conditions that read the second.
 */
export const liftCrossConditions = (
  written: PathPattern[],
  where: Expr | undefined,
  everywhere: boolean,
): { patterns: PathPattern[]; where?: Expr } => {
  const patterns = written.map(spellGroups);

  if (!patterns.some((p) => patternReadsOther(p))) {
    return { patterns, where };
  }

  const lifted: Expr[] = [];
  const boundByAny = new Set(patterns.flatMap((p) => [...boundBy(p)]));
  const cyclic = everywhere ? new Map<PathPattern, ReadonlySet<string>>() : waitsInCycle(patterns);
  let unnamed = 0;

  const liftFrom = (pattern: PathPattern): PathPattern => {
    const outside = cyclic.get(pattern);
    const all = everywhere ? boundByAny : new Set([...boundBy(pattern), ...(outside ?? [])]);

    if (!patternReadsOther(pattern, all)) {
      return pattern;
    }

    const selects = pattern.selector !== undefined && pattern.selector !== 'walk';
    const end = pattern.segments.at(-1)?.node.variable;
    const between = new Set(all);
    between.delete(pattern.start.variable ?? '');
    between.delete(end ?? '');
    const anyReader = everywhere || (pattern.segments.length === 1 && isPlain(pattern.segments[0]));
    const later = new Set(all);

    // Under a selector, a condition of the start on what lies between the ends is tested at the far end, for each path.
    const atEnd: Expr[] = [];
    const move = (e: Expr): void => {
      (selects && readsOther(e, undefined, between) ? atEnd : lifted).push(e);
    };

    const strip = <T extends NodePattern | RelPattern>(element: T): T => {
      const moves = (e: Expr): boolean =>
        readsOther(e, element.variable, anyReader && element.variable !== undefined ? all : later);
      const moving = (p: PropertyConstraint): boolean => moves(p.value);
      const el =
        element.variable === undefined && element.properties?.some(moving)
          ? { ...element, variable: `${RESERVED_PREFIX}element${(unnamed += 1)}` }
          : element;
      const { properties, where: own, ...rest } = el;
      const kept = properties?.filter((p) => !moving(p));

      for (const p of properties ?? []) {
        if (moving(p)) {
          const left: Expr = { kind: 'prop', variable: el.variable!, key: p.key };
          move({ kind: 'compare', op: '=', left, right: p.value });
        }
      }

      const moveWhere = own !== undefined && moves(own);

      if (moveWhere) {
        move(own);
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

    if (selects) {
      const segments = [...pattern.segments];
      const last = segments.at(-1);

      if (last !== undefined && atEnd.length > 0) {
        const items = last.node.where === undefined ? atEnd : [last.node.where, ...atEnd];
        const both: Expr = items.length === 1 ? items[0] : { kind: 'and', items };
        segments[segments.length - 1] = { ...last, node: { ...last.node, where: both } };
      }

      return { ...pattern, start, segments };
    }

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
