/**
 * Item 2985: `MATCH (a[:L]) WHERE [NOT] EXISTS { (a)-[:S]->(b)-[:T]->(:M) … } RETURN count(*)` — an `EXISTS` over a
 * plain CHAIN of two or more hops — from the backward walk counts of the chain (`walksFromStart`): `a` has a match
 * exactly when it has at least one walk, so the count is the number of `L` starts with `f(a) > 0` (or `= 0` under
 * `NOT`). One O(k · |E|) pass over the cached tables, where the general path ran the subquery per candidate (93 ms
 * at 50,000 vertices for two hops). The ONE-hop form is `existsHopNodeCount`'s closed form (item 2163).
 *
 * Every pattern variable inside the subquery other than `a` is LOCAL to it, so only a REPEATED one (an equality the
 * walk count cannot see) or one equal to `a` (a closed walk) changes the question: both decline. The chain's own
 * shape rules are `chainShapeOf`'s: plain hops of one named type, plain nodes with single-name labels.
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Clause, Expr, NodePattern, PathPattern } from '../../ast.js';
import { chainShapeOf, walksFromStart } from '../chain-shape.js';
import { twoClauseReturn } from '../clause-shape.js';
import { compileExpr } from '../core.js';
import type { CClause, Params, Row } from '../core.js';
import { csrFor } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import { plainNode } from '../hop-sides.js';
import type { RowsFn } from '../match/hop-projection.js';
import { reverseRawPath } from '../matching.js';
import { inlineHolds, inlinePredOf, type InlinePred } from '../routes/inline-gate.js';
import { asTruth } from '../scalars.js';

type CountOf<T> = (graph: Graph, params: Params) => T;

/**
 * The chain an `EXISTS` (peeled of one `NOT`) asks about from `startVar`, or `undefined`. Item 3145: an inner `WHERE`
 * reading ONLY the chain's last node is returned as `farGate`; any other inner `WHERE` declines.
 */
/**
 * Item 3444: an `EXISTS` pattern that ENDS on the outer variable, read from it: `(:Q)-[:E]->(b)` is `(b)<-[:E]-(:Q)`,
 * the same edges under the same conditions, so the chain reader below (which needs the pattern to START on the outer
 * variable) takes it. `MATCH (b) WHERE EXISTS { (:Q)-[:E]->(b) } RETURN count(*)` read 314 ms evaluating the subquery
 * per vertex. Only plain segments reverse (`reverseRawPath` flips direction and node order and carries nothing else):
 * no quantifier, inner hop, unit or nested group, and no path variable.
 */
const orientedOn = (pattern: PathPattern, startVar: string): PathPattern => {
  const last = pattern.segments.at(-1)?.node;

  if (
    pattern.start.variable === startVar ||
    last?.variable !== startVar ||
    pattern.pathVar !== undefined ||
    pattern.segments.some(
      (seg) =>
        seg.rel.quantifier !== undefined ||
        seg.hopFrom !== undefined ||
        seg.hopTo !== undefined ||
        (seg.unitRest?.length ?? 0) > 0 ||
        seg.innerQ !== undefined ||
        seg.nested !== undefined,
    )
  ) {
    return pattern;
  }

  return reverseRawPath(pattern);
};

