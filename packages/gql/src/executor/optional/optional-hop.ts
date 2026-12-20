/**
 * THE OPTIONAL-HOP COUNT RUNG: `OPTIONAL MATCH (a)-[:T]->(b) RETURN count(*)`.
 *
 * AN OPTIONAL HOP COUNTS DIFFERENTLY FROM A PLAIN ONE, AND THAT IS THE WHOLE RUNG. A plain hop
 * drops a row whose pattern finds nothing; an OPTIONAL one KEEPS it with the far side null-filled.
 * So the count is not the edge count — it is the edge count plus one for every start vertex with no
 * qualifying edge. A rung that reused the plain-hop closed form would under-count by exactly the
 * number of unmatched starts, and over a graph where most vertices have no edge of the type that is
 * most of the answer.
 *
 * It began as a module of ONE symbol — unusual here and deliberate: no private machinery and no
 * family to join, the node-scan, grouped-hop, reachability and for-unwind families each having their
 * own. (The alternative was pairing it with `detectCountShortcut` on the strength of both having
 * "count" in the name, which is the kind of grab-bag this split exists to undo.) **It is TWO symbols
 * now** — `detectOptionalGroupedHopCount` joined it, with three private helpers — and the reason it
 * belongs here is the one above: the OPTIONAL `max(1, degree)` arithmetic is what both rungs are.
 * `optional-hop-count-shape.test.ts` covers both (item 2622).
 */

import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause, Expr, LabelExpr, Projection } from '../../ast.js';
import { matchesLabel } from '../../graph-queries.js';
import { edgesOfTypes, relTypeNames } from '../adjacency.js';
import { chainShapeOf, levelWalk } from '../aggregate/chain-fold-levels.js';
import type { CClause, CNode, Params, Row } from '../core.js';
import { compileExpr, compilePredicate } from '../core.js';
import { csrIfWarm, csrStartDegree } from '../csr-cache.js';
import { freePredicateVars } from '../expr-analysis.js';
import { plainNode, plainRel, sideOfVertex, sideOfVertexGated } from '../hop-sides.js';
import { vacuousLabel } from '../labels.js';
import { seekedSeeds } from '../matching.js';
import { predicateCannotRaise } from '../predicate-raise.js';
import { envFor } from '../predicates.js';
import { inlineHolds, inlinePredOf, predFor } from '../routes/inline-gate.js';
import { valueKey } from '../rows.js';
import { asTruth } from '../scalars.js';
import { anchorFilterGate, countStarColumn, pageOneRow } from '../shortcuts.js';

