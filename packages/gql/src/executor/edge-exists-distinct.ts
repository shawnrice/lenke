/**
 * Item 3192: `MATCH (a…)-[r:T]->(z[:L]) WHERE <reads only r> RETURN count(DISTINCT a)` (the filter in the clause
 * `WHERE` or inline on the relationship, either direction) is the number of starts with AT LEAST ONE passing edge, so
 * each start stops at its first. `MATCH (a:P)-[r:E]->(z) WHERE r.w > 2 RETURN count(DISTINCT a)` built a row per
 * passing edge and a distinct set over them (198 ms at 200,000 vertices / fanout 8; the inline spelling 177).
 *
 * STOPPING EARLY SKIPS EVALUATIONS, so the filter must not be able to RAISE: `truthCannotRaise`, the same gate that
 * licenses reordering a `WHERE` (an edge the general path would have faulted on is then never different from one it
 * merely rejected). The filter is the clause's own expression compiled by `compileExpr` and kept on `=== true`, as
 * the general path keeps a row. Starts are `seedVertices` + `matchNode`, the start's own label and inline properties.
 * `count(DISTINCT a)` counts each start vertex once, which is what one passing edge establishes.
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause, Expr } from '../ast.js';
import { matchesLabel } from '../graph-queries.js';
import { edgesOfTypes, relTypeNames } from './adjacency.js';
import { matchNode } from './bindings.js';
import { onePatternMatchReturn } from './clause-shape.js';
import type { CClause, EvalEnv, Params } from './core.js';
import { compileExpr } from './core.js';
import { csrIfWarm } from './csr-cache.js';
import { freePredicateVars, truthCannotRaise } from './expr-analysis.js';
import type { RowsFn } from './hop-projection.js';
import { seedVertices } from './matching.js';
import { compareTruth } from './predicates.js';
import { needsGeneralMatcher } from './reachability.js';
import { COMPARE } from './scalars.js';
import { propOf } from './values.js';

type Shape = NonNullable<ReturnType<typeof onePatternMatchReturn>>;

/** The one edge filter: the clause `WHERE` or the inline one (not both), reading only `r` and unable to raise. */
const filterOf = (
  clauseWhere: Expr | undefined,
  inline: Expr | undefined,
  r: string | undefined,
  far: string | undefined,
): Expr | undefined => {
  const pred = clauseWhere ?? inline;

  if (pred === undefined || (clauseWhere !== undefined && inline !== undefined)) {
    return undefined;
  }

  const reads = freePredicateVars(pred);
  const [only] = reads;
  // Item 3337: a clause `WHERE` may read only the FAR node instead (`EXISTS { (a)-[:E]->(b) WHERE b.n > 190000 }`), bound
  // to each edge's far end; an inline relationship `WHERE` reads the relationship only.
  const onEdge = r !== undefined && only === r;
  const onFar = far !== undefined && only === far && clauseWhere !== undefined;

  return reads.size === 1 && (onEdge || onFar) && truthCannotRaise(pred) ? pred : undefined;
};

/**
 * Item 3337: with a FAR-node filter, each far vertex is tested ONCE (a lazy memo over the warm CSR's vertex order: 0
 * unknown, 1 passes, 2 fails) and a start is a hit when any neighbour slot passes. The per-edge test read the far node's
 * property in random order for every edge of a selective filter (`EXISTS { (a)-[:E]->(b) WHERE b.n > 190000 }`, 83 ms
 * at 200,000 vertices / fanout 8). Existence is duplicate- and order-blind, so the CSR's per-type listing changes
 * nothing. `null` while the CSR is cold (`csrIfWarm`): the per-edge loop answers.
 */
const farMaskHit = (
  graph: Graph,
  inward: boolean,
  types: string[] | undefined,
  farPasses: (u: Vertex) => boolean,
): ((v: Vertex) => boolean) | null => {
  const tables = csrIfWarm(graph, inward, types);

  if (tables === null) {
    return null;
  }

  const { off, nbr, idx, order } = tables;
  const memo = new Uint8Array(order.length);

  return (v) => {
    const at = idx.get(v);

    if (at === undefined) {
      return false;
    }

    for (let j = off[at]; j < off[at + 1]; j += 1) {
      const u = nbr[j];

      if (memo[u] === 0) {
        memo[u] = farPasses(order[u]) ? 1 : 2;
      }

      if (memo[u] === 1) {
        return true;
      }
    }

    return false;
  };
};