export const existsChainOf = (
  where: Expr | undefined,
  startVar: string,
):
  | {
      chain: NonNullable<ReturnType<typeof chainShapeOf>>;
      negated: boolean;
      farGate?: Expr;
      farInline?: InlinePred;
      /** Item 3361: a `{2}` quantifier under TRAIL — subtract each start's repeated-self-loop walks. */
      trailTwo?: boolean;
    }
  | undefined => {
  const negated = where?.kind === 'not';
  const inner = negated ? where.expr : where;

  if (inner?.kind !== 'exists' || inner.patterns.length !== 1) {
    return undefined;
  }

  const written = orientedOn(inner.patterns[0], startVar);
  const quantified = twoHopQuantified(written);

  if (quantified === null) {
    return undefined;
  }

  const pattern = quantified?.pattern ?? written;

  if (pattern.start.variable !== startVar) {
    return undefined;
  }

  const names = pattern.segments
    .flatMap(({ rel, node }) => [rel.variable, node.variable])
    .filter((v): v is string => v !== undefined);

  if (names.includes(startVar) || new Set(names).size !== names.length) {
    return undefined;
  }

  const farVar = pattern.segments.at(-1)?.node.variable;
  const farGate = inner.where;

  if (
    farGate !== undefined &&
    (farVar === undefined || [...freePredicateVars(farGate)].some((v) => v !== farVar))
  ) {
    return undefined;
  }

  // Item 3360: the FAR node's inline map / inline `WHERE` (`(b {k: 3})`) is a seed test too, compiled by
  // `inlinePredOf` — the same matcher every inline node uses, so `{k: null}` keeps its IS NULL meaning and an
  // auto-parameterized literal resolves at run time. It is stripped from the shape `chainShapeOf` checks (which wants
  // plain nodes). The inline form read 1,067 ms against 16 for the far `WHERE` spelling, two hops at 200,000 vertices.
  const lastSeg = pattern.segments.at(-1);
  const lastNode = lastSeg?.node;
  const inlineFar =
    lastNode !== undefined &&
    ((lastNode.properties?.length ?? 0) > 0 || lastNode.where !== undefined);
  const farInline = inlineFar ? inlinePredOf(lastNode) : undefined;

  if (farInline === null) {
    return undefined;
  }

  const shaped =
    lastSeg === undefined || lastNode === undefined || !inlineFar
      ? pattern
      : {
          ...pattern,
          segments: [
            ...pattern.segments.slice(0, -1),
            { ...lastSeg, node: { ...lastNode, properties: undefined, where: undefined } },
          ],
        };
  const match: Clause = { kind: 'match', optional: false, patterns: [shaped] };
  // ONE hop and up since item 2986. `existsHopNodeCount` runs FIRST and keeps every one-hop shape its closed form
  // answers (an unlabelled far end); what reaches here at one hop is the LABELLED far end it declines (15.9 ms).
  const chain = chainShapeOf(match, 1);

  return chain === null
    ? undefined
    : {
        chain,
        negated,
        farGate,
        ...(farInline === undefined ? {} : { farInline }),
        ...(quantified?.trail === true ? { trailTwo: true } : {}),
      };
};

/** Item 3361: how many type-`level.type` self-loops `v` carries in the level's direction (each one a repeated walk). */
const selfLoops = (
  v: Vertex,
  level: { readonly type: string; readonly forward: boolean },
): number => {
  let n = 0;

  for (const e of (level.forward ? v.adjFrom : v.adjTo)?.get(level.type) ?? []) {
    if (e.fromId === e.toId) {
      n += 1;
    }
  }

  return n;
};

/**
 * Item 3361: `(a)-[:T]->{2}(z)` (or `<-`), a lone DIRECTED quantified hop with exactly two repetitions and no
 * variable or filter of its own, as the two-level chain `(a)-[:T]->()-[:T]->(z)`. `undefined` for an unquantified
 * pattern (the caller keeps it), `null` for a quantified one this cannot answer, so the caller declines.
 *
 * THE MODE MATTERS HERE, unlike for a plain chain (`chainShapeOf`'s note): the parser's default `mode: 'trail'` is
 * enforced per repetition of a quantifier, so a walk that takes the SAME edge twice is not a match. At length 2 that
 * happens only for a self-loop `e` at the start, taken twice and ending at the start; the caller subtracts those walks
 * (`trail: true`). `WALK` keeps every walk. ACYCLIC / SIMPLE restrict VERTICES and decline, as does any other bound.
 */