export const detectOptionalHopCount = (
  clauses: readonly Clause[],
): ((graph: Graph, params: Params) => Row[]) | null => {
  if (clauses.length !== 3) {
    return null;
  }

  const [m, om, ret] = clauses;

  if (
    m.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    om.kind !== 'match' ||
    !om.optional ||
    om.where !== undefined ||
    om.patterns.length !== 1 ||
    ret.kind !== 'return'
  ) {
    return null;
  }

  const [anchor] = m.patterns;
  const v = anchor.start.variable;

  if (anchor.segments.length !== 0 || anchor.pathVar !== undefined || v === undefined) {
    return null;
  }

  // A FILTERED anchor (item 559). The rung's arithmetic is Σ max(1, degree) over the anchors, so a
  // filter changes WHICH anchors are summed and nothing else — `sideOfVertex` below is untouched.
  // Refusing one cost 191.69 ms against the unfiltered 8.12 at 200,000 vertices, and the INLINE
  // property spelling 391.04, which `plainNode` was refusing on top. All three spellings go
  // through `anchorFilterGate`; `plainNode` is deliberately NOT asked of the anchor any more,
  // since it refuses exactly the inline forms this rung now takes.
  const anchorGate = anchorFilterGate(anchor.start, m.where, v);

  if (anchorGate === null) {
    return null;
  }

  const { label } = anchor.start;

  if (label !== undefined && label.kind !== 'label') {
    return null; // a compound label expression is not a bucket
  }

  const [hop] = om.patterns;

  /*
   * THE OPTIONAL PATTERN'S ANCHOR MUST BE A BARE RE-REFERENCE (item 2787). A label, inline properties or an
   * inline WHERE on it (`OPTIONAL MATCH (a:Q)-[:E]->(b)`) is a CONDITION on the optional match, and this walk
   * did not apply it: at 6 anchors (3 of them `Q`) the grouped rung answered 6 / 6 where the general path
   * answers 3 / 6. Native REFUSES the re-label outright, and the TS engine's own paths disagree on it (rows
   * 12, `sum(1)` 6, grouped 9 — registered as an open divergence), so this walk declines rather than pick a
   * reading.
   */
  if (
    hop.pathVar !== undefined ||
    hop.segments.length !== 1 ||
    hop.start.variable !== v ||
    hop.start.label !== undefined ||
    !plainNode(hop.start)
  ) {
    return null;
  }

  const [seg] = hop.segments;
  const { rel, node } = seg;
  // Item 3397: `MATCH (a:Q WHERE a.k < 50) OPTIONAL MATCH (a)-[:E]->(b WHERE b.k = 3) RETURN count(*)` read 111 ms
  // (200,000 vertices / fanout 8) against `count(b)`'s 15: an anchor with no PASSING neighbour still keeps its one
  // null-filled row, so the count is Σ max(1, passing neighbours) — this rung's arithmetic with a gated degree.
  const farPred = plainNode(node) ? undefined : inlinePredOf(node);

  if (
    !plainRel(rel) ||
    rel.variable !== undefined ||
    rel.direction === 'both' ||
    /*
     * `plainNode` ALREADY COVERS THE PROPERTIES, and a second operand repeating its
     * properties half stood here until item 2392: `plainNode` is
     * `(properties?.length ?? 0) === 0 && where === undefined`, so
     * `node.properties.length > 0` could never decide anything this call had not already
     * decided. Dead, not merely redundant — removing it cannot change a route.
     */
    // Item 3397: the far node's inline map / inline `WHERE` is the optional pattern's own condition, a per-neighbour
    // gate (`inlinePredOf`, which refuses a correlated predicate); only a node `inlinePredOf` cannot compile declines.
    farPred === null
  ) {
    return null;
  }

  const types = relTypeNames(rel.label);

  if (types === null) {
    return null;
  }

  const column = countStarColumn(ret.projection);

  if (column === null) {
    return null;
  }

  const proj = ret.projection;
  const out = rel.direction === 'out';
  const far = node.label;
  const name = label?.name;
  const one = (graph: Graph, params: Params): Row => {
    /*
     * ITEM-2146-CLOSED-FORM: the whole count from THREE O(1) READS, no walk at all.
     *
     * THE ARITHMETIC. Each anchor contributes `max(1, degree)` (item 2123), and
     * `Σ max(1, d) = Σ d + |{anchors with d = 0}|`. The first term is every qualifying edge; the second
     * is the anchors that have none:
     *
     * ```text
     *     count = |edges of the type| + (|anchors| - |anchors having ≥1 such edge|)
     * ```
     *
     * Verified against the walk on the bench fixture: 300,000 + (200,000 - 100,000) = **400,000**, which
     * is exactly what the per-anchor walk answers.
     *
     * **EVERY TERM IS EXACT ONLY UNDER THE FOUR CONDITIONS BELOW, and each one is load-bearing:**
     *
     * - **a VACUOUS or absent anchor label**, so `|anchors|` is `vertexCount` and every edge of the type
     *   leaves an anchor. A selective label would need the edges FROM that label's vertices, which is not
     *   a counter;
     * - **no anchor `WHERE`** (`anchorGate`), for the same reason;
     * - **no FAR label** — "qualifying" would then depend on the far END, which no counter knows;
     * - **exactly ONE edge label in the whole graph**, checked per CALL because a write can add a second
     *   one to a graph this closure was compiled against.
     *
     * **THE `withEdge` TERM WAS `edgesFromByLabel.size` AND THAT WAS A WRONG ANSWER (item 2162).**
     * That index keeps a vertex's ENTRY after its last edge is removed — only the per-TYPE bucket inside
     * is deleted — so `.size` counts vertices that no longer have any out-edge and the unmatched set was
     * UNDER-counted. Three vertices and one edge, then `removeEdge`, answered **2 where 3 is right**, and
     * both the closed form and the general path were wrong because the general path's own counter read the
     * same `.size`. Found while probing `edgesFromByLabel` for a DIFFERENT feature (the `EXISTS` closed
     * form), not by any test — the mutation round at item 2146 asked whether a removed edge is reflected,
     * and it is, as long as some OTHER edge survives on that vertex.
     *
     * `verticesHavingType` walks the index and tests `has(type)`, which IS accurate after a removal.
     * That turns an O(1) read into O(entries-with-any-edge) — still far below the whole-vertex walk it
     * replaces, and the row's measurement after the fix is recorded at item 2162.
     */
    if (farPred === undefined && closedFormFits(graph, anchorGate, far, types, name)) {
      const [type] = types as string[];
      const withEdge = verticesHavingType(
        out ? graph.edgesFromByLabel : graph.edgesToByLabel,
        type,
      );

      return {
        [column]: (graph.edgesByLabel.get(type)?.size ?? 0) + (graph.vertexCount - withEdge),
      };
    }

    const vertices: Iterable<Vertex> =
      name === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(name) ?? []);
    // ONE binding map for the whole scan, rewritten per anchor — the general path's cost is a
    // fresh `Map` per row, which is what this rung exists to avoid.
    const binding = new Map<string, unknown>();
    const farBinding = new Map<string, unknown>();
    let total = 0;

    for (const vertex of vertices) {
      if (anchorGate !== undefined && !anchorGate(vertex, binding, params, graph)) {
        continue;
      }

      // The FLOOR is the whole difference from the plain hop count: an anchor with no
      // matching neighbour still contributes its one null-filled row.
      const d =
        farPred === undefined
          ? sideOfVertex(vertex, out, types, far)
          : sideOfVertexGated(vertex, out, types, far, (n) =>
              inlineHolds(farPred, n, farBinding, params, graph),
            );

      total += d === 0 ? 1 : d;
    }

    return { [column]: total };
  };

  if (proj.skip === undefined && proj.limit === undefined) {
    return (graph, params) => [one(graph, params)];
  }

  return (graph, params) =>
    pageOneRow(() => one(graph, params), graph, params, proj.skip, proj.limit);
};

