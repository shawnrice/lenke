// Item 1246's per-ENDPOINT extremum fold for a one-hop aggregate.
//
// ITS OWN MODULE FOR A MEASURED REASON, not a stylistic one. Living in `hop-projection.ts` —
// module scope, ~180 lines beside a 4,400-line file — cost an UNRELATED shape 1.08x with disjoint
// ranges: `min(a.name), max(a.name)`, which this fold refuses outright, read 239406 -> 258617 us
// over three alternated rounds. Returning the bare walk closure for a declining shape did NOT fix
// that (the first hypothesis, and it was wrong — the decline already got the identical closure),
// which leaves module code layout. That is this repo's recorded `ts-closure-size-is-load-bearing`
// shape and item 762's redistribution effect: adding code moves the code that does not use it.
import type { Edge, Graph } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import { candidateVertexSource, matchesLabel } from '../../graph-queries.js';
import { relTypeNames } from '../adjacency.js';
import type { AggFold, CompiledExpr, Params, Row } from '../core.js';
import { freePredicateVars } from '../expr-analysis.js';
import { plainNode, plainRel } from '../hop-sides.js';
import { vacuousLabel } from '../labels.js';
import { isNullish } from '../values.js';
import { chainShapeOf, levelWalk } from './chain-fold-levels.js';

/**
 * The accumulator shape this fold needs, restated structurally rather than importing `HopAcc`
 * from `hop-projection.ts` — that module imports THIS one, and a cycle is worth avoiding for a
 * type this narrow. Only the `fold` arm can ride the per-endpoint path, and the caller's
 * `allExtrema` is what guarantees every accumulator is one.
 */
type FoldAcc =
  | { readonly kind: 'fold'; readonly out: string; readonly fold: AggFold }
  | { readonly kind: 'rows' | 'values'; readonly out: string };

/** The caller's row-producing signature (`RowsFn`), restated for the same reason. */
type RowsFn = (graph: Graph, params: Params) => Row[] | null;

/**
 * Edges per vertex below which the per-endpoint fold LOSES to the row walk it replaces.
 *
 * Item 1344 measured both routes at N=200,000 over degrees 1 to 5. The fold is FLAT (86.9-89.3 ms,
 * because it is O(candidate endpoints) and does not read an edge) while the walk scales with edge
 * count, so they cross at an average degree of two:
 *
 * ```text
 *   degree   fold     walk     winner
 *        1   87.68    71.89    walk, 1.22x   <- the rung was a PESSIMIZATION here
 *        2   89.29    88.66    tie,  1.007x
 *        3   87.54   104.61    fold, 1.19x
 *        4   86.90   117.64    fold, 1.35x
 *        5  110.31   150.14    fold, 1.36x
 * ```
 *
 * Admitting AT two is deliberate: that row is a tie, so the boundary costs nothing either way, and
 * putting it here keeps every measured WIN (degree 3 and up) on the fold.
 */
const MIN_EDGES_PER_VERTEX = 6;

/**
 * Does the per-endpoint fold beat the per-row walk on a graph of this shape?
 *
 * A PURE FUNCTION, EXPORTED, AND THAT IS THE POINT. This gate picks between two routes that
 * return IDENTICAL rows, so no differential or answer test can see it being wrong — the repo's
 * `perf-gate-needs-its-own-test` rule, learned from a gate whose every mutant survived the suite.
 * The arithmetic is therefore unit-tested directly in `endpoint-fold-degree-gate.test.ts`.
 *
 * IT IS A PROXY, NOT THE QUANTITY IT WANTS. The relevant ratio is edges OF THE WANTED TYPES per
 * CANDIDATE endpoint; `Graph` carries no per-type edge count, and both `edgeCount` and
 * `vertexCount` are O(1) (`edgesById.size` / `verticesById.size`), which is why they are used. On a
 * single-edge-type graph with one label the proxy is EXACT. Where it is not, it errs in both
 * directions and the limits are worth stating: a graph of average degree 10 spread over ten types
 * reads 10 where the wanted type's own degree may be 1, so the fold is still admitted where it
 * loses; and a selective far label makes the true candidate count far below `vertexCount`, so the
 * fold is declined where it would have won. Narrowing either needs a per-type count, which is a
 * storage change and not this gate's business.
 */