const twoHopQuantified = (
  pattern: PathPattern,
): { pattern: PathPattern; trail: boolean } | null | undefined => {
  const [seg] = pattern.segments;
  const q = seg?.rel.quantifier;

  if (q === undefined) {
    return undefined;
  }

  const mode = pattern.mode ?? 'trail';

  if (
    pattern.segments.length !== 1 ||
    q.min !== 2 ||
    q.max !== 2 ||
    // A parenthesized unit (`((x)-[:T]->(y)){2}`) carries these; only a lone quantified HOP is taken.
    seg.hopFrom !== undefined ||
    seg.hopTo !== undefined ||
    (seg.unitRest?.length ?? 0) > 0 ||
    seg.innerQ !== undefined ||
    seg.nested !== undefined ||
    seg.rel.variable !== undefined ||
    seg.rel.direction === 'both' ||
    seg.rel.direction === undefined ||
    (mode !== 'trail' && mode !== 'walk')
  ) {
    return null;
  }

  const rel = { ...seg.rel, quantifier: undefined };

  return {
    pattern: {
      ...pattern,
      segments: [
        { rel, node: {} },
        { ...seg, rel },
      ],
    },
    trail: mode === 'trail',
  };
};

export const existsChainNodeCount = <T>(
  start: NodePattern,
  where: Expr | undefined,
  rowOf: (n: number) => T,
  inStart: InlinePred | null | undefined,
  walk: CountOf<T> | null,
): CountOf<T> | undefined => {
  const { variable, label } = start;

  if (
    variable === undefined ||
    inStart !== undefined ||
    walk === null ||
    (label !== undefined && label.kind !== 'label')
  ) {
    return undefined;
  }

  const found = existsChainOf(where, variable);

  if (found === undefined) {
    return undefined;
  }

  const passes = existsPasses(found);
  const outer = label?.name;

  return (graph, params) => {
    const { order, pass } = passes(graph, params);
    let n = 0;

    for (let v = 0; v < order.length; v += 1) {
      if ((outer === undefined || order[v].labelSet.has(outer)) && pass(v)) {
        n += 1;
      }
    }

    return rowOf(n);
  };
};

/**
 * Item 3393: per slot of the shared `csrFor` numbering, does the vertex PASS `[NOT] EXISTS { <chain from it> }`? —
 * `existsChainNodeCount`'s body (items 2985 / 3145 / 3360 / 3361), split out so a chain BEFORE the `EXISTS` can weight
 * it by walks (`chain-exists-far.ts`).
 */
export const existsPasses = (
  found: NonNullable<ReturnType<typeof existsChainOf>>,
): ((
  graph: Graph,
  params: Params,
) => { order: readonly Vertex[]; pass: (v: number) => boolean }) => {
  const { chain, negated, farGate, farInline, trailTwo } = found;
  // Item 3145: a far-only inner `WHERE` SEEDS the backward walk: 1 at a far vertex whose predicate is TRUE (the
  // general path's filter rule: UNKNOWN and FALSE both drop), 0 elsewhere, so `f(a) > 0` is "a qualifying walk
  // exists". `EXISTS { (a)-[:E]->(z) WHERE z.n > 199000 }` read 408 ms on the per-candidate subquery. The predicate is
  // evaluated for every far-label vertex, not only reached ones: the accepted raise asymmetry of a reordered filter.
  const gateFn = farGate === undefined ? undefined : compileExpr(farGate);
  const farVar = chain.pattern.segments.at(-1)?.node.variable;
  const lastLabel = chain.levels.at(-1)?.label;

  return (graph, params) => {
    let seed: Float64Array | undefined;
    // Item 3361: the walks from slot `v`, less (under a `{2}` TRAIL) the walks taking one self-loop twice, which end at
    // `v` itself and count only when `v` passes the far test.
    const trails = (v: number): number => {
      const walks = f[v];

      if (trailTwo !== true || walks === 0) {
        return walks;
      }

      const self = order[v];
      const passesFar =
        seed === undefined
          ? lastLabel === undefined || self.labelSet.has(lastLabel)
          : seed[v] === 1;

      return passesFar ? walks - selfLoops(self, chain.levels[0]) : walks;
    };

    if ((gateFn !== undefined && farVar !== undefined) || farInline !== undefined) {
      const [first] = chain.levels;
      const { order: all } = csrFor(graph, !first.forward, [first.type]);
      const binding = new Map<string, unknown>();
      const env = { binding, params, graph };

      seed = new Float64Array(all.length);

      for (let v = 0; v < all.length; v += 1) {
        if (lastLabel !== undefined && !all[v].labelSet.has(lastLabel)) {
          continue;
        }

        if (farInline !== undefined && !inlineHolds(farInline, all[v], binding, params, graph)) {
          continue;
        }

        if (gateFn === undefined || farVar === undefined) {
          seed[v] = 1;
          continue;
        }

        binding.set(farVar, all[v]);

        if (asTruth(gateFn(env)) === true) {
          seed[v] = 1;
        }
      }
    }

    const { f, order } = walksFromStart(graph, chain.levels, chain.startLabel, seed);

    return { order, pass: (v: number): boolean => trails(v) > 0 !== negated };
  };
};