/**
 * May the OPTIONAL hop count be answered from counters alone (item 2146)?
 *
 * Each condition makes one term of `|edges| + (|anchors| - |anchors with an edge|)` exact; see the note
 * at the call site for the arithmetic and the measured prices.
 *
 * `edgesByLabel.size === 1` is the subtle one: `edgesFromByLabel` is keyed by VERTEX and its `.size` is
 * "vertices with ANY out-edge". That equals "vertices with an edge of OUR type" only when the graph holds
 * exactly one edge label. Checked per CALL, not per compile, because a write can add a second label to
 * a graph this closure was compiled against.
 */
/**
 * How many vertices have at least one edge of `type` on the index's side.
 *
 * **NOT `index.size`, AND THAT DISTINCTION IS A WRONG ANSWER (item 2162).** The index is
 * `Map<vertexId, Map<label, Set<Edge>>>` and a vertex's OUTER entry survives the removal of its last
 * edge — only the inner per-type bucket is deleted. Measured directly: after `removeEdge` the entry reads
 * `entry=yes, hasT=false`, so `.size` counts a vertex with no edges at all while `has(type)` does not.
 *
 * O(entries having ANY edge on that side), which is already far smaller than the vertex count on a
 * sparse graph — and much smaller than the per-anchor walk this closed form exists to avoid.
 */
const verticesHavingType = (index: Map<string, Map<string, Set<Edge>>>, type: string): number => {
  let n = 0;

  for (const byType of index.values()) {
    if (byType.has(type)) {
      n += 1;
    }
  }

  return n;
};

const closedFormFits = (
  graph: Graph,
  /* Only tested for presence, so the gate's own type need not be imported here. */
  anchorGate: unknown,
  far: unknown,
  types: string[] | undefined,
  name: string | undefined,
): boolean =>
  anchorGate === undefined &&
  far === undefined &&
  types?.length === 1 &&
  graph.edgesByLabel.size === 1 &&
  graph.edgesByLabel.has(types[0]) &&
  // A vacuous (or absent) anchor label: every vertex is an anchor, so `vertexCount` is `|anchors|`.
  (name === undefined || graph.verticesByLabel.get(name)?.size === graph.vertexCount);

/**
 * THE GROUPED OPTIONAL-HOP COUNT: `MATCH (a:L) OPTIONAL MATCH (a)-[:T]->(b) RETURN a.k, count(*)`.
 *
 * **THE PAIR HAD NO RUNG THOUGH EACH HALF DID, AND THAT COST 18x.** `detectOptionalHopCount` above
 * answers the UNGROUPED form and `detectGroupedHopCount` the NON-OPTIONAL grouped one; the combination
 * fell to the general path — one binding and one row per edge, then grouping. Measured at 200,000
 * vertices / 600,000 edges, 97 groups out:
 *
 * ```text
 *     OPTIONAL alone (plain count)      8.6 ms     <- the rung above
 *     grouping alone (MATCH + group)   20.7        <- `detectGroupedHopCount`
 *     OPTIONAL + grouping             378.3        <- 18.3x the grouped MATCH, 44x the OPTIONAL count
 *     OPTIONAL rows (the walk)        129.7        <- so the grouped form cost 2.9x the walk itself
 * ```
 *
 * IT IS THE RUNG ABOVE's ARITHMETIC, PER GROUP. That one sums `max(1, degree)` over the anchors; this
 * one adds each anchor's `max(1, degree)` to the group its key names. The `max(1, …)` is the whole
 * difference from the plain grouped count — an anchor with no qualifying edge still contributes its one
 * null-filled row, and to its OWN group. Verified against the general path: three anchors with degrees
 * 2, 1 and 0 over two groups answer `{g:0,c:3}, {g:1,c:2}` where the non-OPTIONAL twin answers 2 and 1.
 *
 * **THE KEY MUST READ ONLY THE ANCHOR.** Grouping happens per anchor vertex in one pass, so a key over
 * the FAR end would need the edges — that is `detectGroupedHopCount`'s far-keyed walk and a different
 * shape. A key reading anything else is refused rather than guessed at.
 *
 * `count(b)` excludes the null row (verified — 2 and 1 where `count(*)` gives 3 and 2). This comment
 * used to conclude it was "the plain grouped count's arithmetic and belongs to that rung" — but the
 * plain grouped count DROPS an anchor with no qualifying edge, where the OPTIONAL form keeps its group at
 * `count(b) = 0`. So `count(b)` had no rung at all and fell to the general path: 56 ms against 1.26 for
 * `count(*)` at 20,000 x 6 (item 2785). It is this rung with `d` in place of `max(1, d)`, and the
 * null-filled row still opening its group at 0. `count(b)` of the FAR variable only — `count(b.k)` would
 * also skip a NULL property, which the degree does not see.
 */