/** Item 3337: the variable the filter binds per edge — the far node when it reads that, else the relationship. */
const boundVar = (pred: Expr, segment: Segmented): { name: string; far: boolean } => {
  const far = segment.z.variable;

  return far !== undefined && freePredicateVars(pred).has(far)
    ? { name: far, far: true }
    : { name: segment.r ?? '', far: false };
};

/** `count(DISTINCT <start var>)` as the only item of a bare single-row RETURN. */
const countsDistinctStart = (projection: Shape['ret']['projection'], a: string): boolean => {
  const [item] = projection.items;
  const e = item?.expr;

  return (
    projection.items.length === 1 &&
    !projection.distinct &&
    projection.groupBy === undefined &&
    projection.having === undefined &&
    (projection.orderBy?.length ?? 0) === 0 &&
    projection.skip === undefined &&
    projection.limit === undefined &&
    e?.kind === 'func' &&
    e.name === 'count' &&
    e.distinct &&
    !e.star &&
    e.args.length === 1 &&
    e.args[0].kind === 'var' &&
    e.args[0].name === a
  );
};

/**
 * `r.k <ordering op> <number>` (the number a literal or a parameter, the usual auto-param form) as a direct closure:
 * a NUMBER property is compared with `COMPARE[op]` itself, anything else goes through `compareTruth`, exactly as core's
 * `specializeSingleProp` does for an ordering `cmpProps` (item 1339, byte-identical NaN included). `undefined` keeps the
 * compiled expression.
 *
 * Item 3506: EQUALITY too (`=` / `<>`), but WITHOUT the number shortcut: `COMPARE['=']` is `===` while the engine's
 * equality is `structuralEq` (via `compareTruth`), so the closure calls `compareTruth` itself, exactly as the compiled
 * comparison does, and saves only the per-edge binding `Map` write and environment. Census M7 `MATCH (a:Q)-[e:E]->(b)
 * WHERE e.w = 3 RETURN count(DISTINCT b)` ran the compiled predicate per edge.
 */
export const numericEdgeTest = (
  pred: Expr,
  r: string,
  params: Params,
): ((e: Edge | Vertex) => boolean) | undefined => {
  if (pred.kind !== 'compare') {
    return undefined;
  }

  const { op, left, right } = pred;
  let bound: unknown;

  if (right.kind === 'lit') {
    bound = right.value;
  } else if (right.kind === 'param') {
    bound = params[right.name];
  }

  const equality = op === '=' || op === '<>';

  if (
    left.kind !== 'prop' ||
    left.variable !== r ||
    bound === undefined ||
    (!equality && typeof bound !== 'number')
  ) {
    return undefined;
  }

  const { key } = left;
  const cmp = COMPARE[op];
  const rhs = bound;

  if (equality) {
    return (e) => compareTruth(op, cmp, propOf(e, key), rhs) === true;
  }

  // An ordering op admitted only a NUMBER bound above.
  const num = rhs as number;

  return (e) => {
    const lhs = propOf(e, key);

    return typeof lhs === 'number' ? cmp(lhs, num) : compareTruth(op, cmp, lhs, num) === true;
  };
};

type Pattern = Shape['m']['patterns'][number];

/** The single directed, unquantified segment with an edge variable and a bare far node, or `undefined`. */
const segmentOf = (pattern: Pattern) => {
  const [seg, ...more] = pattern.segments;
  const rel = seg?.rel;
  const z = seg?.node;
  const a = pattern.start.variable;
  const types = rel === undefined ? null : relTypeNames(rel.label);

  if (
    seg === undefined ||
    rel === undefined ||
    z === undefined ||
    a === undefined ||
    types === null ||
    more.length > 0 ||
    rel.quantifier !== undefined ||
    (seg.unitRest?.length ?? 0) > 0 ||
    seg.innerQ !== undefined ||
    rel.direction === 'both' ||
    (rel.properties?.length ?? 0) > 0 ||
    needsGeneralMatcher(pattern) ||
    pattern.pathVar !== undefined ||
    (z.properties?.length ?? 0) > 0 ||
    z.where !== undefined ||
    z.variable === a ||
    z.variable === rel.variable
  ) {
    return undefined;
  }

  return { rel, r: rel.variable, a, z, types };
};

/**
 * The starts: a plain single label (or none) with no inline properties / node WHERE is EXACTLY its label bucket (or
 * every vertex), so no per-seed test runs; anything else is `seedVertices` re-checked by the start's label and
 * `matchNode`, since `seedVertices` may only narrow.
 */