export const endpointFoldBeatsRowWalk = (edgeCount: number, vertexCount: number): boolean =>
  edgeCount >= vertexCount * MIN_EDGES_PER_VERTEX;

/**
 * `MATCH (a)-[:T]->(x) RETURN min(<x expr>), max(<x expr>)` folded ONCE PER DISTINCT ENDPOINT
 * rather than once per ROW (item 1246).
 *
 * THE IDENTITY THAT LICENSES THIS IS EXTREMUM-ONLY: min/max over a multiset equal min/max over
 * its distinct SUPPORT, so the ~200,000 endpoints of a 1,000,000-edge hop answer what the rows are
 * asked. `count(*)` cannot ride it (it needs the multiplicity) and neither can `sum`/`avg`, which
 * is exactly what `allExtrema` already distinguishes — note that flag is reused here for a SECOND
 * purpose and keeps its first (self-loop safety across two undirected walks).
 *
 * AND HALF OF IT IS A REGRESSION. Item 1245 priced the parts separately in one process on the
 * bench fixture, before any of this was written:
 *
 * ```text
 *   engine (the walk below)            173698.3 us
 *   per-edge fold            [CTL]     336675.0     1.94x WORSE
 *   per-distinct-endpoint fold         186070.9     1.07x WORSE   <- this idea ALONE loses
 *   the same + universal-label test     59851.6     2.90x BETTER
 * ```
 *
 * Folding per endpoint only pays once the start label costs nothing to test. Without that, proving
 * "x has a qualifying in-edge" resolves `e.from` per in-edge and gives back more than the
 * multiplicity saved. When the label is carried by EVERY live node, a non-empty bucket IS the
 * proof, so nothing is resolved — `vacuousLabel`, exported for this since item 167, and the same
 * test native's `for_each_typed_out` makes. A detector built from the first half alone would have
 * shipped 1.07x slower while answering correctly, which no correctness test can see.
 *
 * WHY THE CHECK IS AT RUN TIME. Vacuity is a property of the GRAPH, not the query, so it cannot be
 * decided when the shape is compiled. A `null` return declines to the walk below, which is why
 * this is a branch INSIDE that closure and not a new rung: `clauses.ts` would fall past the whole
 * rung instead of to its walk, and the ladder's own notes price an extra branch ahead of a hot
 * dispatch at 1.12x (items 418, 469). The branch added here is one closure-captured `undefined`
 * test per QUERY, not per row.
 */