/**
 * Item 2993: the edge test of an OPTIONAL hop's clause `WHERE` that reads ONLY the relationship variable: `undefined`
 * for no `WHERE` and no relationship variable, `null` (decline) for anything else.
 */
export const optionalEdgeFilterOf = (
  where: Expr | undefined,
  relVar: string | undefined,
  ends: readonly (string | undefined)[],
): EdgeTest | undefined | null => {
  if (where === undefined && relVar === undefined) {
    return undefined;
  }

  if (where === undefined || relVar === undefined || ends.includes(relVar)) {
    return null;
  }

  const reads = freePredicateVars(where);

  if (reads.size !== 1 || !reads.has(relVar)) {
    return null;
  }

  // Item 3420: a WHERE that cannot raise is tested through its LIFTED predicate (item 3404's form, read off the edge),
  // not the compiled expression with the relationship bound and an env object per edge. A raising one keeps the
  // compiled test: the lifted form checks its equality conjuncts first, which could skip a raise the AND would hit.
  if (predicateCannotRaise(where)) {
    const lifted = predFor(compilePredicate(undefined, where, relVar), relVar, true);

    return (edge, binding, params, graph) => inlineHolds(lifted, edge, binding, params, graph);
  }

  const test = compileExpr(where);

  return (edge, binding, params, graph) => {
    binding.set(relVar, edge);

    // Item 3543: one env per binding (item 3528's `envFor`), not a literal per edge: 600k objects at 600k edges.
    return asTruth(test(envFor(binding, params, graph))) === true;
  };
};

type EdgeTest = (
  edge: Edge,
  binding: Map<string, unknown>,
  params: Params,
  graph: Graph,
) => boolean;

/** The per-edge test bound to one scan's binding map; every edge passes without a filter. */
const edgePredicate = (
  edgeOk: EdgeTest | undefined,
  binding: Map<string, unknown>,
  params: Params,
  graph: Graph,
): ((edge: Edge) => boolean) =>
  edgeOk === undefined ? () => true : (edge) => edgeOk(edge, binding, params, graph);

/** A start's edges of the hop's types whose far end fits `far` and which pass `ok`. */
const passingEdges = (
  vertex: Vertex,
  out: boolean,
  types: string[] | undefined,
  far: LabelExpr | undefined,
  ok: (edge: Edge) => boolean,
): number => {
  let d = 0;

  for (const edge of edgesOfTypes(out ? vertex.adjFrom : vertex.adjTo, types)) {
    if ((far === undefined || matchesLabel(out ? edge.to : edge.from, far)) && ok(edge)) {
      d += 1;
    }
  }

  return d;
};

