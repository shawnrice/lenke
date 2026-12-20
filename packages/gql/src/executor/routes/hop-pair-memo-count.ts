/**
 * Item 3473: a one-hop `count(*)` whose WHERE reads each end ONLY through one property each (`readsOnlyEndProps`) —
 * `abs(a.k - b.k) < 5`, `a.k - b.k < 5`, `a.k + 5 > b.k` — is a function of that VALUE PAIR, so it is evaluated once
 * per distinct `(a.k, b.k)` and memoized, and each edge costs two property reads and a map probe. Census bX19 `MATCH
 * (a:Q)-[:E]->(b) WHERE abs(a.k - b.k) < 5 RETURN count(*)` read 119 ms on `countShortcut`'s per-edge evaluation
 * against 17 for the plain `a.k < b.k` (item 3138's column route), at 200,000 vertices / fanout 8.
 *
 * WHY THE MEMO IS EXACT: the expression reads nothing but the two values, literals and parameters (any other leaf, a
 * bare end variable, a subquery or an aggregate makes `readsOnlyEndProps` decline), and the function table has no
 * nondeterministic function. Every edge's pair is still evaluated, at its first occurrence, so a pair that RAISES raises
 * exactly as the general path does. A key is the raw value under `Map`'s SameValueZero, which equates `0` and `-0`;
 * no expression here observes that difference (`1 / 0` raises, and `atan2(-0, -1)`, `toString(-0)` and `sign(-0)` read
 * as their `0` twins, measured), so `-0` guards on either side survived their mutants and are not kept (item 1016).
 *
 * Admitted: one non-optional MATCH, one plain directed single-type hop, plain distinct end variables with one label at
 * most each, and a lone `count(*)`.
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { twoClauseReturn } from '../clause-shape.js';
import type { CClause, Params, Row } from '../core.js';
import { compileExpr } from '../core.js';
import { readsOnlyEndProps } from '../distinct/hop-value-pair-distinct.js';
import { plainNode, plainRel } from '../hop-sides.js';
import { loneCountStar } from '../match/hop-compare-count.js';
import { asTruth } from '../scalars.js';

/** Starts of `label`, or every vertex. */
const startsOf = (graph: Graph, label: string | undefined): Iterable<Vertex> =>
  label === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(label) ?? []);

export const detectHopPairMemoCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[],
): ((graph: Graph, params: Params) => Row[]) | null => {
  const twoClause = twoClauseReturn(clauses, compiled);

  if (twoClause === null) {
    return null;
  }

  const { first: m, cret } = twoClause;

  if (
    m.kind !== 'match' ||
    m.optional ||
    m.where === undefined ||
    m.patterns.length !== 1 ||
    !loneCountStar(cret.projection)
  ) {
    return null;
  }

  const [pattern] = m.patterns;
  const [segment] = pattern.segments;
  const { start } = pattern;
  const startVar = start.variable;
  const farVar = segment?.node.variable;

  if (
    pattern.segments.length !== 1 ||
    pattern.pathVar !== undefined ||
    (pattern.selector ?? 'walk') !== 'walk' ||
    !plainNode(start) ||
    !plainNode(segment.node) ||
    !plainRel(segment.rel) ||
    segment.rel.variable !== undefined ||
    segment.rel.label?.kind !== 'label' ||
    (segment.rel.direction !== 'out' && segment.rel.direction !== 'in') ||
    (start.label !== undefined && start.label.kind !== 'label') ||
    (segment.node.label !== undefined && segment.node.label.kind !== 'label') ||
    startVar === undefined ||
    farVar === undefined ||
    startVar === farVar
  ) {
    return null;
  }

  const keys = readsOnlyEndProps(m.where, startVar, farVar);

  if (keys === null) {
    return null;
  }

  const { startKey, farKey } = keys;
  const pred = compileExpr(m.where);
  const type = segment.rel.label.name;
  const out = segment.rel.direction === 'out';
  const startLabel = start.label?.name;
  const farLabel = segment.node.label?.name;
  const [{ name: outName }] = cret.projection.items;

  return (graph: Graph, params: Params) => {
    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const memo = new Map<unknown, Map<unknown, boolean>>();
    const holds = (a: Vertex, b: Vertex): boolean => {
      binding.set(startVar, a);
      binding.set(farVar, b);

      return asTruth(pred(env)) === true;
    };
    let n = 0;

    for (const a of startsOf(graph, startLabel)) {
      const bucket: ReadonlySet<Edge> | undefined = (out ? a.adjFrom : a.adjTo)?.get(type);

      if (bucket === undefined) {
        continue;
      }

      const x = a.properties[startKey];
      let byY = memo.get(x);

      if (byY === undefined) {
        byY = new Map();
        memo.set(x, byY);
      }

      for (const edge of bucket) {
        const b = out ? edge.to : edge.from;

        if (farLabel !== undefined && !b.labelSet.has(farLabel)) {
          continue;
        }

        const y = b.properties[farKey];

        let ok = byY.get(y);

        if (ok === undefined) {
          ok = holds(a, b);
          byY.set(y, ok);
        }

        n += ok ? 1 : 0;
      }
    }

    return [{ [outName]: n }];
  };
};