export const primedEndpointExtremum = (
  m: Clause,
  accs: readonly FoldAcc[],
  args: readonly { readonly expr: Expr; readonly fn: CompiledExpr }[],
  allExtrema: boolean,
): RowsFn | null => {
  // Every accumulator an extremum, and one argument closure per accumulator — which holds only
  // because `allExtrema` excludes the `rows` arm, the one acc kind that projects no column.
  if (!allExtrema || accs.length === 0 || accs.length !== args.length) {
    return null;
  }

  if (m.kind !== 'match' || m.where !== undefined || m.patterns.length !== 1) {
    return null;
  }

  const [pattern] = m.patterns;

  if (pattern.pathVar !== undefined || pattern.segments.length !== 1) {
    return null;
  }

  const { start } = pattern;
  const [seg] = pattern.segments;
  const { rel, node: far } = seg;

  // An inline property or a `WHERE` on either end would have to be applied per ROW to be the
  // general path's answer; an edge variable could be read by the projection. All decline.
  if (!plainNode(start) || !plainNode(far) || !plainRel(rel) || rel.variable !== undefined) {
    return null;
  }

  const farVar = far.variable;

  if (farVar === undefined) {
    return null;
  }

  const types = relTypeNames(rel.label);

  if (types === null) {
    return null;
  }

  // EVERY argument must read the far endpoint and NOTHING else — native's `refs_only_slot(e, 1)`.
  // An argument reading `a` would need the start vertex, which this walk never binds, and a
  // constant one is refused rather than special-cased.
  for (const a of args) {
    const free = freePredicateVars(a.expr);

    if (free.size !== 1 || !free.has(farVar)) {
      return null;
    }
  }

  const startLabel = start.label;
  const farLabel = far.label;
  const outward = rel.direction === 'out';
  // UNDIRECTED NEEDS NO SELF-LOOP CORRECTION HERE, which is why it is admitted (item 1248)
  // after item 1246 declined it for lacking one. The counting paths need the arithmetic items
  // 480-483 built because a loop sits in BOTH adjacency maps and would be counted twice. This
  // fold asks only "is x reached at all" — a BOOLEAN — and then folds x's value ONCE. A loop
  // makes the answer true via either bucket, and `min`/`max` do not care how many times a value
  // would have arrived. So `-[:T]-` is the union of the two buckets and nothing is subtracted.
  const bothDirections = rel.direction === 'both';
  // ONE plain typed hop in one direction is a one-level chain (item 2799), and `levelWalk` answers
  // "which far vertices does a qualifying start reach" over the cached CSR with dense arrays: it
  // applies the start label exactly (no vacuity needed) and the far label too. Item 2402 found this
  // fold's whole cost in the per-vertex reach test below — a string-keyed `Map.get(x.id)` into a
  // 200,000-entry index plus a nested type lookup — and raised the degree gate to 6 to route AROUND
  // it, which sent a `min, max` pair at degree 5 to the per-edge walk (84 ms, 30% of it comparing
  // strings twice an edge) while a single `max` took this same level walk at 11.8.
  const shape = bothDirections ? null : chainShapeOf(m, 1);
  const level = shape?.levels.length === 1 ? shape : null;

  if (level !== null) {
    return (graph, params) => {
      const { u, order } = levelWalk(graph, level.levels, level.startLabel);
      const binding = new Map<string, unknown>();
      const env = { binding, params, graph };
      const state: unknown[] = accs.map((a) => (a.kind === 'fold' ? a.fold.init() : undefined));

      for (let v = 0; v < order.length; v += 1) {
        if (u[v] === 0) {
          continue;
        }

        binding.set(farVar, order[v]);

        for (let i = 0; i < accs.length; i += 1) {
          const a = accs[i];

          if (a.kind !== 'fold') {
            continue;
          }

          const value = args[i].fn(env);

          if (isNullish(value)) {
            continue;
          }

          state[i] = a.fold.step(state[i], value);
        }
      }

      const out: Row = {};

      for (let i = 0; i < accs.length; i += 1) {
        const a = accs[i];

        if (a.kind === 'fold') {
          out[a.out] = a.fold.finish(state[i]);
        }
      }

      return [out];
    };
  }

  return (graph, params) => {
    // THE RUN-TIME ADMISSION. A start label no vertex fails costs nothing to drop; any other
    // declines to the row walk, which item 1245 measured as the better plan there.
    if (startLabel !== undefined && !vacuousLabel(graph, startLabel)) {
      return null;
    }

    // THE SECOND RUN-TIME ADMISSION (item 1345), and it is a property of the GRAPH for the same
    // reason vacuity is. This fold costs O(candidate endpoints) and the row walk it replaces costs
    // O(rows) = O(edges), so the fold wins only where there is multiplicity to collapse. Item
    // 1344 measured the crossover at an average degree of TWO.
    if (!endpointFoldBeatsRowWalk(graph.edgeCount, graph.vertexCount)) {
      return null;
    }

    const binding = new Map<string, unknown>();
    const env = { binding, params, graph };
    const state: unknown[] = accs.map((a) => (a.kind === 'fold' ? a.fold.init() : undefined));
    // An undirected hop reads BOTH; a directed one reads the side the far endpoint is on.
    const index = outward ? graph.edgesToByLabel : graph.edgesFromByLabel;
    const opposite = outward ? graph.edgesFromByLabel : graph.edgesToByLabel;
    const other = bothDirections ? opposite : undefined;

    // `candidateVertexSource` seeds from the far label's own index when it can and falls back to
    // every vertex for a compound expression, which is why the recheck below still runs.
    for (const x of candidateVertexSource(graph, farLabel)) {
      if (farLabel !== undefined && !matchesLabel(x, farLabel)) {
        continue;
      }

      // Does x carry at least ONE edge of a wanted type on the relevant side? With the start
      // label vacuous that is the whole of the pattern's reachability test, and a bucket SIZE
      // answers it without touching an edge.
      const byType = index.get(x.id);
      let reached = byType !== undefined && hasAnyOfTypes(byType, types);

      if (!reached && other !== undefined) {
        const alt = other.get(x.id);

        reached = alt !== undefined && hasAnyOfTypes(alt, types);
      }

      if (!reached) {
        continue;
      }

      binding.set(farVar, x);

      // An INDEX loop, not `accs.entries()` — item 469 measured that iterator's per-accumulator
      // tuple at 40-55% of a multi-aggregate scan.
      for (let i = 0; i < accs.length; i += 1) {
        const a = accs[i];

        if (a.kind !== 'fold') {
          continue;
        }

        const v = args[i].fn(env);

        if (isNullish(v)) {
          continue;
        }

        state[i] = a.fold.step(state[i], v);
      }
    }

    const out: Row = {};

    for (let i = 0; i < accs.length; i += 1) {
      const a = accs[i];

      // `finish` over an UNTOUCHED accumulator is what gives a hop matching nothing its one row
      // of nulls, which is the general path's answer too.
      if (a.kind === 'fold') {
        out[a.out] = a.fold.finish(state[i]);
      }
    }

    return [out];
  };
};