export const detectOptionalGroupedHopCount = (
  clauses: readonly Clause[],
  compiled: readonly CClause[] = [],
): ((graph: Graph, params: Params) => Row[]) | null => {
  if (clauses.length !== 3) {
    return null;
  }

  const [m, om, ret] = clauses;

  /*
   * `!om.optional` IS CONDITIONALLY REDUNDANT AND KEPT (item 2470). A flip sweep moved no verdict
   * when it was dropped: a second NON-optional match makes this a two-hop chain, which the pattern
   * and anchor checks below refuse anyway. It stays because it is the only statement that this
   * detector's SECOND clause must be the optional one — the rewrite below counts a MISS as zero, a
   * reading that is simply wrong for a required match, so a future relaxation of the shape checks
   * must not silently inherit it.
   */
  if (
    m.kind !== 'match' ||
    m.optional ||
    m.patterns.length !== 1 ||
    om.kind !== 'match' ||
    !om.optional ||
    om.patterns.length !== 1 ||
    ret.kind !== 'return'
  ) {
    return null;
  }

  const [anchor] = m.patterns;
  /*
   * THE ANCHOR MAY END A CHAIN (item 2788): `MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(z) RETURN x.k,
   * count(z)`. Every walk of the chain that ends at `x` is one incoming row for `x`, and each of them sees the
   * same optional hop from `x` — so `x` contributes its per-anchor amount ONCE PER WALK: weighted by `levelWalk`'s
   * multiplicity (label-satisfying walks ending there, every label applied, WALK semantics as that module
   * records). A single-node anchor is weight 1, the rung as it was. `chainShapeOf` refuses a carried WHERE, so a
   * chain anchor has no gate. Measured 288 ms on two hops at 20,000 x 6 before.
   */
  const chain = anchor.segments.length > 0 ? chainShapeOf(m, 1) : null;

  if (anchor.segments.length > 0 && chain === null) {
    return null;
  }

  const v =
    chain === null
      ? anchor.start.variable
      : anchor.segments[anchor.segments.length - 1].node.variable;

  if (anchor.pathVar !== undefined || v === undefined) {
    return null;
  }

  const anchorGate = chain === null ? anchorFilterGate(anchor.start, m.where, v) : undefined;

  if (anchorGate === null) {
    return null;
  }

  const label = chain === null ? anchor.start.label : undefined;

  if (label !== undefined && label.kind !== 'label') {
    return null;
  }

  const [hop] = om.patterns;

  /*
   * THE OPTIONAL PATTERN'S ANCHOR MUST BE A BARE RE-REFERENCE (item 2787). A label, inline properties or an
   * inline WHERE on it (`OPTIONAL MATCH (a:Q)-[:E]->(b)`) is a CONDITION on the optional match, and this walk
   * did not apply it: at 6 anchors (3 of them `Q`) the grouped rung answered 6 / 6 where the general path
   * answers 3 / 6. Native REFUSES the re-label outright, and the TS engine's own paths disagree on it (rows
   * 12, `sum(1)` 6, grouped 9 — registered as an open divergence), so this walk declines rather than pick a
   * reading.
   */
  if (
    hop.pathVar !== undefined ||
    hop.segments.length !== 1 ||
    hop.start.variable !== v ||
    hop.start.label !== undefined ||
    !plainNode(hop.start)
  ) {
    return null;
  }

  const [seg] = hop.segments;
  const { rel, node } = seg;

  if (
    !plainRel(rel) ||
    rel.direction === 'both' ||
    /*
     * `plainNode` ALREADY COVERS THE PROPERTIES, and a second operand repeating its
     * properties half stood here until item 2392: `plainNode` is
     * `(properties?.length ?? 0) === 0 && where === undefined`, so
     * `node.properties.length > 0` could never decide anything this call had not already
     * decided. Dead, not merely redundant — removing it cannot change a route.
     */
    !plainNode(node)
  ) {
    return null;
  }

  const types = relTypeNames(rel.label);

  if (types === null) {
    return null;
  }

  // Item 2993: an OPTIONAL clause `WHERE` reading ONLY its relationship variable filters that hop's edges, and a
  // start whose every edge fails keeps its one null-padded row: the same rule as having none. Anything else declines,
  // and so does a relationship variable without such a `WHERE` (nothing else may read it) or named like an end.
  const edgeOk = optionalEdgeFilterOf(om.where, rel.variable, [v, node.variable]);

  if (edgeOk === null) {
    return null;
  }

  const picked = hopKeyedCountStar(ret.projection, v, node.variable);

  if (picked === null) {
    return null;
  }

  const { keyCol, countCol, keyProp, onFar, countsFar } = picked;
  const out = rel.direction === 'out';
  const far = node.label;
  const name = label?.name;
  // The compiled anchor, for item 2827's seek — only when an anchor filter exists to seek on.
  const seedNode = compiledAnchor(compiled, chain === null, anchorGate);

  return (graph: Graph, params: Params): Row[] => {
    // Item 2788: a chain anchor walks `levelWalk`'s ordering with its multiplicities; a single node walks its
    // label bucket at weight 1.
    const walk = chain === null ? null : levelWalk(graph, chain.levels, chain.startLabel);
    const { vertices, seeded } = anchorSource(graph, params, { walk, seedNode, name });

    // EVERY vertex an anchor, keyed on the far end (item 2807): the answer is each far vertex's IN-degree in
    // its own group, plus one NULL row per anchor with no qualifying edge — read from the CSR, O(V), instead
    // of walking each anchor's edges through the adjacency getter and a generator and reading the far
    // property once per EDGE. `edgesOfTypes` and the CSR both yield a multi-typed edge ONCE, so the two
    // agree on every graph.
    if (
      onFar &&
      walk === null &&
      anchorGate === undefined &&
      far === undefined &&
      // Item 2993: the CSR route reads in-degrees and cannot apply an edge filter. Caught by the rung's tests:
      // it fired once a vacuous anchor label and a warm CSR met, and answered the UNFILTERED counts.
      edgeOk === undefined &&
      (label === undefined || vacuousLabel(graph, label))
    ) {
      const rows = farKeyedFromCsr(graph, {
        out,
        types,
        keyProp,
        countsFar,
        keyCol,
        countCol,
        countFirst: picked.countFirst,
      });

      if (rows !== null) {
        return rows;
      }
    }

    // START-KEYED, no chain and no far label (item 2813): the anchor's degree from the CSR when warm, instead of
    // its adjacency box (`bucketSize` + the `adjFrom` getter were 37% of the profile). `csrDegree` declines where
    // a multi-typed edge could make it differ from `sideOfVertex`.
    // Not for a SEEKED handful: the CSR's fixed per-query cost exceeds the box reads it saves (item 2818's lesson).
    // Item 3327: a far LABEL reads the CSR too, through a per-call far-label mask (`csrLabelledDegree`).
    const startDeg =
      !onFar && walk === null && !seeded && edgeOk === undefined
        ? csrStartDegree(graph, !out, types, far)
        : null;
    let at = -1;
    // ONE binding map for the whole scan, as the ungrouped rung does.
    const binding = new Map<string, unknown>();
    // Item 2993: the edge filter, and the degree it narrows; both identity-cheap without one.
    const edgePasses = edgePredicate(edgeOk, binding, params, graph);
    const degreeOf =
      edgeOk === undefined
        ? (vertex: Vertex): number => startDeg?.(vertex) ?? sideOfVertex(vertex, out, types, far)
        : (vertex: Vertex): number => passingEdges(vertex, out, types, far, edgePasses);
    /*
     * INSERTION-ORDERED, and the bucket holds the KEY VALUE as well as the tally: `valueKey` is not
     * reversible, so the representative has to be kept. That is `detectGroupedHopCount`'s own rule.
     */
    const groups = new Groups();

    for (const vertex of vertices) {
      at += 1;

      const w = walk === null ? 1 : walk.u[at];

      if (w === 0) {
        continue; // no walk of the chain ends here, so no incoming row
      }

      if (anchorGate !== undefined && !anchorGate(vertex, binding, params, graph)) {
        continue;
      }

      /*
       * **TWO WALKS, BECAUSE THE KEY'S END DECIDES THE SHAPE** — `detectGroupedHopCount`'s own rule,
       * and the OPTIONAL twin needs it for the same reason.
       *
       * START-KEYED: read the anchor's property ONCE and add its whole `max(1, degree)` to that group.
       * O(V), and the degree never has to be itemized.
       *
       * FAR-KEYED (item 2124): the anchor's group is not known in advance — each EDGE lands in the
       * group its own far endpoint names, and an anchor with NO qualifying edge contributes one row to
       * the NULL group (verified: `b.k` of a null `b` is NULL). O(V + E).
       *
       * AND A FAR VERTEX WHOSE KEY IS LEGITIMATELY NULL MERGES WITH THAT GROUP — verified against the
       * general path: two edges to null-keyed far ends plus three unmatched anchors answer ONE group of
       * five, not two groups. Keying both through `valueKey(… ?? null)` is what makes that automatic.
       */
      if (!onFar) {
        const d = degreeOf(vertex);
        // THE `max(1, …)`: an unmatched anchor still contributes its null-filled row, to ITS group. Under
        // `count(b)` (item 2785) that row's `b` is NULL and is not counted, so the anchor adds its degree —
        // possibly 0, which still OPENS its group, as the general path's null-filled row does.
        let add = d;

        if (!countsFar && d === 0) {
          add = 1;
        }

        groups.add(vertex.properties[keyProp] ?? null, add * w);

        continue;
      }

      // ITEM 2631: `matched` IS A BOOLEAN IN DISGUISE — its only reader is the `matched === 0`
      // below, so `matched += 2` is an EQUIVALENT mutant and fails zero of 5,791 rows. Nothing to
      // test; do not hunt a witness for it. (The sibling `bump` counts ARE real: forcing the matched
      // row to 2, or keying it on the anchor instead of the far end, each fail 5.)
      let matched = 0;

      for (const edge of edgesOfTypes(out ? vertex.adjFrom : vertex.adjTo, types)) {
        const other = out ? edge.to : edge.from;

        if (!edgePasses(edge)) {
          continue;
        }

        // The far label is tested here exactly as `sideOfVertex` tests it, so both walks agree on WHICH
        // edges qualify.
        // ITEM 2631: the `far !== undefined` half is a CALL-AVOIDING short-circuit, not a
        // semantic — `matchesLabel(v, undefined)` returns true, so dropping it is an EQUIVALENT
        // mutant (zero of 5,791 rows). Forcing the filter OFF entirely fails 1, which is the half
        // that carries meaning.
        if (far !== undefined && !matchesLabel(other, far)) {
          continue;
        }

        matched += 1;
        groups.add(other.properties[keyProp] ?? null, w);
      }

      if (matched === 0) {
        // THE NULL-FILLED ROW: `b` is null, so `b.k` is NULL and the row groups there. `count(b)` does not
        // count it (item 2785), but the row still opens the NULL group, at 0.
        groups.add(null, countsFar ? 0 : w);
      }
    }

    const rows: Row[] = [];

    for (const { key, n } of groups.order) {
      rows.push(keyedCountRow(picked, key, n));
    }

    return rows;
  };
};