/** The vertex an edge reaches, by direction. */
const farOf = (e: Edge, out: boolean): Vertex => (out ? e.to : e.from);

/**
 * Item 3579: does any edge pass? A plain loop that STOPS at the first pass. Walking a `Set` with `forEach` instead
 * (no `Set` iterator per start) was REFUTED: it cannot stop early, so it tests every edge of a start, and measured
 * 152.6-153.9 ms against this loop's 127.3-132.7 on census cC10 (three rounds) — even with ONE module-level callback,
 * since a per-call closure cost 400k scopes. The iterator per start (200k) is the cheaper price.
 */
const someEdge = (edges: Iterable<Edge>, passes: (e: Edge) => boolean): boolean => {
  for (const e of edges) {
    if (passes(e)) {
      return true;
    }
  }

  return false;
};

/** What `startsOf` hands back: anything `forEach` walks in the general path's start order. */
type Starts = { forEach(visit: (v: Vertex) => void): void };

/** Item 3579: how many starts `reached` accepts, walking them with `forEach`. */
const countStarts = (starts: Starts, reached: (v: Vertex) => boolean): number => {
  let total = 0;

  starts.forEach((v) => {
    if (reached(v)) {
      total += 1;
    }
  });

  return total;
};

const startsOf = (
  graph: Graph,
  pattern: Pattern,
  cstart: Shape['cm']['patterns'][number]['start'],
  params: Params,
): Starts => {
  const { label } = pattern.start;
  const plain = (pattern.start.properties?.length ?? 0) === 0 && pattern.start.where === undefined;

  // Item 3579: `verticesById` itself, not the `graph.vertices` view: the callers walk with `forEach`, whose callback
  // needs no `{ value, done }` per vertex (item 3559's mechanism). Same insertion order.
  if (plain && label === undefined) {
    return graph.verticesById;
  }

  if (plain && label?.kind === 'label') {
    return graph.verticesByLabel.get(label.name) ?? [];
  }

  return [...seedVertices(graph, cstart, new Map(), params)].filter(
    (v) => matchesLabel(v, label) && matchNode(new Map(), cstart, v, params, graph) !== null,
  );
};

type Segmented = NonNullable<ReturnType<typeof segmentOf>>;

/** Everything the runner needs: the outer start (for the starts), the hop, and the edge filter. */
type Spec = {
  pattern: Pattern;
  cstart: Shape['cm']['patterns'][number]['start'];
  segment: Segmented;
  pred: Expr;
};

/** How many starts there are, and how many have at least one passing edge (each stopping at its first). */
const passingStarts = (
  graph: Graph,
  params: Params,
  spec: Spec,
): { starts: number; hits: number } => {
  const { pattern, cstart, segment, pred } = spec;
  const { rel, z, types } = segment;
  const test = compileExpr(pred);
  const out = rel.direction === 'out';
  const farLabel = z.label;
  const binding = new Map<string, unknown>();
  const env: EvalEnv = { binding, params, graph };
  const bound = boundVar(pred, segment);
  const fast = bound.far ? undefined : numericEdgeTest(pred, bound.name, params);
  // Item 3337: the far vertex's own `numericEdgeTest` when the filter is `z.k <op> <number>` (it reads `propOf`, any
  // element), else the compiled expression with `z` bound.
  const farFast = bound.far ? numericEdgeTest(pred, bound.name, params) : undefined;
  const hit = bound.far
    ? farMaskHit(graph, !out, types, (u) => {
        if (farLabel !== undefined && !matchesLabel(u, farLabel)) {
          return false;
        }

        if (farFast !== undefined) {
          return farFast(u);
        }

        binding.set(bound.name, u);

        return test(env) === true;
      })
    : null;
  // Item 3579: the per-edge test, built once per run (not per vertex) for `someEdge`.
  const passes = (e: Edge): boolean => {
    let kept: boolean;

    if (fast === undefined) {
      binding.set(bound.name, bound.far ? farOf(e, out) : e);
      kept = test(env) === true;
    } else {
      kept = fast(e);
    }

    return kept && (farLabel === undefined || matchesLabel(out ? e.to : e.from, farLabel));
  };
  let starts = 0;
  const reached = (v: Vertex): boolean => {
    starts += 1;

    if (hit !== null) {
      return hit(v);
    }

    return someEdge(edgesOfTypes(out ? v.adjFrom : v.adjTo, types), passes);
  };
  const hits = countStarts(startsOf(graph, pattern, cstart, params), reached);

  return { starts, hits };
};