/**
 * Wrap a per-ROW walk so the per-ENDPOINT fold is consulted first, for the SINGLE-aggregate rung
 * (item 1247).
 *
 * A FUNCTION RATHER THAN FOUR LINES AT THE CALL SITE, because `detectHopAggregate` is already
 * at the complexity cap and this pushed it to 37 of 35. That cap has been right here before — the
 * file records `hopAccFor` being extracted for the same reason — so the branching lives here and
 * the detector gains one call.
 *
 * A declining shape gets `walkRows` ITSELF, not a wrapper: item 1246 measured a wrapper costing an
 * unreachable shape 1.06x with disjoint ranges.
 */
export const withPrimedEndpointExtremum = (
  walkRows: RowsFn,
  m: Clause,
  out: string,
  fold: AggFold | undefined,
  // The expression AND its compiled closure as ONE parameter, which is also the shape
  // `primedEndpointExtremum` takes: proving the argument reads only the far endpoint needs the
  // expression, and the walk needs the closure.
  arg: { readonly expr: Expr; readonly fn: CompiledExpr },
  isExtremum: boolean,
): RowsFn => {
  const primed =
    fold === undefined
      ? null
      : primedEndpointExtremum(m, [{ kind: 'fold', out, fold }], [arg], isExtremum);

  if (primed === null) {
    return walkRows;
  }

  return (graph, params) => primed(graph, params) ?? walkRows(graph, params);
};

/** Does `byType` hold any edge of `types` (any type when `undefined`)? A SIZE read, no edge touched. */
const hasAnyOfTypes = (
  byType: Map<string, Set<Edge>>,
  types: readonly string[] | undefined,
): boolean => {
  if (types === undefined) {
    for (const set of byType.values()) {
      if (set.size > 0) {
        return true;
      }
    }

    return false;
  }

  for (const t of types) {
    if ((byType.get(t)?.size ?? 0) > 0) {
      return true;
    }
  }

  return false;
};