/**
 * The compiled anchor node to seek on (item 2827): only for a plain anchor (no chain) that carries a filter, and only
 * from a one-pattern first clause; else `undefined`.
 */
const compiledAnchor = (
  compiled: readonly CClause[],
  plainAnchor: boolean,
  anchorGate: unknown,
): CNode | undefined => {
  const [cm] = compiled;

  if (
    !plainAnchor ||
    anchorGate === undefined ||
    cm?.kind !== 'match' ||
    cm.patterns.length !== 1
  ) {
    return undefined;
  }

  return cm.patterns[0].start;
};

/**
 * Which vertices the grouped OPTIONAL rung visits as anchors (item 2827). A chain walk's order when there is a chain;
 * an INDEX SEEK on the compiled anchor when its filter has one — the rung used to scan every vertex (or the label
 * bucket) and run the gate on each, 670 us for ONE seeked anchor at 50,000 vertices; the gate still runs per seed —
 * else the label bucket, else every vertex.
 */
const anchorSource = (
  graph: Graph,
  params: Params,
  a: {
    readonly walk: { readonly order: readonly Vertex[] } | null;
    readonly seedNode: CNode | undefined;
    readonly name: string | undefined;
  },
): { vertices: Iterable<Vertex>; seeded: boolean } => {
  const { walk, seedNode, name } = a;

  if (walk !== null) {
    return { vertices: walk.order, seeded: false };
  }

  const found =
    seedNode === undefined ? undefined : seekedSeeds(graph, seedNode, new Map(), params);

  if (found !== undefined) {
    return {
      vertices: name === undefined ? found : found.filter((x) => x.labelSet.has(name)),
      seeded: true,
    };
  }

  return {
    vertices:
      name === undefined ? graph.verticesById.values() : (graph.verticesByLabel.get(name) ?? []),
    seeded: false,
  };
};