/**
 * Item 3002: `MATCH (a[:L]) RETURN [NOT] EXISTS { <chain from a> } AS e, count(*)` — the EXISTS as a GROUP KEY. Each
 * start's `EXISTS` is `f(a) > 0` from the chain's backward walk counts (item 2985), so the answer is two tallies over
 * the label bucket: one O(k · |E|) pass, where the general path ran the subquery per start (42 ms at 50,000). Only a
 * group that occurs is emitted, `true` before `false` when both do (group order is unspecified). Declined: a `WHERE`,
 * a labelled-expression start, any other item or aggregate.
 */
export const detectExistsKeyGroupCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): RowsFn | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, ret, cret } = twoClause;
  const { projection } = ret;

  if (
    m.kind !== 'match' ||
    m.optional ||
    m.where !== undefined ||
    m.patterns.length !== 1 ||
    m.patterns[0].segments.length !== 0 ||
    m.patterns[0].pathVar !== undefined ||
    projection.distinct ||
    projection.star ||
    projection.groupBy !== undefined ||
    (projection.orderBy?.length ?? 0) > 0 ||
    projection.skip !== undefined ||
    projection.limit !== undefined ||
    projection.items.length !== 2
  ) {
    return null;
  }

  const [{ start }] = m.patterns;
  const { variable, label } = start;
  const countAt = projection.items.findIndex(
    ({ expr }) => expr.kind === 'func' && expr.name === 'count' && expr.star && !expr.distinct,
  );
  const keyAt = 1 - countAt;

  if (
    variable === undefined ||
    !plainNode(start) ||
    (label !== undefined && label.kind !== 'label') ||
    countAt === -1
  ) {
    return null;
  }

  const found = existsChainOf(projection.items[keyAt].expr, variable);

  // Item 3145's inner-WHERE gate is the COUNT rung's; the group-key form keeps declining it.
  if (found === undefined || found.farGate !== undefined) {
    return null;
  }

  const { chain, negated } = found;
  const outer = label?.name;
  const names = cret.projection.items.map((it) => it.name);

  return (graph) => {
    const { f, order } = walksFromStart(graph, chain.levels, chain.startLabel);
    let yes = 0;
    let no = 0;

    for (let v = 0; v < order.length; v += 1) {
      if (outer === undefined || order[v].labelSet.has(outer)) {
        if (f[v] > 0) {
          yes += 1;
        } else {
          no += 1;
        }
      }
    }

    const rows: Row[] = [];

    for (const [key, n] of [
      // The `true` group holds the starts whose EXISTS is true: those with a walk, or under NOT, those without.
      [true, negated ? no : yes],
      [false, negated ? yes : no],
    ] as const) {
      if (n > 0) {
        const row: Row = {};

        for (const [i, name] of names.entries()) {
          row[name] = i === keyAt ? key : n;
        }

        rows.push(row);
      }
    }

    return rows;
  };
};