export const detectEdgeExistsDistinct = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const shape = onePatternMatchReturn(clauses, compiled);
  const pattern = shape?.m.patterns[0];
  const segment = pattern === undefined ? undefined : segmentOf(pattern);

  if (shape === null || pattern === undefined || segment === undefined) {
    return null;
  }

  const { m, ret, cm, cret } = shape;
  const pred = filterOf(m.where, segment.rel.where, segment.r, segment.z.variable);

  if (pred === undefined || !countsDistinctStart(ret.projection, segment.a)) {
    return null;
  }

  const { rel, z, types } = segment;
  const test = compileExpr(pred);
  const cstart = cm.patterns[0].start;
  const out = rel.direction === 'out';
  const farLabel = z.label;
  const [{ name }] = cret.projection.items;

  // ITS OWN LOOP, not `passingStarts` (item 3205): routing this rung through the shared runner put two callers on its
  // call sites and read 102-107 ms against 82-89 here, a megamorphic-site cost (executor-edits-perturb).
  return (graph: Graph, params) => {
    const binding = new Map<string, unknown>();
    const env: EvalEnv = { binding, params, graph };
    const bound = boundVar(pred, segment);
    const fast = bound.far ? undefined : numericEdgeTest(pred, bound.name, params);
    // Item 3337: the far vertex's own `numericEdgeTest` when the filter is `z.k <op> <number>` (it reads `propOf`, any
    // element), else the compiled expression with `z` bound.
    const farFast = bound.far ? numericEdgeTest(pred, bound.name, params) : undefined;
    const hit = bound.far
      ? farMaskHit(graph, !out, types, (u) => {
          if (farLabel !== undefined && !matchesLabel(u, farLabel)) {
            return false;
          }

          if (farFast !== undefined) {
            return farFast(u);
          }

          binding.set(bound.name, u);

          return test(env) === true;
        })
      : null;
    // Item 3579: the per-edge test, built once per run (not per vertex) for `someEdge`.
    const passes = (e: Edge): boolean => {
      let kept: boolean;

      if (fast === undefined) {
        binding.set(bound.name, bound.far ? farOf(e, out) : e);
        kept = test(env) === true;
      } else {
        kept = fast(e);
      }

      return kept && (farLabel === undefined || matchesLabel(out ? e.to : e.from, farLabel));
    };
    const reached = (v: Vertex): boolean => {
      if (hit !== null) {
        return hit(v);
      }

      return someEdge(edgesOfTypes(out ? v.adjFrom : v.adjTo, types), passes);
    };

    return [{ [name]: countStarts(startsOf(graph, pattern, cstart, params), reached) }];
  };
};

/** A bare single-row `RETURN count(*)`. */
/**
 * Item 3507: `count(DISTINCT <far>)` from a LABELLED start, walked FORWARD: each start in the label bucket, each typed
 * edge, the far end collected in a `Set` once its edge (or itself) passes the filter. Item 3403's mirror reads the
 * same answer as the mirrored pattern's distinct starts, which visits EVERY vertex's in-edges and tests the start's
 * label per edge, so it "gains little" for a labelled start (its own note: 146 -> 136). Forward costs only the bucket's
 * degree. An unlabelled start, or one with inline properties or a node WHERE, keeps the mirror (both directions then
 * visit every edge, and the mirror's masks are tuned for it). A LABELLED far node keeps the mirror too: the mirror's
 * start is then that label's bucket, and forward measured slower there (59-61 -> 79-80 ms). Census M7
 * `MATCH (a:Q)-[e:E]->(b) WHERE e.w = 3 RETURN count(DISTINCT b)` read 187 ms after item 3506.
 *
 * The filter is `filterOf`'s: it reads only the edge or only the far node and cannot raise, so a far end already
 * collected needs no second test.
 */