/**
 * `detectOptionalGroupedHopCount`'s far-keyed answer from the CSR when every vertex is an anchor (item 2807), or
 * `null` while either table is cold and unasked-for. One pass over the shared vertex order reads both degrees.
 */
const farKeyedFromCsr = (
  graph: Graph,
  s: {
    readonly out: boolean;
    readonly types: string[] | undefined;
    readonly keyProp: string;
    readonly countsFar: boolean;
    readonly keyCol: string;
    readonly countCol: string;
    readonly countFirst: boolean;
  },
): Row[] | null => {
  // The far vertex's IN-edges for an outward hop, and the anchor's OUT-edges to find the unmatched.
  const into = csrIfWarm(graph, s.out, s.types);
  const from = into === null ? null : csrIfWarm(graph, !s.out, s.types);

  if (into === null || from === null) {
    return null;
  }

  const groups = new Groups();
  const { order } = into;
  let unmatched = 0;

  for (let v = 0; v < order.length; v += 1) {
    const d = into.off[v + 1] - into.off[v];

    if (d > 0) {
      groups.add(order[v].properties[s.keyProp] ?? null, d);
    }

    if (from.off[v + 1] === from.off[v]) {
      unmatched += 1;
    }
  }

  // THE NULL-FILLED ROWS, as the walk adds them: `count(b)` does not count them but they still OPEN the group.
  if (unmatched > 0) {
    groups.add(null, s.countsFar ? 0 : unmatched);
  }

  const rows: Row[] = [];

  for (const { key, n } of groups.order) {
    rows.push(keyedCountRow(s, key, n));
  }

  return rows;
};

/**
 * The rung's groups: INSERTION-ORDERED buckets, each holding the KEY VALUE as well as the tally (`valueKey` is not
 * reversible, so the representative has to be kept — `detectGroupedHopCount`'s own rule).
 *
 * A PRIMITIVE key (number, string, boolean, NULL) is looked up by the value itself (item 2789), not by building
 * its `valueKey` string per anchor: a `Map` compares by SameValueZero, which groups exactly as `valueKey` does for
 * primitives — `-0` with `0` (`valueKey` renders both `n0`), every NaN together (`#NaN`), and the types apart (`5`
 * and `'5'` are `n5` and `s5`). An object key (an element, a list, a temporal) still goes through `valueKey`, in a
 * separate map so a string key can never collide with an object's rendering, and one array keeps a single first-seen
 * order across both.
 */
class Groups {
  readonly order: { key: unknown; n: number }[] = [];
  private readonly byValue = new Map<unknown, { key: unknown; n: number }>();
  private readonly byKey = new Map<string, { key: unknown; n: number }>();