export const detectEdgeExistsDistinctFar = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const shape = onePatternMatchReturn(clauses, compiled);
  const pattern = shape?.m.patterns[0];
  const segment = pattern === undefined ? undefined : segmentOf(pattern);
  const start = pattern?.start;

  if (
    shape === null ||
    segment === undefined ||
    start?.label?.kind !== 'label' ||
    (start.properties?.length ?? 0) > 0 ||
    start.where !== undefined ||
    segment.z.variable === undefined ||
    segment.z.label !== undefined
  ) {
    return null;
  }

  const { m, ret, cret } = shape;
  const pred = filterOf(m.where, segment.rel.where, segment.r, segment.z.variable);

  if (pred === undefined || !countsDistinctStart(ret.projection, segment.z.variable)) {
    return null;
  }

  const { rel, types } = segment;
  const test = compileExpr(pred);
  const label = start.label.name;
  const out = rel.direction === 'out';
  const [{ name }] = cret.projection.items;

  return (graph, params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const bound = boundVar(pred, segment);
    const fast = numericEdgeTest(pred, bound.name, params);
    const seen = new Set<Vertex>();

    for (const v of graph.verticesByLabel.get(label) ?? []) {
      for (const e of edgesOfTypes(out ? v.adjFrom : v.adjTo, types)) {
        const w = out ? e.to : e.from;

        if (seen.has(w)) {
          continue;
        }

        const subject = bound.far ? w : e;
        let kept: boolean;

        if (fast === undefined) {
          binding.set(bound.name, subject);
          kept = test(env) === true;
        } else {
          kept = fast(subject);
        }

        if (kept) {
          seen.add(w);
        }
      }
    }

    return [{ [name]: seen.size }];
  };
};

const countsStar = (projection: Shape['ret']['projection']): boolean => {
  const [item] = projection.items;
  const e = item?.expr;

  return (
    projection.items.length === 1 &&
    !projection.distinct &&
    projection.groupBy === undefined &&
    projection.having === undefined &&
    (projection.orderBy?.length ?? 0) === 0 &&
    projection.skip === undefined &&
    projection.limit === undefined &&
    e?.kind === 'func' &&
    e.name === 'count' &&
    e.star
  );
};

/**
 * Item 3205: `MATCH (a…) WHERE [NOT] EXISTS { [MATCH] (a)-[r:T]->(z) WHERE <reads only r> } RETURN count(*)`, the
 * starts with (or, under `NOT`, without) a passing edge, by item 3192's per-start runner. Item 3193 normalized the
 * aliased EXISTS form onto `count(DISTINCT a)` and found that a rung for it in the `laterChainFolds` slot never ran:
 * `countShortcut` answers a node-only match with a subquery `WHERE` first. So this sits in the `chainStarCount` slot,
 * which `runLinear` consults BEFORE `countShortcut`. `NOT EXISTS` had no `count(DISTINCT)` spelling and stayed there:
 * `NOT EXISTS { (a)-[r:E]->() WHERE r.w > 2 }` read 409 ms at 200,000 vertices / fanout 8, the subquery per start.
 *
 * The subquery's start must be the outer variable itself with no label / properties / `WHERE` of its own (the
 * correlation, nothing more), and the `exists` node must carry only its pattern and `WHERE`. The filter is admitted by
 * item 3192's gates (`truthCannotRaise`, reads only `r`).
 */
export const detectEdgeExistsCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const shape = onePatternMatchReturn(clauses, compiled);

  if (shape === null) {
    return null;
  }

  const { m, ret, cm, cret } = shape;
  const [pattern] = m.patterns;
  const negated = m.where?.kind === 'not';
  const ex = m.where?.kind === 'not' ? m.where.expr : m.where;

  if (
    ex?.kind !== 'exists' ||
    Object.keys(ex).some((k) => k !== 'kind' && k !== 'patterns' && k !== 'where') ||
    ex.patterns.length !== 1 ||
    pattern.segments.length !== 0 ||
    pattern.pathVar !== undefined ||
    needsGeneralMatcher(pattern) ||
    !countsStar(ret.projection)
  ) {
    return null;
  }

  const [inner] = ex.patterns;
  const segment = segmentOf(inner);
  const innerStartBare =
    inner.start.label === undefined &&
    (inner.start.properties?.length ?? 0) === 0 &&
    inner.start.where === undefined;
  const pred =
    segment === undefined
      ? undefined
      : filterOf(ex.where, segment.rel.where, segment.r, segment.z.variable);

  if (
    segment === undefined ||
    pred === undefined ||
    pattern.start.variable === undefined ||
    inner.start.variable !== pattern.start.variable ||
    !innerStartBare
  ) {
    return null;
  }

  const spec: Spec = { pattern, cstart: cm.patterns[0].start, segment, pred };
  const [{ name }] = cret.projection.items;

  return (graph: Graph, params) => {
    const { starts, hits } = passingStarts(graph, params, spec);

    return [{ [name]: negated ? starts - hits : hits }];
  };
};