  add(key: unknown, n: number): void {
    const primitive = key === null || typeof key !== 'object';
    const seen = primitive ? this.byValue.get(key) : this.byKey.get(valueKey(key));

    if (seen !== undefined) {
      seen.n += n;

      return;
    }

    const bucket = { key, n };

    this.order.push(bucket);

    if (primitive) {
      this.byValue.set(key, bucket);
    } else {
      this.byKey.set(valueKey(key), bucket);
    }
  }
}

/**
 * `RETURN <a-or-b>.<k> AS g, count(*) AS c` — the two-item projection this rung answers, or `null`.
 *
 * EXACTLY TWO ITEMS, one a property of the ANCHOR and one a bare `count(*)`. `SKIP`/`LIMIT`/`ORDER
 * BY` are refused: the walk emits in group-insertion order, and a page or a sort would make that order
 * decide WHICH rows survive — the same reason items 2119/2120's gates refuse them.
 */
export const hopKeyedCountStar = (
  proj: Projection,
  anchorVar: string,
  farVar: string | undefined,
): {
  keyCol: string;
  countCol: string;
  keyProp: string;
  onFar: boolean;
  countsFar: boolean;
  countFirst: boolean;
} | null => {
  if (
    proj.items.length !== 2 ||
    proj.distinct ||
    proj.star ||
    (proj.orderBy?.length ?? 0) > 0 ||
    proj.skip !== undefined ||
    proj.limit !== undefined
  ) {
    return null;
  }

  /*
   * EITHER ORDER: `RETURN a.k, count(*)` and `RETURN count(*), a.k` are the same question, and
   * refusing the second would be an equivalent-spelling gap of exactly the kind this repo is organised
   * around. The property item is whichever one IS a property.
   */
  const [a, b] = proj.items;
  let keyItem;

  if (a.expr.kind === 'prop') {
    keyItem = a;
  } else if (b.expr.kind === 'prop') {
    keyItem = b;
  } else {
    return null;
  }

  const countItem = keyItem === a ? b : a;

  if (keyItem.alias === undefined || countItem.alias === undefined) {
    return null;
  }

  const key = keyItem.expr;

  if (key.kind !== 'prop' || typeof key.key !== 'string') {
    return null;
  }

  /*
   * THE KEY MUST NAME ONE END OF THIS HOP — the anchor or the far node — and nothing else.
   *
   * **BOTH CONDITIONS BELOW ARE UNREACHABLE TODAY, AND THEIR MUTANTS SURVIVE BECAUSE OF IT** — not
   * because the tests are weak. Item 2124 checked each candidate instead of asserting teeth it does not
   * have:
   *
   * - A key over the EDGE (`r.k`) needs a named relationship variable, which `rel.variable !== undefined`
   *   refuses ABOVE, before the projection is analyzed. Verified: the query answers correctly via the
   *   general path with the guard mutated away.
   * - A key over an UNBOUND variable (`c.k`) **throws** at validation (`variable \`c\` is not defined`),
   *   before any rung is consulted.
   * - `key.variable` is never `undefined` for a `prop` expression, so the `farVar !== undefined` arm
   *   cannot fire either; it exists so an anonymous far end can never match by comparing
   *   `undefined === undefined`.
   *
   * They stay because they are the gate's CONTRACT — the walk below reads one end or the other and has
   * no third behaviour — and because each costs one comparison per COMPILE, not per row. A reader who
   * mutates them and sees a survivor should read this comment rather than conclude the tests are blind.
   */
  const onFar = key.variable === farVar && farVar !== undefined;

  if (!onFar && key.variable !== anchorVar) {
    return null;
  }

  const c = countItem.expr;

  // A BARE `count(*)`, or (item 2785) `count(b)` of exactly the FAR variable — which excludes the null row,
  // and which the walk answers with the degree instead of `max(1, degree)`. Not DISTINCT, not an expression.
  if (c.kind !== 'func' || c.name !== 'count' || c.distinct) {
    return null;
  }

  const [arg] = c.args;
  const countsFar =
    !c.star &&
    c.args.length === 1 &&
    arg.kind === 'var' &&
    farVar !== undefined &&
    arg.name === farVar;

  if (!c.star && !countsFar) {
    return null;
  }

  return {
    keyCol: keyItem.alias,
    countCol: countItem.alias,
    keyProp: key.key,
    onFar,
    countsFar,
    countFirst: countItem === a,
  };
};

/**
 * One `{key, count}` row in the PROJECTION's column order (item 3285). Column order is observable, and these rungs
 * used to emit the key first whatever was written: `RETURN count(*) AS c, a.k AS k` answered `{k, c}` here and
 * `{c, k}` on the general path.
 */
export const keyedCountRow = (
  s: { readonly keyCol: string; readonly countCol: string; readonly countFirst: boolean },
  key: unknown,
  n: number,
): Row =>
  s.countFirst ? { [s.countCol]: n, [s.keyCol]: key } : { [s.keyCol]: key, [s.countCol]: n };
