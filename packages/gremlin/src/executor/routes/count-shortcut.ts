import type { Edge, Graph, Vertex } from '@lenke/core';

import type { ID, Plan, Predicate, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { matches, specializePredicate } from '../../predicates.js';
import { hasSomeKey } from '../all-pass.js';
import { hasAnyLabel } from '../label-any.js';
import { valueDedupeFilter } from '../runtime.js';
import { seedForStep, seekWorthTaking } from '../seek/index-seed.js';
import { asStringId } from '../sources.js';
import { seenBefore } from '../traverse/second-ask.js';

/**
 * `g.…count()` answered from the graph's counters instead of by enumerating.
 *
 * The GQL surface has had this family since audit items 95/99/112/114/125/129 —
 * `MATCH (n:Person) RETURN count(*)` is 0.0ms there. The Gremlin surface is a
 * separate TypeScript implementation and never got it, so the same question
 * spelled `g.V().hasLabel('Person').count()` enumerated 200,000 vertices and took
 * 57.5ms (audit item 130, which measured the surface for the first time).
 *
 * Deliberately NARROW. Every shape here is one the graph already keeps a counter
 * or a bucket for, so the shortcut is a read rather than a cheaper walk; anything
 * else returns `undefined` and runs normally. A shortcut that half-answers a shape
 * is a wrong answer, and these are the shapes whose answer is exactly a size.
 */
/**
 * Rewrite an eligible `repeat(<one hop>).times(k)` into its `k` chained hops, so every rung in
 * this file sees the shape it already understands (item 574).
 *
 * `repeat(out('T')).times(2)` IS `out('T').out('T')` — TinkerPop's `repeat` applies no edge or
 * vertex uniqueness, so the path count is the k-fold product. Both engines agree on that: at
 * 40,000 vertices of out-degree 3, `times(1)` is 120,000, `times(2)` is 360,000 and `times(3)`
 * is 1,080,000, which are exactly 3, 9 and 27 per start.
 *
 * Done as a PRE-PASS rather than a rung of its own, because then the one-hop rung answers
 * `times(1)` and the chain rung answers `times(2)` and up, with no new arm to keep in step.
 * Purely additive: every rung here declines a `repeat` step today, so nothing it already answers
 * can change.
 *
 * REFUSED, each for its own reason:
 *
 * - **`emit` / `emitBefore`** — the traverser is emitted at intermediate depths too, so the count
 *   is a SUM over depths rather than the k-fold product. A different arithmetic, not a chain.
 * - **`until` / `untilBefore`** — a per-traverser stop condition, so the depth is not `k`.
 * - **no `times`** — an uncapped repeat is bounded by an iteration cap, not by a hop count.
 * - **a body that is not exactly ONE `out`/`in` step** — anything else (a filter inside the body,
 *   `both`, a nested traversal) changes what each repetition does.
 * - **`times` above 16.** The chain's cost is fine (`O(k · E)`), but the multiplicity is a
 *   product: at out-degree 3, `3^16` is 43 million and exact in a float64, while `3^40` is past
 *   2^53 and would stop being. The engine's numeric model is float64, so the cap keeps this rung
 *   inside exact-integer range instead of silently rounding where the general path does not.
 */
/** Item 3370: the steps a `repeat` body may carry after its hop — vertex filters, which never raise. */
const VERTEX_FILTERS: ReadonlySet<string> = new Set(['has', 'hasKey', 'hasNot', 'hasLabel']);

export const expandRepeats = (mid: readonly Step[]): readonly Step[] | undefined => {
  let changed = false;
  const out: Step[] = [];

  for (const step of mid) {
    if (step.kind !== 'repeat') {
      out.push(step);
      continue;
    }

    const { body, times, emit, emitBefore, until } = step;

    if (
      times === undefined ||
      times < 1 ||
      times > 16 ||
      emit !== undefined ||
      emitBefore === true ||
      until !== undefined ||
      body.steps.length === 0
    ) {
      return undefined;
    }

    const [inner, ...gates] = body.steps;

    // Item 3370: the hop may be followed by VERTEX FILTERS (`has` / `hasKey` / `hasNot` / `hasLabel`): each is a
    // per-traverser test on the reached vertex, so `repeat(out().hasLabel(Q)).times(2)` IS
    // `out().hasLabel(Q).out().hasLabel(Q)`, exactly. `repeat(out().hasLabel(Q)).times(2).count()` ran the generic
    // `repeat` (800 ms at 200,000 vertices / fanout 8).
    if (
      (inner.kind !== 'out' && inner.kind !== 'in') ||
      !gates.every((g) => VERTEX_FILTERS.has(g.kind))
    ) {
      return undefined;
    }

    for (let i = 0; i < times; i += 1) {
      out.push(...body.steps);
    }

    changed = true;
  }

  return changed ? out : undefined;
};

export const countShortcut = (plan: Plan, graph: Graph): number | undefined => {
  const { steps } = plan;

  if (steps.length < 2) {
    return undefined;
  }

  const last = steps[steps.length - 1];

  // Only a GLOBAL count terminal. `count(local)` counts within each element of the
  // frontier, which is a different question entirely.
  if (last.kind !== 'count' || last.scope === 'local') {
    return undefined;
  }

  const [source, ...mid] = steps.slice(0, -1);

  if (source.kind !== 'V' && source.kind !== 'E') {
    return undefined;
  }

  // `V(id, …)` / `E(id, …)` ENUMERATE A GIVEN SET, which every rung below assumes they do not —
  // each one answers from a whole-graph bucket. Before item 1649 this was a flat decline, so one
  // vertex's out-degree went to the traverser pipeline: `V(id).out(T).count()` measured **584.4 ns
  // against an 18.3 ns closed form the graph already has** (`getVertexById` + `outDegree`), 31.9x,
  // on the commonest serving question there is. Its own rung answers it instead.
  if ((source.ids?.length ?? 0) > 0) {
    return idSeededCount(source, mid, graph);
  }

  // THE REPEAT PRE-PASS (item 574), before any rung looks at `mid`: an eligible
  // `repeat(<one hop>).times(k)` becomes its k chained hops, and the recursion then takes
  // whichever rung fits. One level only — the expansion contains no `repeat`.
  const expanded = expandRepeats(mid);

  if (expanded !== undefined) {
    return countShortcut(withSteps(plan, [source, ...expanded, last]), graph);
  }

  if (mid.length === 0) {
    return source.kind === 'V' ? graph.vertexCount : graph.edgeCount;
  }

  // `hasId` IS THE OTHER SPELLING OF THE SEEDED SOURCE, and it has to be answered here or the
  // two diverge. Before item 1649 both spellings walked and `V(ids)` was ~2x faster; teaching the
  // seeded source alone took it to **74.8 ns against `hasId`'s 1006-1170 — 13-16x**, which is the
  // defect class CLAUDE.md opens with (the right answer at 100-300x the cost). Handled BEFORE the
  // `V`-only check below, because the arithmetic is the same for an edge source.
  if (mid[0].kind === 'hasId' && mid.length <= 2) {
    if (mid.length === 1) {
      return distinctIdCount(mid[0].ids, source.kind, graph);
    }

    // `hasId` + ONE HOP, and it is here because leaving it out CREATED an equivalent-spelling
    // gap rather than merely leaving one. Teaching the bare count both spellings but the hop only
    // the seeded one took `V(ids).out(T).count()` vs `V().hasId(ids).out(T).count()` to **14.40x**
    // on the Gremlin spelling probe — worse than the ~2x it was before item 1649 touched anything.
    if (source.kind !== 'V' || !seedableHop(mid[1])) {
      return undefined;
    }

    return distinctIdDegreeSum(mid[0].ids, mid[1], graph);
  }

  if (source.kind !== 'V') {
    return undefined;
  }

  if (mid.length === 1) {
    return vertexStepCount(mid[0], graph);
  }

  // A CHAIN of vertex filters, which is the shape a redundant step produces. Tried before the
  // hop counts below and after the single-step arm, so neither changes.
  const chain = filterChainCount(mid, graph);

  if (chain !== undefined) {
    return chain;
  }

  // A START-FILTERED hop: the filters come BEFORE the hop, so the answer is the degree sum over
  // the starts that survive them.
  const started = startFilteredHopCount(mid, graph);

  if (started !== undefined) {
    return started;
  }

  // Filters on BOTH sides of ONE hop (item 932). Disjoint from its two siblings by construction —
  // `startFilteredHopCount` above requires the hop LAST and `filteredHopCount` below requires it
  // FIRST, while this one requires at least one step on each side — so the order among the three
  // cannot change which shapes they answer.
  const bothSides = bothFilteredHopCount(mid, graph);

  if (bothSides !== undefined) {
    return bothSides;
  }

  // A CHAIN of two or more hops (item 574). After the one-hop rung, so that one keeps every
  // shape it already answered.
  const chained = hopChainCount(mid, graph);

  if (chained !== undefined) {
    return chained;
  }

  /*
   * ITEM-2130-REVERSED-TRAIL: the same chain spelled with its filter at the FAR end.
   *
   * **WITHOUT THIS, ITEM 2130's OTHER HALF CREATES A 9.4x EQUIVALENT-SPELLING GAP** — the defect class
   * this repo is organised around. `hopChainShape` collects hops from the END backwards and takes what
   * precedes them as filters, so it sees `[out, out, has]` as zero hops and declines. Giving the LEADING
   * spelling the CSR route and not this one measured **13.31 ms against 125.52 for the identical answer**
   * (2,499,750). Nothing got slower; the gap alone is the bug.
   *
   * THE REWRITE IS A BIJECTION ON PATHS, not an approximation. The k-hop OUT-paths from any vertex
   * that END at a vertex passing P are in one-to-one correspondence with the k-hop IN-paths that START
   * at a P-passing vertex — reverse each path. A count is order-free, so the two are the same number.
   * Self-loops and parallel edges need no special case: reversal maps each walk to exactly one walk.
   *
   * `both` IS REFUSED by the hop scan below, and a LEADING filter makes it decline too (the scan
   * requires a hop at index 0, so `has(a).out.out.has(b)` yields no hops) — that shape would need both
   * ends filtered, which is not this rewrite.
   */
  const trailed = reversedTrailCount(mid, graph);

  if (trailed !== undefined) {
    return trailed;
  }

  // A filter BETWEEN two hops (item 1602) — the one shape in this family that reached none of the
  // rungs, at 32x the identical GQL question. AFTER `hopChainCount` so that rung keeps every shape
  // it answers, and disjoint from all four of its siblings by construction: see its own note.
  const interleaved = interleavedHopChainCount(mid, graph);

  if (interleaved !== undefined) {
    return interleaved;
  }

  // A TRAILING filter after the last hop (item 1612) — the shape item 1602 left open, at 214x.
  // AFTER the rung above so that one keeps every shape it answers; disjoint from it by
  // construction, since that one requires the last step to BE the hop.
  const trailingFiltered = trailingFilteredHopChainCount(mid, graph);

  if (trailingFiltered !== undefined) {
    return trailingFiltered;
  }

  // A hop followed by a CHAIN of one or more `has` filters (item 930). This was gated behind
  // `mid.length !== 2` — exactly one filter — and a second `has` fell off the end of every rung to
  // the general traversal at 11.15x. `filteredHopCount` returns `undefined` unless every step
  // after the hop is a `has`, so `dedupe` still reaches `distinctHopCount` below.
  if (mid.length < 2) {
    return undefined;
  }

  // THE EDGE-HOP SEED (item 1044), before its VERTEX-hop sibling. The order is not load-bearing —
  // `filteredHopCount` takes only `out`/`in` and this one only `outE`/`inE`, so the two are
  // disjoint by construction — but it reads in the same place the shapes are listed.
  const edgeSeeded = edgeHopSeededCount(mid[0], mid.slice(1), graph);

  if (edgeSeeded !== undefined) {
    return edgeSeeded;
  }

  // THE START-FILTERED form (item 1046): `[hasLabel, outE/inE, …has]`. `countShortcut` hands each
  // rung `mid[0]`, so a leading `hasLabel` made the rung above decline and the query fell through
  // at 5.206 ms against the bare hop's 0.018 — and this is the spelling the realistic question
  // takes (`hasLabel('Person').outE('APPLIED_TO').has('stage', …)`).
  //
  // Disjoint from `bothFilteredHopCount` and `startFilteredHopCount` by construction: both of
  // those require `out`/`in`, where this requires `outE`/`inE`.
  // `>= 2` is the real requirement — `mid[1]` must exist — and NOT `>= 3`: a tighter guard was
  // redundant, because `hasChain` refuses an EMPTY rest, so `[hasLabel, outE]` declines inside the
  // rung either way. The `widen-arity` mutant proved the redundancy by surviving, and item 1016's
  // rule is that a gate nothing can observe comes out rather than staying untested.
  if (mid.length >= 2 && mid[0].kind === 'hasLabel') {
    const startSeeded = edgeHopSeededCount(mid[1], mid.slice(2), graph, mid[0].labels);

    if (startSeeded !== undefined) {
      return startSeeded;
    }
  }

  const filtered = filteredHopCount(mid[0], mid.slice(1), graph);

  if (filtered !== undefined) {
    return filtered;
  }

  // A DISTINCT far count with a FILTER (item 1613) — a 76.5x cliff beside `distinctHopCount`'s own
  // closed form. Before the arity gate below, which that rung needs and this one does not.
  const filteredDistinct = filteredDistinctHopCount(mid, graph);

  if (filteredDistinct !== undefined) {
    return filteredDistinct;
  }

  // The SAME question past one hop (item 1855), by set expansion. Below the one-hop rung, which
  // answers its own width from an index key count and is strictly cheaper there.
  // Item 3088: the same set, then the distinct VALUES of one key over it (`dedupedChainCount`, a wrapper for the complexity gate).
  const dedupedChain = dedupedChainCount(mid, graph);

  if (dedupedChain !== undefined) {
    return dedupedChain;
  }

  // `distinctHopCount` is the [hop, dedupe] pair and takes exactly two.
  if (mid.length !== 2) {
    return undefined;
  }

  return distinctHopCount(mid[0], mid[1], graph);
};

/**
 * `V().out(T).out(T)…dedupe().count()` — the number of DISTINCT endpoints of a K-hop chain, by
 * expanding a SET per level instead of enumerating paths (item 1855).
 *
 * THE CLIFF THIS CLOSES IS 398x AND IT SITS BETWEEN TWO WIDTHS. `distinctHopCount` answers ONE
 * hop from an index key count; two hops reached nothing and fell to the traverser pipeline:
 *
 *     V().out(E).dedupe().count()                0.64 ms
 *     V().out(E).out(E).dedupe().count()       254.62 ms      398x, for 4x the paths
 *     V().out(E).out(E).out(E).dedupe().count() 915.25 ms
 *
 * and on that fixture all three answer the SAME 50,000, because every vertex is reachable — so the
 * extra work bought no extra answer at all.
 *
 * WHY A SET EXPANSION IS EXACT. `dedupe()` sits at the END, so the multiplicities of the
 * intermediate frontiers cannot reach the answer: a vertex `w` is an endpoint of some K-path iff
 * it is reachable in one hop from the set of (K-1)-path endpoints. Expanding level by level
 * therefore computes the same SET the traverser would emit and then dedupe, in O(V + E) a level
 * rather than O(paths).
 *
 * AND THE MULTI-TYPE EDGE HAZARD DOES NOT APPLY, which is worth stating because it constrains
 * the sibling rungs (items 1846/1847) and the edge counts above. Those SUM per-label buckets, so
 * an edge carrying two named types is counted twice; this ADDS TO A SET, and adding a vertex twice
 * is adding it once. No `multiTypeEdgeCount` guard is needed or wanted.
 */
const dedupedChainCount = (mid: readonly Step[], graph: Graph): number | undefined =>
  dedupedHopChainCount(mid, graph) ?? hopValuesDedupeCount(mid, graph);

const dedupedHopChainCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  if (mid.length < 3) {
    return undefined; // two hops plus the `dedupe`; one hop is the rung above
  }

  const last = mid[mid.length - 1];

  // Only the BARE `dedupe()` — the same refusal `distinctHopCount` makes, for its reason: a
  // path-label scope or a by-modulator dedupes on something other than the element.
  if (last.kind !== 'dedupe' || (last.labels?.length ?? 0) > 0 || (last.bys?.length ?? 0) > 0) {
    return undefined;
  }

  const hops: Extract<Step, { kind: 'out' | 'in' }>[] = [];

  for (const step of mid.slice(0, -1)) {
    // `both` reaches a vertex from either side; the per-level expansion below reads ONE box.
    if (step.kind !== 'out' && step.kind !== 'in') {
      return undefined;
    }

    hops.push(step);
  }

  /*
   * OVER THE CACHED SLOT TABLES, NOT A `Set<Vertex>` PER LEVEL (item 2965). The set expansion above is the
   * algorithm; item 1855 ran it on a fresh `Set` of vertex objects per level, 72-77 ms at three hops over 50,000
   * vertices, while item 2964's `reachableDedupCount` answered the same frontiers in 0.4 ms off `chainCsrFor`'s
   * tables. That rung sits behind this one in `run`, so this rung now walks the same tables: a `Uint8Array`
   * frontier, `next[w] = 1` per reached slot. Still a SET, so the multi-type note above holds unchanged.
   */
  // Item 3088 kept this loop INLINE: routing it through the shared `reachedFrontier` measured 1.7 -> 3.5-3.8 ms on
  // `out().out().dedup().count()`.
  const { vtx } = chainCsrFor(graph, true, hops[0].labels);
  const n = vtx.length;
  let frontier = new Uint8Array(n).fill(1);

  for (const hop of hops) {
    const { flat, off, len } = chainCsrFor(graph, hop.kind === 'out', hop.labels).memo;
    const next = new Uint8Array(n);
    let any = false;

    for (let v = 0; v < n; v += 1) {
      if (frontier[v] === 1) {
        for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
          next[flat[j]] = 1;
          any = true;
        }
      }
    }

    if (!any) {
      return 0;
    }

    frontier = next;
  }

  let reached = 0;

  for (let v = 0; v < n; v += 1) {
    reached += frontier[v];
  }

  return reached;
};

type FrontierHop = { readonly kind: 'out' | 'in' | 'both'; readonly labels: readonly string[] };

/**
 * The SET of vertices a hop chain from every vertex reaches, as a slot frontier over `chainCsrFor`'s tables (item
 * 2965's expansion, shared by item 3088). `both` reads the out and the in table. A set, so a multi-type edge listed
 * twice changes nothing.
 */
/**
 * Item 3199: a `union` whose every branch is exactly ONE vertex hop, as that segment's alternatives (`undefined` for
 * anything else). Under `values(k).dedup()` only the reached SET matters, so the union's multiplicities and branch
 * order cannot show: `union(out(), in()).values(k).dedup().count()` enumerated 3.2M traversers (958 ms at 200,000
 * vertices / fanout 8).
 */
const unionOfHops = (step: Step): FrontierHop[] | undefined => {
  if (step.kind !== 'union' || step.plans.length === 0) {
    return undefined;
  }

  const hops: FrontierHop[] = [];

  for (const { steps } of step.plans) {
    const [only, ...rest] = steps;

    if (rest.length > 0 || (only?.kind !== 'out' && only?.kind !== 'in' && only?.kind !== 'both')) {
      return undefined;
    }

    hops.push(only);
  }

  return hops;
};

const reachedFrontier = (
  segments: readonly (readonly FrontierHop[])[],
  graph: Graph,
): { readonly vtx: readonly Vertex[]; readonly frontier: Uint8Array } => {
  const { vtx } = chainCsrFor(graph, true, segments[0][0].labels);
  const n = vtx.length;
  let frontier = new Uint8Array(n).fill(1);

  // Item 3199: a SEGMENT is its hop alternatives (one hop, or a `union` of single hops); the next frontier is what ANY
  // alternative reaches from a member, which is the union's own reached set.
  for (const alternatives of segments) {
    const tables = alternatives.flatMap((hop) =>
      hop.kind === 'both'
        ? [chainCsrFor(graph, true, hop.labels), chainCsrFor(graph, false, hop.labels)]
        : [chainCsrFor(graph, hop.kind === 'out', hop.labels)],
    );
    const next = new Uint8Array(n);

    for (const { memo } of tables) {
      const { flat, off, len } = memo;

      for (let v = 0; v < n; v += 1) {
        if (frontier[v] === 1) {
          for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
            next[flat[j]] = 1;
          }
        }
      }
    }

    frontier = next;
  }

  return { vtx, frontier };
};

/**
 * Item 3088: `V().<vertex hops>.values(k).dedupe().count()` — the distinct values over the SET of reached vertices
 * (`reachedFrontier`), with `valuesDedupeCount`'s exact rules: an absent key contributes nothing, an explicit `null`
 * (and a stored `undefined`) is a value, distinctness is `valueDedupeFilter`. A count of distinct values does not
 * depend on the order they arrive in, nor on how many walks reach a vertex. `out().out().values(n).dedup().count()`
 * read 204.5 ms at 200,000 vertices / fanout 8, against 1.9 for the element `dedup().count()`.
 *
 * Item 3187: `has(k, p)` filters between the LAST hop and `values` too. Each is a test of the reached vertex alone,
 * so it applies per member of the set exactly as the `has` step applies per traverser (its own
 * `specializePredicate ?? matches`, which filters a missing or incomparable value). Multiplicity still does not
 * matter. `out().has(n, gt(100000)).values(k).dedup().count()` read 215 ms through the pipeline.
 */
/** Item 3187: every `has` test, in written order, on the reached vertex's properties. */
const passesFilters = (
  properties: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  tests: readonly ((value: unknown) => boolean)[],
): boolean => {
  for (let i = 0; i < keys.length; i += 1) {
    if (!tests[i](properties[keys[i]])) {
      return false;
    }
  }

  return true;
};

const hopValuesDedupeCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  const proj = mid.at(-2);
  const filter = mid.at(-1);
  const hops: (readonly FrontierHop[])[] = [];
  const keys: string[] = [];
  const tests: ((value: unknown) => boolean)[] = [];

  for (const step of mid.slice(0, -2)) {
    const alternatives = unionOfHops(step);

    if (alternatives !== undefined && keys.length === 0) {
      hops.push(alternatives);
      continue;
    }

    if (step.kind === 'has' && hops.length > 0) {
      const { pred } = step;

      keys.push(step.key);
      tests.push(specializePredicate(pred) ?? ((x) => matches(pred, x)));
      continue;
    }

    if ((step.kind !== 'out' && step.kind !== 'in' && step.kind !== 'both') || keys.length > 0) {
      return undefined;
    }

    hops.push([step]);
  }

  if (
    hops.length === 0 ||
    proj?.kind !== 'values' ||
    proj.keys.length !== 1 ||
    filter?.kind !== 'dedupe' ||
    (filter.labels?.length ?? 0) > 0 ||
    (filter.bys?.length ?? 0) > 0
  ) {
    return undefined;
  }

  const [key] = proj.keys;
  const { vtx, frontier } = reachedFrontier(hops, graph);
  const keep = valueDedupeFilter();
  let n = 0;

  for (let v = 0; v < vtx.length; v += 1) {
    if (frontier[v] === 1) {
      const { properties } = vtx[v];

      // `key in properties`, raw value: `valuesDedupeCount`'s reasons, verbatim.
      if (key in properties && passesFilters(properties, keys, tests) && keep(properties[key])) {
        n += 1;
      }
    }
  }

  return n;
};

/**
 * `V().out(T).dedupe().count()` — the number of DISTINCT far endpoints, read off
 * the REVERSE adjacency index instead of walking every edge.
 *
 * The distinct targets of the type-`T` edges are exactly the vertices holding at
 * least one in-edge of type `T`, and `edgesToByLabel` is keyed by vertex. So this
 * is O(V) where the walk is O(E) — 200,000 keys instead of 1,000,000 edges on the
 * bench fixture — and it allocates no `Set` of its own, where `dedupe` builds one
 * holding every distinct vertex.
 *
 * MULTI-TYPE NEEDS NO EXTRA CONDITION HERE, unlike the edge counts above: this
 * counts VERTICES, and "has a non-empty bucket for any of these labels" is a
 * UNION per vertex. An edge carrying two of the named types makes its target
 * qualify once either way.
 *
 * A vertex whose last `T` edge was DELETED is still a key: `deIndexEdgeLabel`
 * removes that label's entry but leaves the per-vertex entry behind. So the test
 * is per-label, not a key count.
 *
 * The non-empty (`size > 0`) part of that test is DEFENSIVE, and mutation says so:
 * `deIndexEdgeLabel` removes a label's entry as soon as its set empties, and
 * `indexEdgeLabel` only ever creates a set it immediately fills, so an empty
 * bucket does not persist today. Replacing the check with `byLabel.has(label)`
 * changes no answer. It stays because that equivalence depends on two other
 * functions keeping their invariant.
 */
/**
 * `V()[…filters] out(T) …filters dedupe() .count()` — a DISTINCT far-endpoint count with a filter.
 *
 * ITEM 1613 — A 76.5x CLIFF, found by `gremlin-cliff-finder.ts` rather than by a profile. Its
 * neighbour one step away is answered in CLOSED FORM and this was not:
 *
 * ```text
 *    V().out(E).dedupe().count()                  173908 ns   CLOSED (`distinctHopCount`)
 *    V().out(E).has(team,eq).dedupe().count()   13309727      THE PIPELINE      76.5x
 * ```
 *
 * One `has` between the hop and the dedupe. `distinctHopCount` takes EXACTLY `[hop, dedupe]` —
 * `countShortcut` gates it on `mid.length !== 2` — so any filter between them drops the whole query
 * to the traverser pipeline, which then builds a `Set` of every distinct far vertex as well.
 *
 * THE TRICK IS `distinctHopCount`'s AND IS NOT RE-DERIVED: the distinct targets of type-`T` edges
 * are exactly the vertices holding at least one `T` IN-edge, so the reverse index answers it in
 * O(V) without walking edges and without a `Set`. The only change needed is to iterate its ENTRIES
 * rather than its values, because a filter needs the vertex and not just its adjacency row.
 *
 * NO MULTI-TYPE GUARD, and that is `distinctHopCount`'s own reasoning rather than an omission:
 * this counts VERTICES, and "has a non-empty bucket for any of these labels" is a UNION per vertex,
 * so an edge carrying two of the named types makes its target qualify once either way. The guard
 * the hop-COUNT rungs need exists because `degreeOfTypes` SUMS buckets; nothing is summed here.
 *
 * ORDER AROUND THE `dedupe` DOES NOT MATTER, so both spellings are admitted: `has` then `dedupe`
 * and `dedupe` then `has` describe the same set of far vertices, and this is a COUNT, so emission
 * order is not observable either. Two spellings of one question, one rung — which is the property
 * this engine is named after.
 *
 * A LEADING filter is handled rather than declined, because declining it would leave every
 * selective-label graph on the pipeline: the far vertex must then be reachable from a SURVIVING
 * start, which is an `any` over its in-edges with an early exit, not a count.
 */
const filteredDistinctHopCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  // `[hop, filter, dedupe]` at the very least — `[hop, dedupe]` is `distinctHopCount`'s.
  if (mid.length < 3) {
    return undefined;
  }

  let at = -1;

  for (let i = 0; i < mid.length; i += 1) {
    const k = mid[i].kind;

    if (k === 'both') {
      return undefined; // `both` reaches a vertex from either side; not one index
    }

    if (k === 'out' || k === 'in') {
      /**
       * A second hop is a different family — and this guard is REDUNDANT rather than untested,
       * which is the same verdict item 1612's twin reached for the same structural reason. Dropping
       * it keeps the LAST hop in `at`, so the first one falls inside `mid.slice(0, at)` and reaches
       * `asVertexFilters` below, which refuses it: a hop is neither a `hasLabel` nor an
       * `asHasFilter`. The mutant therefore SURVIVED. Kept because it states the rung's arity where
       * a reader looks for it, at one pass over a handful of steps per query — item 475's rule is
       * that a survivor on a NEW guard means "redundant" as readily as "untested", and the two have
       * opposite fixes.
       */
      if (at >= 0) {
        return undefined;
      }

      at = i;
    }
  }

  if (at < 0 || at === mid.length - 1) {
    return undefined;
  }

  const hop = mid[at] as Extract<Step, { kind: 'out' | 'in' }>;
  // Exactly ONE bare `dedupe` after the hop, and vertex filters around it in either order.
  const after = mid.slice(at + 1);
  const dedupes = after.filter((st) => st.kind === 'dedupe');

  if (dedupes.length !== 1) {
    return undefined;
  }

  const [dd] = dedupes;

  // Only the BARE `dedupe()` — the same refusal `distinctHopCount` makes, for its reasons: a
  // path-label scope (`dedupe('a')`) and a by-modulator dedupe on something other than the element.
  if ((dd.labels?.length ?? 0) > 0 || (dd.bys?.length ?? 0) > 0) {
    return undefined;
  }

  const lead = asVertexFilters(mid.slice(0, at), graph, {
    seed: false,
    refuseSeekable: true,
  });
  const far = asVertexFilters(
    after.filter((st) => st.kind !== 'dedupe'),
    graph,
    { seed: false, refuseSeekable: false },
  );

  if (lead === undefined || far === undefined || far.rest.length === 0) {
    return undefined; // no far filter means `distinctHopCount`'s own shape
  }

  const fwd = hop.kind === 'out';
  const { labels } = hop;
  const anyStart = lead.rest.length === 0;
  let n = 0;

  /**
   * DRIVEN FROM THE VERTICES, NOT FROM THE REVERSE INDEX, and that is worth 1.64x.
   *
   * `distinctHopCount` iterates `edgesToByLabel`'s VALUES, which is right for it: it needs only the
   * adjacency row, never the vertex. A filter needs the vertex, and the first version of this rung
   * therefore iterated the index's ENTRIES and called `getVertexById(id)` per candidate — 1009957 ns
   * against this version's 616026 (and against its unfiltered neighbour's 180212, which is the
   * figure the ratio below is measured against).
   *
   * Every vertex carries its OWN adjacency box, cached on first read, so the same question —
   * "does `w` hold a `T` in-edge?" — is a FIELD read from the vertex rather than a string-keyed
   * `Map.get` into the graph. Items 162/321 priced the three ways to reach an adjacency over
   * 200,000 vertices: a string key **59.7 ns**, a `Map` keyed on the vertex object 30.5, a
   * `WeakMap` 43.8, and a cached reference **16.1**. Driving from `far.source` also reuses the
   * filter run's own candidate set instead of a second enumeration.
   */
  // SEEK AN INDEXED FAR FILTER (item 2832): every far filter is still applied below, so the seek only narrows the
  // candidates. `V().out(T).has('uid', k).dedupe().count()` read 760-950 us at 20,000 vertices for a 0-or-1 answer.
  const seeked = farSeek(
    far.rest.filter((f): f is Extract<Step, { kind: 'has' }> => f.kind === 'has'),
    graph,
  );

  for (const w of seeked ?? far.source) {
    const box = fwd ? w.adjTo : w.adjFrom;

    if (box === undefined) {
      continue; // nothing arrives here, so it is not a distinct endpoint
    }

    if (labels.length === 0 ? !anyNonEmpty(box) : !hasAny(box, labels)) {
      continue;
    }

    if (!vertexFiltersHold(far.rest, w)) {
      continue;
    }

    if (anyStart || reachedFromSurvivingStart(w, hop, lead.rest)) {
      n += 1;
    }
  }

  return n;
};

/**
 * Does ANY surviving start reach `w` along one `hop`? An early-exiting `any`, not a count — a
 * distinct count asks whether the vertex is reachable at all, however many ways.
 */
const reachedFromSurvivingStart = (
  w: Vertex,
  hop: Extract<Step, { kind: 'out' | 'in' }>,
  lead: readonly VertexFilter[],
): boolean => {
  const fwd = hop.kind === 'out';
  const box = fwd ? w.adjTo : w.adjFrom;

  if (box === undefined) {
    return false;
  }

  for (const set of hop.labels.length === 0 ? box.values() : bucketsOf(box, hop.labels)) {
    for (const e of set) {
      if (vertexFiltersHold(lead, fwd ? e.from : e.to)) {
        return true;
      }
    }
  }

  return false;
};

const distinctHopCount = (hop: Step, filter: Step, graph: Graph): number | undefined => {
  if (hop.kind !== 'out' && hop.kind !== 'in') {
    return undefined; // `both` reaches a vertex from either side; not one index
  }

  // Only the BARE `dedupe()`. Path-label scoping (`dedupe('a')`) and by-modulators
  // dedupe on something other than the element.
  if (
    filter.kind !== 'dedupe' ||
    (filter.labels?.length ?? 0) > 0 ||
    (filter.bys?.length ?? 0) > 0
  ) {
    return undefined;
  }

  // `out` lands on an edge's TARGET, so its distinct endpoints are the keys of the
  // TO index; `in` lands on the source, so the FROM index.
  const index = hop.kind === 'out' ? graph.edgesToByLabel : graph.edgesFromByLabel;
  const { labels } = hop;
  let n = 0;

  for (const byLabel of index.values()) {
    if (labels.length === 0 ? anyNonEmpty(byLabel) : hasAny(byLabel, labels)) {
      n += 1;
    }
  }

  return n;
};

const anyNonEmpty = (byLabel: ReadonlyMap<string, ReadonlySet<Edge>>): boolean => {
  for (const set of byLabel.values()) {
    if (set.size > 0) {
      return true;
    }
  }

  return false;
};

const hasAny = (
  byLabel: ReadonlyMap<string, ReadonlySet<Edge>>,
  labels: readonly string[],
): boolean => {
  for (const label of labels) {
    if ((byLabel.get(label)?.size ?? 0) > 0) {
      return true;
    }
  }

  return false;
};

/**
 * `V().out(T).has(k, pred).count()` — walk the edge bucket and tally, with no
 * traversers at all.
 *
 * This shape is **86.7% generator plumbing**: five nested layers resumed per edge
 * at ~60ns each, against a far-endpoint property read of only ~17ns (audit item
 * 132 — the far vertices are a small, repeatedly-touched set, so they stay
 * cache-warm, where the same read costs ~184ns on a cold single-pass SCAN). The
 * GQL surface answers its spelling of this question the same way
 * (`tallyHopCount`, items 112/125).
 *
 * `out(T)` emits one traverser per traversed EDGE, so iterating the type's bucket
 * visits exactly the same far endpoints in the same multiset — the count cannot
 * differ, only the cost.
 */
/**
 * The first three key/predicate pairs as flat locals, padded when there are fewer.
 *
 * Cold — once per query — and extracted at item 993 for the same reason as [`hasChain`]: the
 * width-3 arm pushed `filteredHopCount` past the complexity limit, and the padding ternaries are
 * the cheapest thing to move because nothing here runs per candidate. The padding value for an
 * absent predicate is `preds[0]`, never `undefined`, so the slot stays monomorphic for the arms
 * that read it without using it.
 */
const unrollSlots = (
  keys: readonly string[],
  preds: readonly Predicate[],
): [string, Predicate, string, Predicate, string, Predicate] => [
  keys[0],
  preds[0],
  keys.length > 1 ? keys[1] : '',
  keys.length > 1 ? preds[1] : preds[0],
  keys.length > 2 ? keys[2] : '',
  keys.length > 2 ? preds[2] : preds[0],
];

/**
 * `rest` as a non-empty chain of `has` steps, or `undefined` if anything else appears.
 *
 * Extracted from `filteredHopCount` at item 993, for the LINT gate rather than for speed: adding
 * the width-3 straight-line arm took that function to a cyclomatic complexity of 38 against a
 * limit of 35. It is the right thing to move because it is COLD — it runs once per query, where
 * the width arms it makes room for run once per candidate. Extracting one of THOSE instead would
 * have undone the change: item 934 measured entering a call at ~65 ns a row, which is the whole
 * of the step the unrolls exist to remove.
 */
/**
 * A step as a `has` FILTER, with a single-key `hasKey` converted — `undefined` for anything else.
 *
 * ONE READER, BECAUSE THE DRIFT IS THE DEFECT (item 1283). `has('k')` with one argument builds
 * `{kind:'hasKey'}`, not `{kind:'has'}`, and item 1140 taught exactly ONE detector (`hasChain`) to
 * convert it. Its five siblings each tested `step.kind !== 'has'` against RAW steps and declined, so
 * a presence filter fell to the general traversal stream in every rung but one. Measured at 200,000
 * vertices with SELECTIVITY MATCHED — `has(k)` and `has(k, gt(-1))` both keep every row and answer
 * identically:
 *
 * ```text
 *   V().hasLabel(L).has('age', gt(-1)).count()   2.453 ms    takes the rung
 *   V().hasLabel(L).has('age').count()           6.842       declines it      2.8x
 *   V().hasLabel(L).values('age').count()        9.857                        4.0x
 * ```
 *
 * Item 1140's own comment names the class it belongs to ("recognized one spelling of a predicate and
 * scanned for another that meant exactly the same thing") and then left five places unfixed, which
 * makes it an instance of itself. So this is a shared reader rather than a sixth copy of the block:
 * `collectVertexFilters` already exists in this file because two rungs needed the same loop, and the
 * copies that predate it are what went stale.
 *
 * The synthetic step carries `{op:'present'}` — the ONE predicate that reads no value, which is why
 * item 1139 records that synthesising a VALUE predicate instead would be a silent wrong answer on a
 * stored present-null. Every consumer reads `.key` and `.pred`, so a synthetic step is accepted
 * wherever a real one is.
 *
 * MULTI-KEY `hasKey` returns `undefined`, for the reason item 1140 gives: it is ANY-of in both
 * engines while these chains are CONJUNCTIONS, so admitting it as one filter would be wrong and
 * splitting it would be wrong the other way.
 */
const asHasFilter = (step: Step): Extract<Step, { kind: 'has' }> | undefined => {
  if (step.kind === 'has') {
    return step;
  }

  if (step.kind === 'hasKey' && step.keys.length === 1) {
    return { kind: 'has', key: step.keys[0], pred: { op: 'present' } };
  }

  return undefined;
};

const hasChain = (rest: readonly Step[]): Extract<Step, { kind: 'has' }>[] | undefined => {
  const filters: Extract<Step, { kind: 'has' }>[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const step = rest[i];

    // A TRAILING single-key `values(k)` under a count IS a presence filter — item 1141.
    //
    // `values('k').count()` counts the VALUES emitted, and this engine emits exactly one per
    // present key: a LIST value is one row, not one per element, and a stored present-null is
    // emitted rather than skipped. Both verified on a fixture carrying a value, a present-null,
    // an absent key and a list — `values(k).count()`, `hasKey(k).count()` and the row count all
    // read 3 — rather than assumed from the step's name.
    //
    // So over a frontier the two spellings are ONE question, and item 1140 left them 3.5x apart
    // with `values` the slow side (30.7 ms against 108.5 at 200,000 nodes). Every `hasChain`
    // caller is a COUNT rung, so nothing downstream reads the value this step would have emitted.
    //
    // LAST STEP ONLY, and that is not a formality: `[values(k), has(x, 1)]` applies `has` to the
    // VALUE, a scalar, not to the element — a completely different question. Anything after
    // `values` declines.
    //
    // MULTI-KEY `values` declines too: `values(a, b)` emits one row per PRESENT KEY per element,
    // so its count is a sum over keys and not an element count. Only the single-key form collapses.
    if (step.kind === 'values') {
      if (step.keys.length !== 1 || i !== rest.length - 1) {
        return undefined;
      }

      filters.push({ kind: 'has', key: step.keys[0], pred: { op: 'present' } });
      continue;
    }

    // A SINGLE-KEY `hasKey` IS a `has` filter — item 1140.
    //
    // `has('k')` with one argument builds `{kind:'hasKey'}`, not `{kind:'has'}` (`steps/filters.ts`),
    // so this loop declined it, every rung depending on this function declined with it, and the
    // query fell to the general traversal stream. Item 1139 instrumented the decline and measured
    // the cost: `out().has(age).count()` at 172-189 ms against `out().values(age).count()` at
    // 104-108, a stable 1.64x between two spellings of ONE question, both answering correctly.
    // That is the archetype CLAUDE.md names — "recognized one spelling of a predicate and scanned
    // for another that meant exactly the same thing" — and historically cost 100-300x.
    //
    // Carried as a synthetic `has` with the `present` predicate rather than by widening the `kind`
    // check, because every consumer reads `.key` and `.pred`. `{op:'present'}` exists for exactly
    // this and is the ONE predicate that does not read a value; item 1139 records why synthesising
    // a value predicate instead would be a silent WRONG ANSWER on a stored present-null.
    //
    // MULTI-KEY `hasKey` declines. It is ANY-of in both engines (the TS executor tests
    // `keys.some(...)`, the Rust parser folds an `Or` of `PropertyExists`), and this chain is a
    // CONJUNCTION — so admitting it as one filter would be wrong, and splitting it into several
    // would be wrong the other way. Correct and merely slow, which is the right side to fail on.
    const asHas = asHasFilter(step);

    if (asHas === undefined) {
      return undefined;
    }

    filters.push(asHas);
  }

  return filters.length === 0 ? undefined : filters;
};

/** A far-side filter chain: label tests (each an OR, ANDed together) and `has` predicates. */
type FarFilters = {
  labelSets: readonly (readonly string[])[];
  filters: readonly Extract<Step, { kind: 'has' }>[];
};

/**
 * `rest` as a chain of filters on the FAR END of a vertex hop — `hasLabel` tests and `has`
 * predicates — or `undefined` if anything else appears.
 *
 * THE FAR SIDE REFUSED `hasLabel` WHILE THE START SIDE HAS ALWAYS ACCEPTED IT (item 1302), and
 * that asymmetry was the whole defect. `collectVertexFilters` admits `hasLabel` for the steps
 * BEFORE the hop, so `hasLabel(P).out(T).has(k,p)` took a rung; the two far-side readers
 * (`hasChain` and `collectHasFilters`) admitted only `has`, so moving the label test ACROSS the hop
 * — same kind of test, one position different — fell off every rung to the general traversal.
 * Measured at 200,000 vertices / 200,000 `T` edges, min of three rounds:
 *
 * ```text
 *   V().out(T).has(age, gt(44)).count()       90.13 ns/v   served by `filteredHopCount`
 *   V().out(T).hasLabel(E).count()           612.45        declined every rung      6.40x
 *   hand-written loop, the same work         119.70        the floor                5.12x off
 * ```
 *
 * The property arm sits AT that floor (0.80x — the rung beats the loop, because it is far-driven
 * and tests each far vertex once instead of once per edge). The label arm was 5.12x above it. Two
 * far-end filters of the same shape, 6.40x apart, both answering correctly — the spelling-cliff
 * class CLAUDE.md names.
 *
 * ONE READER FOR BOTH VERTEX-HOP RUNGS, which is item 1282's prescription rather than a third copy
 * of the block: that item found item 1140's `hasKey` conversion had reached ONE detector of five
 * and the four siblings kept declining, and recorded that the drift IS the defect.
 *
 * NOT WIDENED INTO `hasChain`, whose other caller is `edgeHopSeededCount`. After `outE`, a
 * `hasLabel` filters the EDGE's label, not the far vertex's — the same step kind asking a different
 * question — so admitting vertex labels there would be a wrong answer. `hasChain` keeps the
 * edge-side semantics and this reader owns the vertex side.
 *
 * The `values`-must-be-LAST rule is `hasChain`'s and is kept verbatim: `[values(k), hasLabel(X)]`
 * would apply the label test to a SCALAR, so anything after a trailing `values` declines.
 */
const farFilters = (rest: readonly Step[]): FarFilters | undefined => {
  const labelSets: (readonly string[])[] = [];
  const filters: Extract<Step, { kind: 'has' }>[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const step = rest[i];

    if (step.kind === 'hasLabel') {
      labelSets.push(step.labels);
      continue;
    }

    // A trailing single-key `values(k)` IS a presence filter (item 1141), and only in the LAST
    // position — see `hasChain`, from which this rule is carried unchanged.
    if (step.kind === 'values') {
      if (step.keys.length !== 1 || i !== rest.length - 1) {
        return undefined;
      }

      filters.push({ kind: 'has', key: step.keys[0], pred: { op: 'present' } });
      continue;
    }

    const asHas = asHasFilter(step);

    if (asHas === undefined) {
      return undefined;
    }

    filters.push(asHas);
  }

  // Nothing to filter is not this shape — `[hop, dedupe]` must still reach `distinctHopCount`,
  // and a bare `[hop]` is `vertexStepCount`'s.
  return labelSets.length === 0 && filters.length === 0 ? undefined : { labelSets, filters };
};

/**
 * Does `v` pass every far-side label test — each step an OR over its labels, the steps ANDed?
 *
 * `hasLabel()` WITH NO LABELS KEEPS NOTHING, because `some` over an empty list is false. That is
 * not a choice made here: it is exactly what the START side has always done
 * (`step.labels.some((l) => v.labels.has(l))` in `bothFilteredHopCount` and `bothChainCount`), and
 * the two sides agreeing is the property this function exists to guarantee.
 */
const passesLabels = (v: Vertex, labelSets: readonly (readonly string[])[]): boolean => {
  for (const labels of labelSets) {
    let any = false;

    for (const l of labels) {
      if (v.labelSet.has(l)) {
        any = true;
        break;
      }
    }

    if (!any) {
      return false;
    }
  }

  return true;
};

/** An edge-index seed candidate: an estimate, a thunk, and whether its step may be dropped. */
export type EdgeCandidate = {
  count: number;
  build: () => ReadonlySet<Edge>;
  removable: boolean;
};

/**
 * Does `candidate` beat the incumbent — i.e. is it the more selective seed?
 *
 * EXPORTED AND EXTRACTED because the choice is ANSWER-EQUIVALENT: every candidate's bucket is a
 * SUPERSET of the answer and `edgeHopSeededCount` re-applies the hop labels and every residual
 * filter afterwards, so picking the wider one is slower and never wrong. A mutant flipping `<` to
 * `>` passed all 864 Gremlin tests. That is `perf-gate-needs-its-own-test`: extract the arithmetic
 * as a pure function and unit-test it, because no result can.
 *
 * (`seedRest` in `index-seed.ts` makes the same choice inline and is untested in the same way —
 * a separate cleanup, noted rather than bundled in here.)
 */
export const beats = (candidate: EdgeCandidate, best: EdgeCandidate | null): boolean =>
  best === null || candidate.count < best.count;

/**
 * `V().outE(T…).has(k, v)….count()` — an EDGE hop followed by `has` filters, SEEDED from the edge
 * property index (item 1044).
 *
 * Item 1043 priced the gap at 550-650x and located it exactly: `filteredHopCount` below takes only
 * `out`/`in` (VERTEX hops, where the filter applies to the far vertex), so an EDGE hop followed by
 * edge filters reached no rung at all and fell to the general traversal. Meanwhile
 * `E().hasLabel(T).has(k, v).count()` — the same question, the other spelling — is seeded by
 * `seedFromIndex` and answers in 0.017-0.019 ms against this shape's 13.8-16.1.
 *
 * ```text
 *   E().has(amount, 500).count()                0.028  0.025  0.025 ms
 *   E().hasLabel(PAID).has(amount).count()      0.019  0.017  0.017
 *   V().outE(PAID).has(amount).count()         16.145 13.787 14.471   <- this shape
 *   V().outE(PAID).has(other).count()          15.789 16.315 16.464   <- unindexed CONTROL
 * ```
 *
 * The subject landing ON the unindexed control is what says the index was UNREACHABLE here rather
 * than merely less effective.
 *
 * SEED OR DECLINE, deliberately. When no filter offers an indexed seek this returns `undefined`
 * and the existing path takes the query unchanged — so the rung cannot be slower than today for
 * any shape, and there is no second scanning implementation to keep in step with the first.
 *
 * WHY A COUNT IS SAFE WHERE THE GENERAL SEED IS NOT (item 1043). Seeding makes the enumeration
 * follow the edge index, i.e. `E()`'s order, and TinkerPop 3.7.3 returns `E()` and `V().outE()` in
 * DIFFERENT orders — `[e1,e2,e3,e4]` against `[e2,e4,e1,e3]` on a fixture built to tell them apart
 * — which lenke reproduces exactly. A `count()` cannot observe order, so it is the one terminal
 * that may take this route; an order-visible one must not.
 *
 * `bothE` IS EXCLUDED, for `vertexStepCount`'s reason, and TinkerPop was asked rather than assumed:
 * on 4 `T` edges including a self-loop, `V().outE(T).count()` and `V().inE(T).count()` are both 4
 * while `V().bothE(T).count()` is **8** — each edge enumerated from both endpoints. `outE`/`inE`
 * each visit an edge exactly ONCE (from its source, or from its target), and the self-loop too, so
 * for them the answer is the number of matching edges. The same console run confirmed
 * `V().outE(T).has(w,1)` = `V().inE(T).has(w,1)` = `E().hasLabel(T).has(w,1)` = 3.
 */
const edgeHopSeededCount = (
  hop: Step,
  rest: readonly Step[],
  graph: Graph,
  /** A leading `hasLabel`'s labels, constraining the vertex the hop DEPARTS FROM (item 1046).
   *
   *  `undefined` = the bare `V()` form of item 1044. Which endpoint it constrains is the hop's
   *  direction, and TinkerPop 3.7.3 was asked rather than assumed, on Person->Co, Co->Person,
   *  Person->Person and a Person SELF-LOOP: `V().hasLabel(Person).outE(T)` is 3 and
   *  `V().hasLabel(Co).outE(T)` is 1 against 4 edges, so `outE` partitions by the edge's SOURCE;
   *  `inE` gives 3 and 1 the other way round, so it partitions by the TARGET. The self-loop is
   *  counted once by each, and `hasLabel(Person, Co)` is the union at 4. */
  startLabels?: readonly string[],
): number | undefined => {
  // `bothE` IS `outE` PLUS `inE`, AND THE "2x" RULE WOULD HAVE BEEN WRONG (item 1089).
  //
  // The header excluded `bothE` because it "enumerates each edge twice", which is true of the BARE
  // form and not of the labelled one. TinkerPop 3.7.3, on P->Q, Q->P, P->P, a P self-loop, a Q
  // self-loop at `w=2` and a second P->Q:
  //
  //   E T w1 5    outE T w1 5    bothE T w1 10       <- bare: twice the matching edges
  //   P outE T w1 4   P inE T w1 3   P bothE T w1 7  <- labelled: 4 + 3, NOT 2 x 4
  //
  // THE FIRST FIXTURE I BUILT COULD NOT TELL THE TWO RULES APART: without that last P->Q edge,
  // P's total out-degree equalled its total in-degree, so `P bothE` was 6 and `2 x P outE` was
  // also 6. One edge breaks the symmetry and the "2x" rule is off by one — the coinciding-fixture
  // trap, caught here BEFORE the code was written rather than after.
  //
  // So the rule is the SUM, which covers both cases uniformly (bare 5 + 5 = 10, labelled 4 + 3 =
  // 7) and is the same composition item 1087 used for the vertex step. `startLabels` is passed
  // through unchanged: `outE` partitions by the edge's SOURCE and `inE` by its TARGET, which is
  // exactly what makes an edge with both ends in the label set count twice and an edge with one
  // end count once.
  if (hop.kind === 'bothE') {
    const outward = edgeHopSeededCount(
      { kind: 'outE', labels: hop.labels },
      rest,
      graph,
      startLabels,
    );

    if (outward === undefined) {
      return undefined;
    }

    const inward = edgeHopSeededCount(
      { kind: 'inE', labels: hop.labels },
      rest,
      graph,
      startLabels,
    );

    // Unreachable today for item 1087's reason — this function's declines read `rest`, the labels,
    // the graph and the index, never the direction — and kept for item 583's: a direction-dependent
    // decline added later would otherwise answer HALF the count instead of declining.
    return inward === undefined ? undefined : outward + inward;
  }

  if (hop.kind !== 'outE' && hop.kind !== 'inE') {
    return undefined;
  }

  const filters = hasChain(rest);

  if (filters === undefined) {
    return undefined;
  }

  // The most selective indexed filter wins, exactly as `seedRest` chooses among leading filters —
  // `seedForStep` estimates without building, so the losing candidates cost nothing.
  let best: EdgeCandidate | null = null;
  let bestAt = -1;

  for (let i = 0; i < filters.length; i++) {
    const candidate = seedForStep<Edge>(filters[i], graph.edgePropertyIndex);

    if (candidate && beats(candidate, best)) {
      best = candidate;
      bestAt = i;
    }
  }

  if (!best) {
    return undefined;
  }

  const { labels } = hop;
  const forward = hop.kind === 'outE';
  // Every filter stays as a residual EXCEPT a removable winner, whose bucket is exactly its match
  // set. Extracted into dense arrays for `filteredHopCount`'s reason (item 934): reading `f.key` /
  // `f.pred` off a wide `Step` union per row is a polymorphic load at a per-row site.
  const keys: string[] = [];
  const preds: Predicate[] = [];

  for (let i = 0; i < filters.length; i++) {
    if (i === bestAt && best.removable) {
      continue;
    }

    keys.push(filters[i].key);
    preds.push(filters[i].pred);
  }

  let n = 0;

  for (const edge of best.build()) {
    // The index bucket is keyed by the PROPERTY and knows nothing about the edge type, so the
    // hop's labels are re-applied. No label = every type. Each edge is tested ONCE and counted
    // once, so a multi-label edge matching two of the wanted labels is not double-counted — which
    // is why this needs no `multiTypeEdgeCount` guard, where SUMMING buckets (`adjacentCount`)
    // does.
    if (labels.length > 0) {
      let typed = false;

      for (const l of labels) {
        if (edge.labelSet.has(l)) {
          typed = true;
          break;
        }
      }

      if (!typed) {
        continue;
      }
    }

    // THE START VERTEX'S LABEL (item 1046), re-applied off the edge itself — `from` for an `outE`
    // and `to` for an `inE`, per the console readings in `startLabels`'s own doc. This is item
    // 1038's device: an edge-driven walk gets its endpoints from the edge, so a constraint on the
    // vertex the hop departs from costs one label test rather than a vertex-side drive.
    if (startLabels !== undefined) {
      const start = forward ? edge.from : edge.to;
      let labelled = false;

      for (const l of startLabels) {
        if (start.labelSet.has(l)) {
          labelled = true;
          break;
        }
      }

      if (!labelled) {
        continue;
      }
    }

    let hit = true;

    for (let i = 0; i < keys.length; i++) {
      if (!matches(preds[i], edge.properties[keys[i]])) {
        hit = false;
        break;
      }
    }

    if (hit) {
      n += 1;
    }
  }

  return n;
};

/**
 * The far vertices an index serves for one of these filters, or `undefined` to scan (item 2829). The cheapest
 * worthwhile seek among the filters wins; `seekWorthTaking` is the same admission every Gremlin seek uses.
 */
const farSeek = (
  filters: readonly Extract<Step, { kind: 'has' }>[],
  graph: Graph,
): Iterable<Vertex> | undefined => {
  const { vertexPropertyIndex: index, verticesById } = graph;
  const { size } = verticesById;
  let best: { count: number; build: () => ReadonlySet<Vertex> } | null = null;

  for (const f of filters) {
    if (!seekWorthTaking(f, index, size)) {
      continue;
    }

    const c = seedForStep(f, index);

    if (c !== null && (best === null || c.count < best.count)) {
      best = c;
    }
  }

  return best?.build();
};

/**
 * `filteredHopCount`'s dense arm (item 2897): sum the reverse-walk degree of every slot whose vertex
 * passes the far filters. The filter test is the same `matches` chain (or its specialized row test),
 * reached only for a slot with a nonzero degree.
 */
const denseFilteredHopCount = (
  csr: ChainCsr,
  labelSets: readonly (readonly string[])[],
  keys: readonly string[],
  preds: readonly Predicate[],
): number => {
  const { vtx, memo } = csr;
  const { len } = memo;
  const anyLabels = labelSets.length !== 0;
  const fastRow = specializedRowTest(keys, preds);
  const width = keys.length;
  let n = 0;

  for (let slot = 0; slot < vtx.length; slot += 1) {
    const deg = len[slot];

    if (deg === 0) {
      continue;
    }

    const v = vtx[slot];

    if (anyLabels && !passesLabels(v, labelSets)) {
      continue;
    }

    let hit: boolean;

    if (fastRow !== undefined) {
      hit = fastRow(v.properties);
    } else {
      hit = true;

      for (let i = 0; i < width && hit; i += 1) {
        hit = matches(preds[i], v.properties[keys[i]]);
      }
    }

    if (hit) {
      n += deg;
    }
  }

  return n;
};

const filteredHopCount = (hop: Step, rest: readonly Step[], graph: Graph): number | undefined => {
  // `both` IS `out` PLUS `in`, EXACTLY, AND THE SELF-LOOP NEEDS NO CORRECTION (item 1087).
  //
  // This rung used to decline with "`both` double-counts a self-loop", and the double-count is
  // real — but in Gremlin it is the RIGHT ANSWER, so there is nothing to correct. TinkerPop 3.7.3
  // was asked rather than assumed, on three `T` edges including a self-loop on a `P` vertex:
  //
  //   out 3   in 3   both 6   bothE 6   both.has(k,gt(0)) 6   both.has(k,eq(1)) 3
  //   hasLabel(P).both 5      hasLabel(P).both.has(k,eq(1)) 3
  //
  // lenke answers all eight identically, and so does the forced-`identity()` decline. `both` walks
  // a vertex's out-edges and then its in-edges, so a loop is incident twice and YIELDED twice —
  // which the sum of the two arms reproduces for free.
  //
  // THE ISO-GQL TWIN IS DIFFERENT, and that is the whole reason this is the simpler side: `-[:T]-`
  // emits a loop ONCE, so item 1086's GQL arm has to subtract the passing loops. Two surface
  // languages, two semantics, one shared walk underneath — the difference belongs here, in the
  // per-language arithmetic, and not in the walk.
  if (hop.kind === 'both') {
    const outward = filteredHopCount({ kind: 'out', labels: hop.labels }, rest, graph);

    if (outward === undefined) {
      return undefined;
    }

    const inward = filteredHopCount({ kind: 'in', labels: hop.labels }, rest, graph);

    // `inward === undefined` IS UNREACHABLE TODAY, and a mutant replacing it with
    // `outward + (inward ?? 0)` SURVIVES (item 1087). Recorded rather than left unexplained, which
    // is this file's practice two rungs below as well.
    //
    // All three of this function's declines are DIRECTION-INDEPENDENT — the `hop.kind` test above,
    // `hasChain(rest)`, and `bucketsFor(hop.labels, graph)` — so they depend only on `rest`, the
    // labels and the graph, every one of which is identical in the two calls. If the outward call
    // returned a number, the inward one cannot refuse.
    //
    // IT STAYS, for item 583's distinction: a guard against a FUTURE relaxation is not a guard
    // against nothing. The day this function gains a decline that reads `forward` — a seed that
    // exists on one side only is the obvious candidate — dropping this check would answer HALF the
    // count rather than declining, and a half-count is a wrong answer that no existing test would
    // catch. Asymmetric by design: the outward check must return early (there is nothing to add
    // to), while this one is the symmetry that keeps the pair honest.
    return inward === undefined ? undefined : outward + inward;
  }

  if (hop.kind !== 'out' && hop.kind !== 'in') {
    return undefined;
  }

  // ONE OR MORE `has` steps, each a predicate on one key, and nothing else. `hasLabel` and the
  // other filters have their own semantics and are not this shape.
  //
  // THE CHAIN, not just a single filter, since item 930. `countShortcut` gated this rung behind
  // `mid.length !== 2`, so `out(E).has(k,p1)` reached it and `out(E).has(k,p1).has(k,p2)` fell off
  // the end to the general traversal — measured at 200,000 vertices / 600,000 edges, one shape per
  // process, median of 11:
  //
  //   V().hasLabel(P).out(E).has(k,>-1).count()                  25.6 ms
  //   V().hasLabel(P).out(E).has(k,>-1).has(k,>-2).count()      285.4       11.15x
  //   V().hasLabel(P).has(k,>-1).has(k,>-2).count()               6.0   (no hop: already folded)
  //   V().hasLabel(P).has(k,>-1).has(k,>-2).has(k,>-3).count()    6.7   (any length, likewise)
  //
  // `filterChainCount` had folded an arbitrary-length chain for the NO-HOP shape since it was
  // written, so the cliff was this rung's arity limit alone and not a semantic obstacle. It is the
  // same class as the spelling cliffs CLAUDE.md names: two conjuncts after a hop mean exactly what
  // one conjunction means, and cost 11x.
  // `farFilters` rather than `hasChain` since item 1302: this rung's far side is a VERTEX, so a
  // `hasLabel` here is a far-end label test and belongs in the chain. `hasChain` keeps the
  // edge-side reading for `edgeHopSeededCount`, where the same step filters the EDGE's label.
  const farChain = farFilters(rest);

  if (farChain === undefined) {
    return undefined;
  }

  const { labelSets, filters } = farChain;
  const forward = hop.kind === 'out';
  // THE KEYS AND PREDICATES ARE EXTRACTED ONCE, not read off the `Step` objects per row. Item 934
  // measured this as the whole of the 1->2 arity step: a two-filter count read 54.81 ms against a
  // one-filter 28.49, while the marginal filter costs ~1.5 ns. Reading `f.pred` / `f.key` inside
  // the loop was 41.79 and hoisting the pair into locals was 30.25 — so the cost is the PROPERTY
  // LOAD off a `Step`, not the loop and not the call. `Step` is a wide discriminated union, so
  // those two loads are polymorphic at a site that runs per row; pulled into dense arrays of a
  // string and a `Predicate` they are monomorphic element loads instead, and that works at any
  // arity rather than needing an unroll per filter count.
  const keys = filters.map((f) => f.key);
  const preds = filters.map((f) => f.pred);
  const width = filters.length;
  // WIDTH 1 AND 2 ARE STRAIGHT-LINE, and item 934 measured why each piece is needed. At two
  // filters over 200,000 vertices: the original per-row `allMatch` CALL read 54.81 ms, an inline
  // indexed loop 41.79 (so the call was ~13 ms), the same loop over keys/preds extracted into
  // monomorphic arrays 43.82 (so the polymorphic `Step` property load was NOT the cost — that
  // hypothesis is refuted), and an unrolled straight-line pair over captured locals 30.25 — which
  // lands on the ONE-filter twin at 28.49. So the call and the loop cost ~65 ns a row EACH, and
  // only removing both recovers the step. Widths above 2 keep the loop: the third filter costs
  // ~1.5 ns a row, so there is nothing there to unroll for.
  const [k0, p0, k1, p1, k2, p2] = unrollSlots(keys, preds);
  // SPECIALIZED (item 1493), a lever that did not exist when item 593 chased this loop. That
  // item hoisted `labels[0]`, inlined the single-type degree and destructured the filter, and
  // measured 1.01-1.05x across four shapes and five controls — inside the noise floor — and
  // concluded that "what is left here is constant-factor: a JS property read and a predicate
  // DISPATCH per vertex". The dispatch half of that is now addressable: `specializePredicate`
  // (item 1492) turns the megamorphic `matches` into a monomorphic closure, which measured 1.92x
  // on the structurally identical loop in `propertyCount`.
  //
  // `undefined` for any slot means that filter has no operator form, and the `fastAll` guard
  // below then keeps the original `matches` calls for the whole row rather than mixing the two —
  // a per-filter branch inside the loop would reintroduce the dispatch this removes.
  const fastRow = specializedRowTest(keys, preds);

  // Drive the FAR side where it is sound: one predicate test per far VERTEX, contributing that
  // vertex's whole degree, instead of one per EDGE with a vertex lookup to go with it.
  //
  // The comment above says the far-endpoint read costs ~17ns because those vertices "stay
  // cache-warm". That is true of the small unit fixture it was measured on and NOT of 200,000:
  // at bench scale the read is a random-order lookup and a cold pointer chase, and this row was
  // 130.1ms against native's 1.53ms. Measured over 1,000,000 edges (audit item 168):
  //
  //   selectivity          edge-driven   vertex-driven
  //   gt(44), ~50% pass        104.2ms         34.1ms   3.06x
  //   gt(85), 4.4% pass        101.7ms         29.8ms   3.41x
  //   gt(500), none pass       101.3ms         25.3ms   4.00x
  //
  // `out(T)` emits one traverser per traversed EDGE, so summing each far vertex's degree of
  // that type gives the identical total — the same argument the edge-driven walk relies on,
  // read from the other end. A COUNT is order-free, so nothing observable moves.
  //
  // RAISE PARITY comes free here, unlike the GQL twin (item 164): the predicate is evaluated for
  // exactly the vertices carrying at least one edge of the queried type — which is exactly the set
  // of far endpoints the edge walk visits. No vertex gains or loses an evaluation, so no fault
  // appears or disappears.
  //
  // CORRECTED at item 930: this comment used to give the reason as "`matches` can throw (a
  // cross-type comparison, mirroring TinkerPop's `ClassCastException`)". It cannot — every
  // ordering predicate in `predicates.ts` filters an incomparable or missing value out via a `NaN`
  // from `predCmp`, and `count-shortcut.test.ts` records two tests written to assert a throw that
  // both failed for that reason. The evaluated-set argument above is the real content and stands
  // on its own; the throw it invoked does not exist.
  //
  // CONSEQUENCE for the chain loops below, which is why this is worth keeping here: because no
  // predicate can fault, the written-order SHORT-CIRCUIT in `i < len && hit` is not observable —
  // evaluating every filter would be answer- AND fault-equivalent. It is kept because it is
  // strictly less work and because it matches the step-by-step walk, so a predicate that CAN fault
  // would not silently diverge. Item 930 proved this rather than asserting it: a mutant removing
  // the short-circuit SURVIVED all 844 tests, exactly as predicted.
  // Hoisted out of the per-vertex loop below for the reason `tallyFarEnds` records.
  const anyLabels = labelSets.length !== 0;

  const seeded = farSeek(filters, graph);

  // THE DENSE ARM (item 2897): with no index to seek and ONE edge type, read each far vertex's degree
  // from the remembered slot CSR — `len[slot]` of the REVERSE walk is exactly
  // `degreeOfTypes(adjTo|adjFrom, [T])` — instead of a `Map.get` + `.size` per vertex, which was 74% of
  // `V().out(T).has(k).count()` (29.3 ms at 200,000 vertices, while the 2-hop reversal on this CSR read
  // 20.3). A zero-degree slot is skipped BEFORE its filter, so only far vertices the walk reaches are
  // tested, the generic path's set exactly. SECOND ASK ONLY (`seenBefore`): a one-shot count never
  // builds, the policy every CSR rung shares (items 1983, 1889).
  if (
    seeded === undefined &&
    hop.labels.length === 1 &&
    seenBefore(graph, !forward, hop.labels[0])
  ) {
    return denseFilteredHopCount(chainCsrFor(graph, !forward, hop.labels), labelSets, keys, preds);
  }

  if (hop.labels.length === 1 || graph.multiTypeEdgeCount === 0) {
    let n = 0;

    // SEEK THE FAR END WHEN AN INDEX SERVES ONE OF ITS FILTERS (item 2829): the count is the hop degree summed
    // over far vertices passing every filter, and an indexed equality picks those out directly — every filter
    // still runs per candidate below, exactly as on the scan. `g.V().out('T').has('uid', k).count()` read
    // 257-563 us over 50,000 vertices for an answer that is one vertex's in-degree.
    for (const v of seeded ?? graph.vertices) {
      // THE VERTEX'S OWN BOX, not a hash of its id into the graph's map (item 591). This rung read
      // `edgesToByLabel.get(v.id)` while `startFilteredHopCount` three functions below has read
      // the box since it was written — one rung in this file learned the lesson and its neighbour
      // did not. Measured at 200,000 vertices / 1,000,000 edges, with the predicate in place:
      //
      //   edgesToByLabel.get(v.id) + predicate   32.86 ms
      //   v.adjTo + predicate                    18.29       1.80x
      //
      // and without the predicate 41.54 against 30.50. A string-keyed `Map.get` is ~190ns (item
      // 194) against ~30ns for the object (item 321), and the getter caches per vertex.
      const byType = forward ? v.adjTo : v.adjFrom;

      if (byType === undefined) {
        continue;
      }

      // ITEM-2126-PREDICATE-FIRST: the degree moved BELOW the predicate; see the note at `n += deg`.
      // THE FAR-END LABEL TESTS (item 1302), before the property chain. The ORDER between the two
      // groups is unobservable — neither a label test nor a `matches` can fault (item 930 proved
      // the latter by a mutant removing the short-circuit, which SURVIVED) — so this is a cost
      // choice, and it is the cheaper one only when the labels are selective. A label test is the
      // DEARER of the two per element: item 1294's probe prices `v.labels.has` at ~22.8 ns/v
      // against ~10.3 for a property read, because it is the same box chase plus a
      // `Set<string>.has` string hash. Labels first anyway, because a label is the more selective
      // test in every fixture here and the written order of the realistic spelling
      // (`out(T).hasLabel(X).has(k,p)`) puts it first.
      if (anyLabels && !passesLabels(v, labelSets)) {
        continue;
      }

      // The chain test is INLINE, not a call. Item 934 measured the call as the whole of the
      // 1->2 arity step: entering `allMatch` cost ~123 ns a VERTEX while the marginal filter
      // costs ~1.5 ns, and hoisting the test out of the call put a two-filter count back onto
      // its one-filter twin. Same `i < len && ok` shape `filterChainCount` has always used.
      let hit: boolean;

      if (fastRow !== undefined) {
        hit = fastRow(v.properties);
      } else if (width === 1) {
        hit = matches(p0, v.properties[k0]);
      } else if (width === 2) {
        hit = matches(p0, v.properties[k0]) && matches(p1, v.properties[k1]);
      } else if (width === 3) {
        hit =
          matches(p0, v.properties[k0]) &&
          matches(p1, v.properties[k1]) &&
          matches(p2, v.properties[k2]);
      } else {
        hit = true;

        for (let i = 0; i < width && hit; i += 1) {
          hit = matches(preds[i], v.properties[keys[i]]);
        }
      }

      if (!hit) {
        continue;
      }

      /*
       * **THE DEGREE IS COMPUTED HERE, BELOW THE PREDICATE, AND THE ORDER IS THE POINT** (item 2126).
       * It used to sit above the filters, so the dear half ran for EVERY vertex and the predicate's
       * selectivity was thrown away.
       *
       * THE TELL WAS A VACUOUS-PREDICATE CONTROL (item 570's instrument): `has(age, gt(-1))`, which
       * keeps every row, measured **32.4 ms against the real predicate's 31.9**. A predicate rejecting
       * half costing what one rejecting nothing costs means the cost is the ROUTE, not the rows.
       *
       * AND THE DEAR HALF IS `adjTo`, NOT THE PREDICATE. Reading each box's typed degree over 200,000
       * vertices / 1,000,000 edges: `adjFrom` 6.92 ms, `adjTo` **16.15** — 2.3x, and not the box read
       * (both boxes read in ~1.1 ms). A vertex's out-edges are created consecutively so its `adjFrom`
       * sets sit together; its IN-edges arrive from widely separated iterations, so `adjTo` is a cold
       * pointer chase. This rung drives the FAR side (item 168's 3x), so `out` reads the dear one.
       *
       * ANSWER- AND FAULT-EQUIVALENT. A degree-0 vertex contributes 0 either way, so the `deg === 0`
       * skip is an optimization, not semantics. The displaced comment said the old order "keeps the
       * evaluated set identical" — that argument exists to preserve FAULT parity with the edge-driven
       * walk, and item 930 established no `matches` can fault (a mutant removing the short-circuit
       * SURVIVED; two tests written to assert a throw both failed). With no faults possible the
       * evaluated set is unobservable, which is the same reason the label group may precede the
       * property chain two blocks above.
       *
       * THE NUMBER HERE IS FROM AN A/B OF THE REAL RUNG, not a micro-probe — this loop's own history
       * says why (item 591's inlined probe read 18.29 ms against the row's 42.2 and the difference was
       * not in the loop at all), and item 2125 repeated the mistake one tick before this one.
       */
      const deg = degreeOfTypes(byType, hop.labels);

      if (deg !== 0) {
        n += deg;
      }

      // REJECTED, with numbers (item 593). This row is 27.6x native after item 591, and the
      // obvious remaining lever is that the loop calls `degreeOfTypes` (which branches on
      // `labels.length` and then walks the array) plus two property reads off `filter`, once per
      // vertex, none of which varies per vertex. Hoisting `labels[0]` into a `only` constant,
      // inlining the single-type degree as `byType.get(only)?.size ?? 0`, and destructuring
      // `{ key, pred }` above the loop measured, over four alternated rounds with the order
      // reversed on alternate rounds, one case per process at 200,000 vertices / 1,000,000 edges:
      //
      //   out(K).has(age,gt(44)).count()     41.59 ms -> 41.17   1.01x
      //   in(K).has(age,gt(44)).count()      39.09    -> 37.76   1.04x
      //   out(K).has(age,gt(500)).count()    41.43    -> 40.89   1.01x
      //   out(K).has(city,'c7').count()      43.67    -> 41.48   1.05x
      //   five CONTROLS (hop count, dedupe, start-filtered, two-hop, values)  1.00-1.01x
      //
      // All inside this box's noise floor, so the call and the array walk are ~1-5% of the row,
      // not the headline. The estimate that sent me here was WRONG and worth recording: item
      // 591's probe measured an INLINED equivalent of this loop at 18.29ms against the row's
      // 42.2, and I read the 24ms difference as the cost of these calls. It is not in the loop
      // body at all — the probe simply is not this code. Second tick running that a micro-probe
      // mispriced a ratio; take ratios from an A/B of the real thing.
      //
      // What is left here is constant-factor: a JS property read and a predicate dispatch per
      // vertex against native's columnar read, which is item 566's layout ceiling rather than a
      // missing route. ~~The ORDER is already optimal~~ — **WRONG, AND ITEM 2126 MEASURED IT AT
      // 1.81-5.65x.** That sentence answers "can we test FEWER vertices?" (no, not without an index)
      // and reads as though it settled "in what order?", which it did not: the DEGREE was computed
      // above the predicate, so the dear half ran unconditionally and selectivity bought nothing. A
      // vacuous predicate costing what a real one costs (32.4 against 31.9) was the tell. The degree
      // now sits below the predicate — see the note at `n += deg`.
      //
      // Still true: without an index on the key every vertex with a matching edge must be tested, and
      // `seedForStep` already hands the indexed case to the index path.
    }

    return n;
  }

  // Several named types AND an edge carrying two of them: summing per-vertex buckets would
  // count that edge twice, so this stays on the edge-driven walk, which visits each edge once.
  const buckets = bucketsFor(hop.labels, graph);

  if (buckets === undefined) {
    return undefined;
  }

  // `tallyFarEnds` RATHER THAN A SECOND COPY OF THE WIDTH CHAIN (item 1302). This arm used to
  // spell out the same `width === 1/2/3/else` dispatch over `far.properties` that `tallyFarEnds`
  // already contains — two copies of one rule, which is the drift item 1282 recorded as the defect
  // and which the far-end label test would have made three. Collapsing them also took
  // `filteredHopCount` back under the complexity cap, the way item 993's `unrollSlots` extraction
  // did; a per-BUCKET call costs nothing per row, unlike the per-row call item 934 priced at ~65 ns.
  //
  // This arm is reached only for an UNTYPED hop on a graph carrying a multi-label edge — the far
  // driven arm above takes `labels.length === 1 || multiTypeEdgeCount === 0`, and `bucketsFor`
  // declines a multi-type hop whenever a two-type edge exists. A far vertex is therefore tested
  // once per incident edge here, which is strictly more evaluations than the far-driven arm and
  // still fault-equivalent.
  let n = 0;

  for (const bucket of buckets) {
    n += tallyFarEnds(bucket, forward, keys, preds, labelSets);
  }

  return n;
};

/** The ops {@link specializedRowTest} admits — see its note for the `eq` measurement. */
const ORDERING_OPS: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte']);

/**
 * ONE filter of a hop as a monomorphic closure over a property bag, or `undefined`
 * when any filter has no operator form and the caller should keep its `matches` calls.
 *
 * ITEM 1493. Item 593 chased this loop and recorded that "what is left here is constant-factor: a
 * JS property read and a predicate DISPATCH per vertex" — having measured the other levers
 * (hoisting `labels[0]`, inlining the single-type degree, destructuring the filter) at 1.01-1.05x
 * across four shapes and five controls, inside the noise. The dispatch half became addressable at
 * item 1492: `specializePredicate` replaces the megamorphic `matches` with a closure, which
 * measured 1.92x on the structurally identical loop in `propertyCount`.
 *
 * WIDTH 1 AND ORDERING OPS ONLY, AND THE WIDER ARMS WERE BUILT, MEASURED AND REMOVED. A
 * closure over the chain has to be ONE closure — a per-filter branch inside the loop would
 * reintroduce the dispatch this removes — so at width w it costs the wrapper call plus w closure
 * calls against w `matches` calls. At width 1 that trade wins; past it, it loses. Built wide
 * first, A/B'd, and cut back (200,000 vertices, FANOUT 2 scattered, 40 reps, two rounds, medians):
 *
 *     out(E).has(num,gt).count()                      52.95 -> 47.42   1.12x
 *     in(E).has(num,gt).count()                       50.39 -> 46.15   1.09x
 *     out(E).has(num,gt).has(m,gt).count()            48.52 -> 49.38   0.98x
 *     out(E).has(num,gt).has(m,gt).has(s,gt).count()  49.22 -> 55.93   0.88x  <- 1.14x WORSE
 *     out(E).has(s,eq).count()                        54.14 -> 56.50   0.96x
 *     four controls (hop rows, values, label rows, node count)         flat
 *
 * The `eq` row is the same story from the other side and agrees with item 1492's finding: `eq` is
 * a 2-call chain (`valueEq` + `===`) where `gt` is 4, so there is less dispatch to remove than the
 * wrapper costs. Specializing `eq` here is a LOSS, not a smaller win.
 *
 * `specializePredicate` is the right place to ask what a predicate CAN be; this is the right place
 * to ask whether it is worth it at this call site.
 *
 * It takes the PROPERTY BAG rather than the vertex, so this is usable from the edge-driven loops
 * (which hold an `Edge`) as well as the vertex-driven ones.
 */
// Exported for its OWN test, not for a caller. It is a pure ROUTE predicate: every answer it
// changes is answer-equivalent, so the differential suites cannot see a mutant in it
// (`perf-gate-needs-its-own-test`), and the arithmetic of "which shapes is this worth for" is
// exactly what the A/B above established and what a later change could silently widen.
export const specializedRowTest = (
  keys: readonly string[],
  preds: readonly Predicate[],
): ((props: Record<string, unknown>) => boolean) | undefined => {
  if (keys.length !== 1 || !ORDERING_OPS.has(preds[0].op)) {
    return undefined;
  }

  const [k0] = keys;
  const f0 = specializePredicate(preds[0]);

  return f0 === undefined ? undefined : (props) => f0(props[k0]);
};

/**
 * One vertex's degree across the hop's edge types, given its row of the adjacency index. An
 * EMPTY type list means an untyped hop and so every type — reached only where no edge carries
 * two types, which is what makes summing the buckets safe.
 */
const degreeOfTypes = (
  byType: ReadonlyMap<string, ReadonlySet<Edge>>,
  types: readonly string[],
): number => {
  let deg = 0;

  if (types.length === 0) {
    for (const set of byType.values()) {
      deg += set.size;
    }

    return deg;
  }

  // A SINGLE-TYPE FAST PATH HERE IS REFUTED (item 1546). This function is **25.8% of
  // `hopcount3`'s profile** — the largest row in `bench:gremlin` — and `out(T)` names exactly one
  // type, so skipping the loop for `types.length === 1` looks free:
  //
  //     if (types.length === 1) return byType.get(types[0])?.size ?? 0;
  //
  // Measured NULL at 200,000 vertices, p25 of 10 reps, arm asserted in the bundle:
  //
  //     PRE   214.59 / 217.90 / 221.13 ms     median 217.90
  //     POST  212.64 / 222.60               median ~217.6
  //
  // So the 25.8% is the `Map.get` plus `.size` themselves, not the loop setup around them — V8
  // already handles `for...of` over a one-element array. The remaining lever would be a per-vertex
  // per-type degree CACHE, which is index-shaped, and that family is the one
  // `no-dense-vertex-ordinal` records as BUILT AND DISQUALIFIED (deletes 6.18x/11.34x under churn).
  for (const t of types) {
    deg += byType.get(t)?.size ?? 0;
  }

  return deg;
};

/**
 * The edge buckets `out(labels)` / `in(labels)` traverse, or `undefined` when
 * iterating them would not visit each edge exactly once.
 *
 * Same soundness condition as `adjacentCount`: a two-type edge sits in two
 * buckets, so summing across types would visit it twice while the walk yields it
 * once.
 */
const bucketsFor = (
  labels: readonly string[],
  graph: Graph,
): readonly Iterable<Edge>[] | undefined => {
  if (labels.length === 0) {
    return [graph.edges];
  }

  if (labels.length > 1 && graph.multiTypeEdgeCount !== 0) {
    return undefined;
  }

  return labels.map((l) => graph.edgesByLabel.get(l) ?? new Set<Edge>());
};

/**
 * `V().hasLabel(L).has(k, pred).count()` and any other chain of VERTEX FILTERS — tallied over the
 * best source instead of run through the traverser pipeline.
 *
 * WHY. `vertexStepCount` above answers `V()` plus ONE step; two steps fell to the pipeline, and a
 * step that filters NOTHING is enough to get there. Measured at 200,000 vertices all carrying
 * `Person`, one case per process (item 537):
 *
 * ```text
 *   V().has(age, gt(44)).count()                      2.37 ms   11.9 ns a vertex   the tally
 *   V().has().has().count()                           6.25      31.2               the pipeline
 *   V().has().has().has().count()                     8.01      40.1
 *   V().hasLabel('Person').has(age, gt(44)).count()  19.27      96.4
 *   V().hasLabel().hasLabel().has().count()          25.83     129.1
 * ```
 *
 * So the pipeline costs ~40-50 ns a vertex PER STEP — item 234 measured the same thing as "3.3x of
 * that row is the pipeline, not the predicate: a traverser allocated per vertex to be filtered and
 * discarded". A redundant `hasLabel` is a 4.4x tax for excluding nothing, and the GQL engine
 * charges nothing for the same redundancy (item 536 measured `MATCH (n:Person) WHERE …` at 4.40 ms
 * against 4.41 unlabelled), so this is the surface that was behind.
 *
 * THE SOURCE. A `hasLabel` naming exactly ONE label is read off that label's bucket, so the tally
 * is O(bucket) rather than O(V). A multi-label `hasLabel` is an OR over buckets a vertex may sit
 * in several of, so it stays a predicate here.
 *
 * That used to add "— `labelledCount` declines it for the same reason", and since item 1382 it
 * does NOT: `labelledCount` now counts the UNION. The decline HERE still stands on its own, because
 * this is a SOURCE for a tally that must then visit each element once, and a union COUNT does not
 * hand you an enumeration to visit. The citation was the stale half, not the decline.
 *
 * SOUNDNESS. Every admitted step is a TOTAL predicate: `matches` returns false for a missing or
 * incomparable value rather than throwing, and a label test cannot fault. So evaluating all of
 * them over every vertex of the source raises exactly what the pipeline raises (nothing), and the
 * conjunction's order is unobservable — the same argument `propertyCount` makes, and the reason
 * this can tally rather than having to mirror the pipeline's short-circuit.
 *
 * It DECLINES when any `has` could seed an index, which is `propertyCount`'s load-bearing
 * condition: `countShortcut` runs before `seedFromIndex`, so a tally that scanned anyway would
 * answer in O(V) where a seek answers in O(matches) — item 149's failure, a fast path losing an
 * index.
 *
 * TWO MUTANTS SURVIVE and both are answer-preserving, recorded rather than left unexplained:
 * re-testing the label that already seeded the bucket is redundant work for the same count, and
 * admitting a ONE-step chain would duplicate `vertexStepCount` rather than contradict it (the
 * tally and the bucket read agree for both single-step kinds). `mid.length < 2` stays so the
 * single-step arm keeps its own, cheaper answer.
 */
const filterChainCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  if (mid.length < 2) {
    return undefined;
  }

  /*
   * `V().values(k).dedupe().count()` IS DISPATCHED FROM HERE RATHER THAN FROM `countShortcut`, and
   * the reason is a `complexity` cap, not taste: that function sits at 35 and a new branch took it to 36.
   * Folding the check into its `mid.length === 2` path instead would have been a SILENT ROUTE CHANGE —
   * a two-step mid that declines these rungs must keep falling through to the later ones, and an early
   * `return … ?? …` would have stopped it. This function already owns two-step mids, so the case belongs
   * here and `countShortcut` gains nothing.
   */
  const valuesDeduped = valuesDedupeCount(mid, graph);

  if (valuesDeduped !== undefined) {
    return valuesDeduped;
  }

  const labelTests: (readonly string[])[] = [];
  const propTests: Extract<Step, { kind: 'has' }>[] = [];

  for (const step of mid) {
    if (step.kind === 'hasLabel') {
      labelTests.push(step.labels);
      continue;
    }

    const asHas = asHasFilter(step);

    if (
      asHas === undefined ||
      seekWorthTaking(asHas, graph.vertexPropertyIndex, graph.verticesById.size)
    ) {
      return undefined;
    }

    propTests.push(asHas);
  }

  // The first SINGLE-label test becomes the source; the rest stay predicates.
  const seedAt = labelTests.findIndex((ls) => ls.length === 1);
  const source: Iterable<Vertex> =
    seedAt === -1
      ? graph.verticesById.values()
      : (graph.verticesByLabel.get(labelTests[seedAt][0]) ?? EMPTY_VERTICES);
  let n = 0;

  for (const v of source) {
    let ok = true;

    for (let i = 0; i < labelTests.length && ok; i += 1) {
      ok = i === seedAt || hasAnyLabel(v.labelSet, labelTests[i]);
    }

    for (let i = 0; i < propTests.length && ok; i += 1) {
      ok = matches(propTests[i].pred, v.properties[propTests[i].key]);
    }

    if (ok) {
      n += 1;
    }
  }

  return n;
};

const EMPTY_VERTICES: readonly Vertex[] = [];

/** The two vertex-filter steps these tallies admit: a label test and a property predicate. */
export type VertexFilter =
  | Extract<Step, { kind: 'hasLabel' }>
  | Extract<Step, { kind: 'has' }>
  // Item 3597: `hasNot(k…)`, kept as itself rather than converted to a value predicate. It keeps a vertex exactly when
  // NONE of the keys is in the bag (`dispatch.ts`'s `k in bag`), and NOT `value === undefined`: a stored `undefined` is
  // in the bag, and what that means is item 2916's open owner question, which this must not decide.
  | Extract<Step, { kind: 'hasNot' }>;

/**
 * A step as a vertex filter: `hasLabel` and (item 3597) a `hasNot` with keys as themselves, `has` / single-key `hasKey`
 * through `asHasFilter`. `undefined` for anything else.
 */
export const asVertexFilter = (step: Step): VertexFilter | undefined => {
  if (step.kind === 'hasLabel' || (step.kind === 'hasNot' && step.keys.length > 0)) {
    return step;
  }

  return asHasFilter(step);
};

/** One vertex filter's test, with the generic steps' own rules (item 3597 centralizes the sites that inlined it). */
export const passesVertexFilter = (v: Vertex, f: VertexFilter): boolean => {
  if (f.kind === 'hasLabel') {
    return hasAnyLabel(v.labelSet, f.labels);
  }

  if (f.kind === 'hasNot') {
    return !hasSomeKey(v.properties, f.keys);
  }

  return matches(f.pred, v.properties[f.key]);
};

/**
 * `V().hasLabel(L).out(T).count()` — a hop whose START is filtered, counted as the degree sum
 * over the surviving starts.
 *
 * THE WORST SPELLING CLIFF THIS SURFACE HAD. `vertexStepCount` answers `V().out(T).count()` from
 * the edge bucket — O(1) — and `filteredHopCount` answers a filter AFTER the hop. A filter BEFORE
 * one had no arm at all, so it ran the pipeline. Measured at 100,000 vertices / 500,000 edges,
 * one case per process (item 539):
 *
 * ```text
 *   V().out('KNOWS').count()                         0.00 ms   the edge bucket's size
 *   V().hasLabel('Person').out('KNOWS').count()     96.36      500,000 traversers
 * ```
 *
 * Every vertex carries `Person`, so the label excludes nothing and the two ask the same question.
 * An O(1) read against a 96 ms walk is the bug class this repo is named after, and the GQL surface
 * has had the start-filtered hop count since item 206.
 *
 * `out(T)` emits one traverser per traversed EDGE, so the total is Σ the T-degree of the surviving
 * starts — the same argument `adjacentCount` makes, restricted to a subset of the starts. A COUNT
 * is order-free, so nothing observable moves.
 *
 * MULTI-TYPE needs `adjacentCount`'s guard: summing `out(a, b)` across buckets would count an edge
 * carrying both types twice, while the walk yields it once.
 *
 * RAISE PARITY is the condition that shapes the source. `matches` can throw (a cross-type
 * comparison, mirroring TinkerPop's `ClassCastException`), and the pipeline evaluates each filter
 * only on the elements the EARLIER filters passed. So the filters are applied here in written
 * order with a short circuit, and the label bucket may only be the source when its `hasLabel` is
 * FIRST — where the bucket is exactly that step's survivors. A `has` ahead of a `hasLabel` must
 * therefore be evaluated over every vertex, which is what the pipeline does.
 *
 * It DECLINES on a seedable `has` for `propertyCount`'s reason: `countShortcut` runs before
 * `seedFromIndex`, so a tally that scanned anyway would lose an index (item 149).
 *
 * ONE MUTANT SURVIVES and is answer-preserving: not slicing the seeded `hasLabel` out of `rest`
 * re-tests the label the bucket already guarantees — redundant work for the same count. Recorded
 * rather than left unexplained. The other five are caught: `both` admitted, the direction
 * ignored, the filters disjoined, the index decline removed, and a MULTI-label allowed to seed a
 * single bucket (which drops every vertex carrying only the second label).
 */
/**
 * A hop step. `both` IS ADMITTED since item 1091 — the self-loop reason the rungs above used to
 * give was refuted at item 1087 — but it is answered by {@link bothChainCount}, NOT by widening
 * the `out`/`in` arms below.
 *
 * THAT SPLIT IS MEASURED, not stylistic. The first cut generalized the shared arms with a
 * `hopBoxes(v, hop)` helper and a `hopDegree` call: the target went 6197 -> 82 ms, and the
 * `out.out` CONTROL — a shape the change cannot reach — went **46.76 -> 72.19 (1.54x SLOWER)**,
 * with `hasLabel(P).out.out` 47.29 -> 73.65. A one-element array per vertex and a call where a
 * box read used to be inlined was enough. Items 159 (1.6x) and 1033 (~2x on three unreachable
 * shapes) had both already measured this effect in this file.
 */
type HopStep = Extract<Step, { kind: 'out' | 'in' | 'both' }>;

/**
 * `V().<filters>.out(T).out(T)….count()` — a CHAIN of two or more hops, counted by propagating
 * FRONTIER MULTIPLICITIES instead of running one traverser per path (item 574).
 *
 * `startFilteredHopCount` above answers the one-hop case as a degree sum. Two hops had no rung at
 * all, and the shape is common: it is what `out().out().count()` and `repeat(out()).times(2)`
 * both are. Priced at 40,000 vertices / 120,000 edges, one case per process:
 *
 *   V().hasLabel(P).out(T).count()               ts   0.01ms   nv 0.11   the existing rung
 *   V().hasLabel(P).out(T).out(T).count()           139.85        0.41   341x, no rung
 *
 * THE ALGORITHM. A plain `out()` chain is a WALK — no edge or vertex uniqueness — so the number
 * of paths reaching a vertex is all that matters, not which paths they were. Carry a multiplicity
 * per frontier vertex and push it along each edge: O(k · E) edge visits for k hops, whatever the
 * path count. Item 574's `times(3)` case is 1,080,000 paths over 120,000 edges, so the saving
 * grows with depth.
 *
 * The LAST hop needs no map — a frontier vertex contributes `multiplicity × degree`, so it is a
 * degree sum exactly as the one-hop rung is. That keeps k = 2 to one propagation pass plus an
 * O(1) read per surviving vertex.
 *
 * SOUNDNESS, two conditions both borrowed from the rungs above:
 *
 * - ~~**`out`/`in` only, never `both`.**~~ **`both` IS ADMITTED since item 1091**, by
 *   {@link bothChainCount} rather than by widening the arms here — a `both` hop's degree is the
 *   sum over both boxes, so a self-loop counts twice, which is what `both()` yields. The arms
 *   below still see `out`/`in` only, and `HopStep` records the 1.54x the alternative cost.
 * - **A multi-label hop declines when the graph holds a multi-type edge** (`multiTypeEdgeCount`).
 *   Such an edge sits in two buckets, so iterating across types visits it twice where the walk
 *   yields it once. Item 573 shipped exactly that bug on the GQL side and the suite caught it.
 */
/**
 * The SHAPE half of {@link hopChainCount}: split `mid` into leading vertex filters and a
 * trailing run of hops, and refuse anything the arithmetic cannot carry.
 *
 * Its own function because `hopChainCount` sits on the complexity gate — inline, the two halves
 * read 43 against a maximum of 35. The same split `tallyGroupShapes` and `genQuantifiedGroup`
 * make, and the same reason.
 */
/**
 * `hopChainCount` asked again with the chain reversed, or `undefined` when the shape is not one
 * `reversedTrailChain` rewrites (item 2130).
 *
 * **HOISTED FOR THE COMPLEXITY CAP, WHICH THIS MAKES THE NINTH TIME IN THE TWO ENGINES.** Inlining the
 * two branches at the call site took `countShortcut` to 36 against a cap of 35. `bun run lint` is a gate,
 * so the branch moves rather than the cap.
 */
const reversedTrailCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  const reversed = reversedTrailChain(mid);

  return reversed === undefined ? undefined : hopChainCount(reversed, graph, true);
};

/**
 * `[out, out, has]` rewritten as `[has, in, in]` — the same count read from the other end, or `undefined`
 * when the shape is not a hop run followed by vertex filters (item 2130).
 *
 * Exported for its own unit test: this is a ROUTE rewrite, so both spellings answer identically either
 * way and every behavioural test in this package is blind to a mutant of it.
 */
export const reversedTrailChain = (mid: readonly Step[]): Step[] | undefined => {
  let i = 0;

  // `both` is deliberately not accepted: its reverse is itself, so the rewrite would be a no-op that
  // re-enters `hopChainCount` with the same shape.
  while (i < mid.length && (mid[i].kind === 'out' || mid[i].kind === 'in')) {
    i += 1;
  }

  const hops = mid.slice(0, i);
  const trail = mid.slice(i);

  // Two hops minimum (one hop is `filteredHopCount`'s shape and it already drives the far side), and at
  // least one trailing filter — with none, the unreversed call above already answered it.
  if (hops.length < 2 || trail.length === 0) {
    return undefined;
  }

  // THROUGH `asHasFilter` (item 2896), like the six detectors item 1283 converted: `has(k)` builds a
  // `hasKey`, and testing the RAW kind here declined it. `out x3 .has(k).count()` read 1120.7 ms against
  // 4.0 for `has(k, gt(-1))`, the same rows, 280x, because this was the seventh copy item 1283 missed.
  const filters: Step[] = [];

  for (const step of trail) {
    const vf = asVertexFilter(step);

    if (vf === undefined) {
      return undefined;
    }

    filters.push(vf);
  }

  const flipped: Step[] = [];

  for (let h = hops.length - 1; h >= 0; h -= 1) {
    const hop = hops[h];

    flipped.push({ ...hop, kind: hop.kind === 'out' ? 'in' : 'out' } as Step);
  }

  return [...filters, ...flipped];
};

const hopChainShape = (
  mid: readonly Step[],
  graph: Graph,
  seekStart = false,
):
  | { hops: HopStep[]; source: Iterable<Vertex>; rest: VertexFilter[]; unfiltered: boolean }
  | undefined => {
  // Split `mid` into a leading run of vertex filters and a trailing run of hops. The hops are
  // COLLECTED rather than sliced, because a `kind` test in this loop does not narrow a later
  // `mid.slice(...)` for the type checker.
  const hops: HopStep[] = [];
  let split = mid.length;

  for (let i = mid.length - 1; i >= 0; i -= 1) {
    const step = mid[i];

    if (step.kind !== 'out' && step.kind !== 'in' && step.kind !== 'both') {
      break;
    }

    hops.unshift(step);
    split = i;
  }

  const filters = mid.slice(0, split);

  // One hop is `startFilteredHopCount`'s shape, and it is tried first — this rung must not
  // change what that one answers.
  if (hops.length < 2) {
    return undefined;
  }

  // `!== 1`, NOT `> 1`. Exactly one wanted label is unconditionally safe: an edge sits in that
  // bucket once. ZERO labels (`out()`) iterates EVERY bucket, so a multi-type edge is visited
  // once per label it carries — the same hazard as several labels, and the guard above this one
  // read `> 1` until the sweep found 13 divergences, every one of them an `out()` at depth 2 or
  // more. `out(T,U)` was never among them, because that case the narrow guard did catch.
  //
  // Item 573 shipped this exact bug on the GQL side one tick ago. Twice in two ticks is not bad
  // luck: a per-label bucket sum is only a degree when the wanted set is a single bucket.
  for (const hop of hops) {
    if (hop.labels.length !== 1 && graph.multiTypeEdgeCount !== 0) {
      return undefined;
    }
  }

  const vfilters: VertexFilter[] = [];

  for (const step of filters) {
    const vf = asVertexFilter(step);

    if (vf === undefined) {
      return undefined;
    }

    // A seekable `has` is the index's job, not this rung's — the same refusal the one-hop
    // rung makes, so the two cannot disagree about which shapes they take.
    if (
      !seekStart &&
      vf.kind === 'has' &&
      seekWorthTaking(vf, graph.vertexPropertyIndex, graph.verticesById.size)
    ) {
      return undefined;
    }

    vfilters.push(vf);
  }

  // A REVERSED trailing chain (item 2838) is never seeded by the executor — the plan it came from still has its
  // filter at the far end — so declining a seekable start here sent `V().out()x4.has('uid', k).count()` to path
  // enumeration: 2.3 s indexed against 0.43 ms unindexed. Seed it from the index; every filter stays in `rest`.
  const seeked = seekStart
    ? farSeek(
        vfilters.filter((f): f is Extract<Step, { kind: 'has' }> => f.kind === 'has'),
        graph,
      )
    : undefined;

  if (seeked !== undefined) {
    return { hops, source: seeked, rest: vfilters, unfiltered: false };
  }

  const [first] = vfilters;
  const canSeed = first?.kind === 'hasLabel' && first.labels.length === 1;
  const source: Iterable<Vertex> =
    first?.kind === 'hasLabel' && first.labels.length === 1
      ? (graph.verticesByLabel.get(first.labels[0]) ?? EMPTY_VERTICES)
      : graph.verticesById.values();
  const rest = canSeed ? vfilters.slice(1) : vfilters;

  // `unfiltered` means the source set is EVERY vertex, which is what lets the two-hop arm skip
  // the edges entirely (item 590). A vacuous `hasLabel` has already been dropped upstream by
  // `dropVacuousLabels`, so "no filter steps" really does mean every vertex.
  return { hops, source, rest, unfiltered: filters.length === 0 };
};

/**
 * A hop chain containing at least one `both` (item 1091).
 *
 * WHY A SEPARATE FUNCTION. `both` could be folded into `hopChainCount`'s arms with a box-list
 * helper, and that was built and measured: the target improved 75x and the `out.out` control
 * REGRESSED 1.54x. So the two live apart and `out`/`in` keep the code they had.
 *
 * TINKERPOP 3.7.3 SETTLES THE ARITHMETIC, on `a->b`, `b->c` and a SELF-LOOP on `a`:
 *
 *   both 6   both.both 14   both.both.both 34   P both.both 12   both.out 8   out.both 6
 *
 * A `both` hop's degree is the sum over BOTH boxes, so a loop counts twice — which is exactly what
 * `both()` yields, and the degree inner product reproduces all six: `3*3 + 2*2 + 1*1 = 14`,
 * `3*2 + 2*1 + 1*0 = 8` for `both.out`, `1*3 + 1*2 + 1*1 = 6` for `out.both`. The two MIXED cases
 * differ (8 against 6), which is why both were checked — a symmetric implementation gets one wrong.
 *
 * THE PRIZE, at 200,000 vertices x degree 5, against the forced-`identity()` decline that IS the
 * route this replaces: `both.both` 6241 -> 82 ms, `both.both.both` 47,842 -> 748 ms.
 */
const bothChainCount = (
  hops: readonly HopStep[],
  source: Iterable<Vertex>,
  rest: readonly VertexFilter[],
  unfiltered: boolean,
  graph: Graph,
): number => {
  // TWO HOPS FROM EVERY VERTEX IS A DEGREE INNER PRODUCT, for `hopChainCount`'s own reason
  // (item 590): every traversal of the first hop arrives at some `w`, and the ways to arrive are
  // a degree of `w`. A `both` hop arrives and departs along the same pair of boxes, so its two
  // factors coincide — which is why `both.out` and `out.both` come out different.
  if (unfiltered && hops.length === 2) {
    const [h0, h1] = hops;
    let total = 0;

    for (const w of graph.verticesById.values()) {
      const arrive = chainDegree(w, h0, true);

      total += arrive === 0 ? 0 : arrive * chainDegree(w, h1, false);
    }

    return total;
  }

  // Otherwise carry a multiplicity per frontier vertex and push it along each traversal, then
  // finish with a degree sum. ONE implementation for every remaining depth: a `both` chain was
  // 6.2 s and 48 s before this, so there is nothing to gain from the extra two-hop arm
  // `hopChainCount` keeps, and a second copy of the walk is a second thing to get wrong.
  // Item 3509 TRIED a two-hop arm here with no frontier map (each passing start adding, per first-hop traversal, the
  // second hop's departure degree at the far end). It cut AZ14 `hasLabel(Q).both().both().count()`'s objects 3x and
  // made it SLOWER, 205 -> 360-375 ms: it recomputes a far vertex's degree (two box lookups) once per EDGE reaching it,
  // where the map walk below computes it once per distinct vertex. Do not re-attempt without a per-vertex degree memo.
  let cur = new Map<Vertex, number>();

  for (const v of source) {
    if (passesRest(v, rest)) {
      cur.set(v, 1);
    }
  }

  for (let h = 0; h < hops.length - 1; h += 1) {
    const hop = hops[h];
    const next = new Map<Vertex, number>();

    // Item 3509: by KEYS, not `[v, m]` entries (an array per element, item 3040).
    for (const v of cur.keys()) {
      const m = cur.get(v)!;
      // `undefined` for a direction this hop does not take, so `out` and `in` walk one box and
      // `both` walks two — and a self-loop, sitting in both, is pushed twice.
      const from = hop.kind === 'in' ? undefined : v.adjFrom;
      const to = hop.kind === 'out' ? undefined : v.adjTo;

      if (from !== undefined) {
        for (const set of hop.labels.length === 0 ? from.values() : bucketsOf(from, hop.labels)) {
          for (const e of set) {
            next.set(e.to, (next.get(e.to) ?? 0) + m);
          }
        }
      }

      if (to !== undefined) {
        for (const set of hop.labels.length === 0 ? to.values() : bucketsOf(to, hop.labels)) {
          for (const e of set) {
            next.set(e.from, (next.get(e.from) ?? 0) + m);
          }
        }
      }
    }

    cur = next;
  }

  const lastHop = hops[hops.length - 1];
  let total = 0;

  for (const v of cur.keys()) {
    total += cur.get(v)! * chainDegree(v, lastHop, false);
  }

  return total;
};

/** Item 3509: does `v` pass every filter after the seeded label (the walk's own start test)? */
const passesRest = (v: Vertex, rest: readonly VertexFilter[]): boolean => {
  for (const step of rest) {
    const ok = passesVertexFilter(v, step);

    if (!ok) {
      return false;
    }
  }

  return true;
};

/**
 * `v`'s degree along one hop of a `both`-bearing chain: the sum over both boxes for `both`, so a
 * self-loop counts twice, and one box for `out`/`in`.
 *
 * `reverse` asks instead how many traversals of `hop` LAND on `v` — its in-edges for an `out` hop
 * and its out-edges for an `in` hop. For `both` the two questions coincide.
 *
 * Only `bothChainCount` calls this; the `out`/`in` arms read their box inline exactly as before.
 */
const chainDegree = (v: Vertex, hop: HopStep, reverse: boolean): number => {
  if (hop.kind === 'both') {
    return (
      (v.adjFrom === undefined ? 0 : degreeOfTypes(v.adjFrom, hop.labels)) +
      (v.adjTo === undefined ? 0 : degreeOfTypes(v.adjTo, hop.labels))
    );
  }

  const box = (hop.kind === 'out') !== reverse ? v.adjFrom : v.adjTo;

  return box === undefined ? 0 : degreeOfTypes(box, hop.labels);
};

/**
 * `V()[…filters] out(T) …filters out(U) .count()` — a filter BETWEEN two hops.
 *
 * ITEM 1602: THIS SHAPE FELL OFF THE END OF EVERY RUNG, and the hole was invisible because all
 * four of its neighbours are answered in closed form. Measured on 20,000 vertices / 80,000 edges,
 * one shape per process, against the identical GQL question:
 *
 * ```text
 *    V().hasLabel(U).out(E).count()                      3836 ns     closed form
 *    V().hasLabel(U).out(E).has(team,eq).count()       491165        closed form (filteredHopCount)
 *    V().hasLabel(U).has(team,eq).out(E).count()       500554        closed form (startFiltered…)
 *    V().hasLabel(U).out(E).out(E).count()               — —         closed form (hopChainCount)
 *    V().hasLabel(U).out(E).has(team,eq).out(E).count() 16912372     THE PIPELINE
 * ```
 *
 * against GQL's `(a:User)-[:E]->(b:User)-[:E]->(c:User) WHERE b.team = $v` at **520466 ns — 32x**.
 * `countShortcut` was confirmed returning `undefined` for this shape and a number for all four
 * neighbours before anything was built, which is what made it a hole rather than a guess, and a
 * profile of the fallback is 54.9% `generatorResume` plus 18.5% the hop generator — the traverser
 * chain, which is what a closed form removes.
 *
 * WHY IT IS DISJOINT FROM ITS FOUR SIBLINGS BY CONSTRUCTION, which is the condition for adding a
 * rung at all: `startFilteredHopCount` requires the hop LAST, `filteredHopCount` requires it FIRST,
 * `bothFilteredHopCount` takes exactly ONE hop, and `hopChainShape` collects only a TRAILING run of
 * hops and so declines the moment a filter follows one. This requires at least one filter STRICTLY
 * BETWEEN two hops, which none of them accepts.
 *
 * NO MULTIPLICITY MAP AND NO MULTIPLICITY ARGUMENT, unlike `hopChainCount`'s three-hop arm: the
 * walk visits each first-hop traverser separately and tests `w` per ARRIVAL, exactly as the
 * pipeline does, so arriving twice at one vertex is filtered twice and counted twice. That is why
 * this reuses the two-hop no-map shape, which `hopChainCount` measured at 26.83/24.26/25.89 ms
 * against a map's 33.56/33.00/31.70.
 *
 * THE MULTI-TYPE GUARD IS REPLICATED, NOT REASONED ABOUT AFRESH. `degreeOfTypes` sums the per-type
 * buckets, which is a degree only when the wanted set is ONE bucket — `hopChainShape`'s own note
 * records 13 divergences from getting this wrong, every one an untyped `out()` at depth ≥ 2, and
 * that `!== 1` (not `> 1`) is the correct test because `out()` iterates every bucket and visits a
 * multi-type edge once per label.
 *
 * A SEEKABLE INTERIOR `has` IS NOT REFUSED, where the leading filters still are, and the
 * asymmetry is deliberate. The siblings refuse a seekable `has` because `countShortcut` runs before
 * `seedFromIndex` and a tally that scanned would preempt the seek — but a seek seeds the SOURCE, and
 * no route seeds from the MIDDLE of a walk (`seedForStep` reads the source step). So refusing here
 * would decline the shape on an indexed graph and gain nothing; `interior-seek` in
 * `gremlin-interleaved-hop-count.test.ts` pins the answer with the index present.
 *
 * `both` IS DECLINED on either hop. `chainDegree` exists for that case and the unfiltered chain
 * uses it, but `both` plus the bucket-sum guard is precisely where the divergences above lived, so
 * the first version of this rung takes the shape that was measured. `V().both(T).has(…).both(T)`
 * keeps falling through as it does today.
 */
/**
 * `trailingFilteredHopChainCount`'s SHAPE, parsed. Its own function for the reason `hopChainShape`
 * is: inlined, the two halves took the rung to a complexity of 36 against a limit of 35 — the same
 * wall, and the same way out.
 */
const trailingHopChainShape = (
  mid: readonly Step[],
  graph: Graph,
):
  | {
      h0: Extract<Step, { kind: 'out' | 'in' }>;
      h1: Extract<Step, { kind: 'out' | 'in' }>;
      lead: { source: Iterable<Vertex>; rest: VertexFilter[] };
      interior: { source: Iterable<Vertex>; rest: VertexFilter[] };
      trailing: { source: Iterable<Vertex>; rest: VertexFilter[] };
    }
  | undefined => {
  // `[hop, hop, filter]` at the very least.
  if (mid.length < 3) {
    return undefined;
  }

  // The two hops, scanning forward. Everything before the first is a lead filter, everything
  // between them interior, everything after the second trailing.
  const hops: number[] = [];

  for (let i = 0; i < mid.length && hops.length < 2; i += 1) {
    const step = mid[i];

    if (step.kind === 'both') {
      return undefined;
    }

    if (step.kind === 'out' || step.kind === 'in') {
      hops.push(i);
    }
  }

  if (hops.length !== 2 || hops[1] === mid.length - 1) {
    // `hops[1] === mid.length - 1` is REDUNDANT TODAY (mutation: removing it survived), for two
    // independent reasons — this rung is listed AFTER `interleavedHopChainCount` and
    // `hopChainCount`, which answer every untrailed shape first; and an EMPTY trailing filter list
    // would make the walk compute the same number anyway, just without the closed form those rungs
    // use. It stays as the statement of what this rung is FOR.
    return undefined; // not two hops, or nothing trails the second
  }

  /**
   * No THIRD hop: this rung is the two-hop shape, and a deeper chain keeps the pipeline.
   *
   * ALSO REDUNDANT TODAY, and mutation says so rather than my reading it: removing this loop
   * SURVIVED, because a hop in the trailing run reaches `asVertexFilters` below and is refused
   * there — it is neither a `hasLabel` nor an `asHasFilter`. Kept for the reason
   * `specializeSingleProp` keeps its two unreachable guards: it states the rung's ARITY where a
   * reader looks for it, at one pass over a handful of steps PER QUERY. Item 475's rule is that a
   * surviving mutant on a new guard means "redundant" as readily as "untested", and the two have
   * opposite fixes.
   */
  for (let i = hops[1] + 1; i < mid.length; i += 1) {
    const k = mid[i].kind;

    if (k === 'out' || k === 'in' || k === 'both') {
      return undefined;
    }
  }

  const h0 = mid[hops[0]] as Extract<Step, { kind: 'out' | 'in' }>;
  const h1 = mid[hops[1]] as Extract<Step, { kind: 'out' | 'in' }>;

  if ((h0.labels.length !== 1 || h1.labels.length !== 1) && graph.multiTypeEdgeCount !== 0) {
    return undefined;
  }

  const lead = asVertexFilters(mid.slice(0, hops[0]), graph, {
    seed: false,
    refuseSeekable: true,
  });
  const interior = asVertexFilters(mid.slice(hops[0] + 1, hops[1]), graph, {
    seed: false,
    refuseSeekable: false,
  });
  // The TRAILING run is what the walk iterates, so its leading `hasLabel` is worth seeding from.
  const trailing = asVertexFilters(mid.slice(hops[1] + 1), graph, {
    seed: true,
    refuseSeekable: false,
  });

  if (lead === undefined || interior === undefined || trailing === undefined) {
    return undefined;
  }

  return { h0, h1, lead, interior, trailing };
};

/**
 * How many `h0`-traversals land on `node`: a DEGREE when nothing narrows the starts, a per-edge
 * count when a lead filter does.
 *
 * Its own function to flatten the walk below, which nested six blocks deep inline against a limit
 * of five — and because it is the one place the `anyStart` split lives, so the two arms cannot
 * drift.
 */
const arrivalsAt = (
  node: Vertex,
  h0: Extract<Step, { kind: 'out' | 'in' }>,
  lead: readonly VertexFilter[],
  anyStart: boolean,
): number => {
  const fwd0 = h0.kind === 'out';
  // Arrivals along an `out` hop reach `node` by way of its IN-edges, an `in` hop by its OUT-edges.
  const box0 = fwd0 ? node.adjTo : node.adjFrom;

  if (box0 === undefined) {
    return 0;
  }

  if (anyStart) {
    return degreeOfTypes(box0, h0.labels);
  }

  let arrivals = 0;

  for (const set of h0.labels.length === 0 ? box0.values() : bucketsOf(box0, h0.labels)) {
    for (const e of set) {
      if (vertexFiltersHold(lead, fwd0 ? e.from : e.to)) {
        arrivals += 1;
      }
    }
  }

  return arrivals;
};

/**
 * `V()[…filters] out(T) […filters] out(U) …filters .count()` — a TRAILING filter after the LAST hop.
 *
 * ITEM 1612 — THE SHAPE ITEM 1602 LEFT OPEN, and the cliff is **214x**. That item's own note said
 * a trailing filter "needs the last level walked" because the final contribution stops being a
 * degree, and left it. Measured on 20,000 vertices / ~80,000 edges, one shape per process:
 *
 * ```text
 *    V().hasLabel(U).out(E).out(E).count()                   464445 ns   closed form (item 574)
 *    V().hasLabel(U).out(E).out(E).has(team,eq).count()    99515343      THE PIPELINE   214x
 *    V().hasLabel(U).out(E).has(team,eq).out(E).count()      315763      item 1602's rung
 *    a hand-written FAR-DRIVEN floor                          354162      the ceiling
 * ```
 *
 * Same walk, same 319,972 traversers, one `has` at the end — and the no-filter twin is closed-form,
 * which is what makes this a cliff rather than honest work. The floor answers the identical 6400.
 *
 * FAR-DRIVEN, for `filteredHopCount`'s measured reason: its header prices edge-driven against
 * far-driven at 3.06-4.00x over 1,000,000 edges, because testing each far vertex ONCE beats testing
 * it once per arriving edge. So the walk starts from the far side and asks how many two-hop paths
 * reach it:
 *
 *     total = sum over w passing the trailing filters of
 *               sum over w's U-in-edges of arrivals(mid)
 *
 * where `arrivals(x)` is how many T-traversals land on `x` — a DEGREE when no leading filter
 * narrows the starts, and a per-edge count when one does. That is the same `anyStart` split item
 * 1602 makes, in the same words.
 *
 * IT ALSO SUBSUMES THE INTERIOR FILTER, so `out(E).has(k,v).out(E).has(k,v)` — 16.2 ms, the other
 * shape item 1602 left — takes this rung too: a middle that fails the interior test contributes
 * zero arrivals. One rung, both holes.
 *
 * DISJOINT FROM ITS SIBLINGS BY CONSTRUCTION: `interleavedHopChainCount` requires the LAST step to
 * be the hop, `hopChainCount` collects only a trailing run of HOPS, `filteredHopCount` takes one
 * hop, and `startFilteredHopCount` requires the hop last. This requires at least one filter AFTER
 * the second hop, which none of them accepts.
 *
 * THE MULTI-TYPE GUARD IS REPLICATED, NOT REASONED ABOUT AFRESH — `degreeOfTypes` sums per-type
 * buckets, which is a degree only when the wanted set is ONE bucket, and `hopChainShape`'s note
 * records 13 divergences from getting that wrong. `both` is declined on either hop for the same
 * reason item 1602 declines it.
 */
const trailingFilteredHopChainCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  const shape = trailingHopChainShape(mid, graph);

  if (shape === undefined) {
    return undefined;
  }

  const { h0, h1, lead, interior, trailing } = shape;
  const fwd1 = h1.kind === 'out';
  const anyStart = lead.rest.length === 0;
  let total = 0;

  for (const far of trailing.source) {
    if (!vertexFiltersHold(trailing.rest, far)) {
      continue;
    }

    // Arrivals along `h1` reach `far` by way of its IN-edges for an `out` hop, its OUT-edges for an
    // `in` hop — the mirror item 1602's note spells out.
    const box1 = fwd1 ? far.adjTo : far.adjFrom;

    if (box1 === undefined) {
      continue;
    }

    for (const set of h1.labels.length === 0 ? box1.values() : bucketsOf(box1, h1.labels)) {
      for (const e of set) {
        const node = fwd1 ? e.from : e.to;

        if (vertexFiltersHold(interior.rest, node)) {
          total += arrivalsAt(node, h0, lead.rest, anyStart);
        }
      }
    }
  }

  return total;
};

const interleavedHopChainCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  // `[filters…] hop filters… hop` — at least one filter between, so at least four steps.
  if (mid.length < 3) {
    return undefined;
  }

  const last = mid[mid.length - 1];

  if (last.kind !== 'out' && last.kind !== 'in') {
    return undefined;
  }

  // The FIRST hop, scanning forward: everything before it is a leading filter, everything between
  // it and `last` is an interior filter.
  let firstHopAt = -1;

  for (let i = 0; i < mid.length - 1; i += 1) {
    const step = mid[i];

    if (step.kind === 'out' || step.kind === 'in') {
      firstHopAt = i;
      break;
    }

    if (step.kind === 'both') {
      return undefined;
    }
  }

  // No first hop, or nothing between the two hops — then a sibling rung owns the shape.
  if (firstHopAt < 0 || firstHopAt === mid.length - 2) {
    return undefined;
  }

  const h0 = mid[firstHopAt] as Extract<Step, { kind: 'out' | 'in' }>;
  const h1 = last;

  if ((h0.labels.length !== 1 || h1.labels.length !== 1) && graph.multiTypeEdgeCount !== 0) {
    return undefined;
  }

  // THE LEAD FILTERS ARE PARSED WITH `seed: false`, and that is a CORRECTNESS condition, not a
  // missed optimization. This walk is driven from the MIDDLE, so the lead filters are applied to
  // the far endpoint of an arriving edge — a leading `hasLabel` folded into a source bucket would
  // be DROPPED instead of applied, and the count would include starts of the wrong label. Seeding
  // the starts buys nothing here anyway, since the starts are never enumerated.
  const lead = asVertexFilters(mid.slice(0, firstHopAt), graph, {
    seed: false,
    refuseSeekable: true,
  });

  if (lead === undefined) {
    return undefined;
  }

  // The INTERIOR run is what this walk iterates, so its leading `hasLabel` IS worth seeding from.
  const interior = asVertexFilters(mid.slice(firstHopAt + 1, mid.length - 1), graph, {
    seed: true,
    refuseSeekable: false,
  });

  if (interior === undefined) {
    return undefined;
  }

  const fwd0 = h0.kind === 'out';
  const fwd1 = h1.kind === 'out';
  // No leading filter at all means EVERY vertex is a start, which is what lets `arrivals` below be
  // a DEGREE instead of a per-edge question — `hopChainCount`'s inner-product arm records the same
  // condition, in the same words, for the same reason.
  const anyStart = lead.rest.length === 0;
  let total = 0;

  for (const w of interior.source) {
    if (!vertexFiltersHold(interior.rest, w)) {
      continue;
    }

    const box1 = fwd1 ? w.adjFrom : w.adjTo;
    const departures = box1 === undefined ? 0 : degreeOfTypes(box1, h1.labels);

    if (departures === 0) {
      continue; // nothing leaves here, so it contributes nothing however many traversals arrive
    }

    // Arrivals along `h0`: an `out` hop lands on `w` by way of `w`'s IN-edges, an `in` hop by way
    // of its OUT-edges — the question `chainDegree(…, reverse)` asks.
    const box0 = fwd0 ? w.adjTo : w.adjFrom;

    if (box0 === undefined) {
      continue;
    }

    if (anyStart) {
      total += degreeOfTypes(box0, h0.labels) * departures;

      continue;
    }

    let arrivals = 0;

    for (const set of h0.labels.length === 0 ? box0.values() : bucketsOf(box0, h0.labels)) {
      for (const e of set) {
        if (vertexFiltersHold(lead.rest, fwd0 ? e.from : e.to)) {
          arrivals += 1;
        }
      }
    }

    total += arrivals * departures;
  }

  return total;
};

/**
 * Do every one of these vertex filters hold for `v`? The siblings' own inline loop, named.
 *
 * THE INDEXED LOOP IS DELIBERATE and the lint rule is disabled rather than obeyed: this runs
 * once per vertex and, in the filtered-lead arm, once per arriving edge. `gateWith`'s own note
 * measures the alternative — `for (const f of filters)` allocates an iterator per element, over an
 * array that is usually length 1 and sometimes EMPTY, and cost an unfiltered scan **34%**.
 */
const vertexFiltersHold = (filters: readonly VertexFilter[], v: Vertex): boolean => {
  // eslint-disable-next-line prefer-for-of -- per-element: an iterator allocation here costs 34%; see above
  for (let i = 0; i < filters.length; i += 1) {
    const f = filters[i];
    const ok = passesVertexFilter(v, f);

    if (!ok) {
      return false;
    }
  }

  return true;
};

/**
 * A run of steps as vertex filters, with the leading `hasLabel` turned into a SEED when `seedable`.
 *
 * `seekable` is refused only for the leading run — see `interleavedHopChainCount`'s note on why the
 * interior run must not refuse it.
 */
const asVertexFilters = (
  steps: readonly Step[],
  graph: Graph,
  opts: { seed: boolean; refuseSeekable: boolean },
): { source: Iterable<Vertex>; rest: VertexFilter[] } | undefined => {
  const filters: VertexFilter[] = [];

  for (const step of steps) {
    const vf = asVertexFilter(step);

    if (vf === undefined) {
      return undefined;
    }

    if (
      opts.refuseSeekable &&
      vf.kind === 'has' &&
      seekWorthTaking(vf, graph.vertexPropertyIndex, graph.verticesById.size)
    ) {
      return undefined;
    }

    filters.push(vf);
  }

  // SEEK A SEEDED RUN THROUGH AN INDEX (item 2831): the callers iterate `source` and re-apply `rest`, so every filter
  // stays in `rest` and an indexed equality only narrows the iteration. `V().out(T).out(T).has('uid', k).count()`
  // read 163-240 us at 20,000 vertices for a two-hop walk back from one vertex.
  const seeked = opts.seed
    ? farSeek(
        filters.filter((f): f is Extract<Step, { kind: 'has' }> => f.kind === 'has'),
        graph,
      )
    : undefined;

  if (seeked !== undefined) {
    return { source: seeked, rest: filters };
  }

  const [first] = filters;

  if (!opts.seed || first?.kind !== 'hasLabel' || first.labels.length !== 1) {
    return { source: graph.verticesById.values(), rest: filters };
  }

  return {
    source: graph.verticesByLabel.get(first.labels[0]) ?? EMPTY_VERTICES,
    rest: filters.slice(1),
  };
};

const hopChainCount = (
  mid: readonly Step[],
  graph: Graph,
  seekStart = false,
): number | undefined => {
  const shape = hopChainShape(mid, graph, seekStart);

  if (shape === undefined) {
    return undefined;
  }

  const { hops, source, rest, unfiltered } = shape;

  /*
   * ITEM-2131-UNFILTERED-MEMO: an UNFILTERED chain count is a pure function of the TOPOLOGY, so a repeat
   * ask is free.
   *
   * THE GQL TWIN ALREADY DOES THIS (item 1890 put the degree product on its CSR) and the gap it leaves
   * is the biggest cross-language one measured. Steady state, 200,000 vertices / 1,000,000 edges, the
   * identical question and the identical answer (5,000,000):
   *
   * ```text
   *     GQL  MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN count(*)     0.3-0.5 ms   <- answered from a cache
   *     GRM  V().out(E).out(E).count()                          10.6-15.4     <- recomputed every call
   * ```
   *
   * BOTH ENGINES WARM UP OVER TWO REPS (82.5 then 204 for GQL, 80.6 then 150.6 here), so the figures
   * above are the steady state and not a first-call artifact — the series was printed rather than
   * summarised, which is what separates the two.
   *
   * **SOUND ONLY BECAUSE IT IS UNFILTERED, AND `topologyVersion` IS WHY.** That counter advances
   * SYNCHRONOUSLY on an edge or vertex write (verified: 2 -> 4 on `addEdge`, unchanged across a microtask
   * drain — unlike `version`/`epoch`, which advance only on the drain and whose use as a cache key cost
   * item 1646 its design). But it does NOT advance on a PROPERTY write, so a cached FILTERED count
   * would be a wrong answer the moment a property changed. Hence `unfiltered` in the guard: this count
   * reads no property at all.
   *
   * It rides `chainCsrFor`'s generation map, which is already dropped WHOLE on any topology write, so
   * there is no second invalidation path to keep correct.
   */
  if (unfiltered) {
    const memoKey = `n${hops.length}\u0001${hops.map((h) => `${h.kind}\u0002${h.labels.join('\u0003')}`).join('\u0001')}`;
    const cached = unfilteredChainMemo(graph, memoKey);

    if (cached !== undefined) {
      return cached;
    }

    const computed = hopChainCountUncached(hops, source, rest, unfiltered, graph);

    if (computed !== undefined) {
      unfilteredChainMemo(graph, memoKey, computed);
    }

    return computed;
  }

  return hopChainCountUncached(hops, source, rest, unfiltered, graph);
};

/**
 * Read or write the unfiltered-chain-count memo for `graph`, on `chainCsrFor`'s generation map so the
 * single `topologyVersion` invalidation covers both (item 2131).
 *
 * Passing `value` writes; omitting it reads. The generation is replaced wholesale when
 * `topologyVersion` moves, so a stale count cannot survive a write — the same argument the CSR itself
 * relies on, and deliberately not a second mechanism to keep in step.
 */
const unfilteredChainMemo = (graph: Graph, key: string, value?: number): number | undefined => {
  const tv = graph.topologyVersion;
  let entry = unfilteredCountCache.get(graph);

  if (entry === undefined || entry.tv !== tv) {
    entry = { tv, counts: new Map<string, number>() };
    unfilteredCountCache.set(graph, entry);
  }

  if (value === undefined) {
    return entry.counts.get(key);
  }

  // CAPPED like the CSR's own shape map: an entry is one number, but the KEY space is every distinct
  // hop shape, and the map lives as long as the graph generation.
  if (entry.counts.size >= MAX_CHAIN_SHAPES) {
    entry.counts.clear();
  }

  entry.counts.set(key, value);

  return value;
};

/** One generation of unfiltered chain counts per graph, keyed by `topologyVersion` (item 2131). */
const unfilteredCountCache = new WeakMap<Graph, { tv: number; counts: Map<string, number> }>();

/** `hopChainCount`'s body, split out so the memo above can wrap it without a second shape parse. */
const hopChainCountUncached = (
  hops: readonly HopStep[],
  source: Iterable<Vertex>,
  rest: readonly VertexFilter[],
  unfiltered: boolean,
  graph: Graph,
): number | undefined => {
  // A `both` ANYWHERE in the chain takes its own function, chosen ONCE here. The arms below are
  // then exactly the code they were, which is the whole point — see `HopStep` for the 1.54x the
  // alternative cost a control it could not reach.
  for (const hop of hops) {
    if (hop.kind === 'both') {
      return bothChainCount(hops, source, rest, unfiltered, graph);
    }
  }

  // TWO HOPS FROM EVERY VERTEX IS A DEGREE INNER PRODUCT, and needs no edge walk at all
  // (item 590). Summing over sources, every traversal of the first hop arrives at some `w`, and
  // the number of ways to arrive is a DEGREE of `w` — so
  //
  //   count = sum over w of arrivals(w) * departures(w)
  //
  // where each factor is the degree on whichever side its hop traverses: an `out` hop arrives
  // along `w`'s IN-edges and departs along its OUT-edges, and an `in` hop is the mirror. One pass
  // over vertices, two bucket reads each.
  //
  // Measured at 40,000 vertices / 200,000 edges, and the attribution is why this is an ALGEBRAIC
  // change rather than the layout one I expected to make:
  //
  //   walk both levels of adjacency, nothing else         9.14 ms
  //   + per-edge target bucket .get(label).size  [WAS]   61.80
  //   + per-edge Map.get on a memoized degree map        42.07   only 1.5x, so not the fix
  //   build a flattened CSR of neighbour indices         37.65   item 589's trick: no help here
  //   ... then the dense read through it                  0.11
  //   THE INNER PRODUCT, degree passes included           7.73   8.0x
  //
  // SELF-LOOPS and PARALLEL edges need no special case, which is what makes the identity exact: a
  // self-loop at `w` is one of `w`'s in-edges and one of its out-edges, and it contributes to
  // `arrivals` and `departures` exactly as enumeration walks it once in each role. Parallel edges
  // are separate members of both degrees.
  //
  // ONLY when the source set is every vertex. With a filtered source, `arrivals(w)` would have to
  // count in-edges FROM THE SURVIVORS, which is a per-edge question again — so the walk below
  // stays for that case, and `gremlin-hop-chain-count.test.ts` pins both routes against native.
  if (unfiltered && hops.length === 2) {
    const [h0, h1] = hops;

    /*
     * DENSE SLOTS ON A REPEAT ASK (item 1983). Items 1859-1861 priced this at 3.97x and
     * DECLINED it; item 1982 re-opened the decline and located the arm, which is THIS one and not
     * the walk those items measured.
     *
     * The identity below is O(V) with no edge walk at all — two degree reads a vertex — so it looks
     * unbeatable by an O(V + E) propagation. It is not: those reads are a `Map.get` plus a `.size`
     * each, and item 1546 measured that pair at **25.8% of `hopcount3`'s whole profile** with its
     * single-type short-circuit refuted as NULL. At 200,000 vertices the identity costs 258 ns a
     * vertex (51.6 ms); the same count over flat `Int32Array` degrees costs 13.0 (item 1860's
     * hand-rolled ceiling, re-measured at item 1982). **3.97x, and it is the array reads.**
     *
     * WHY IT IS SAFE NOW AND WAS NOT AT ITEM 1860. Item 1695's criterion — "safe iff the walk
     * costs more than the rebuild" — fails here (52 ms walk against a 160 ms rebuild) and exists
     * because a build can be WASTED. `seenBefore` is item 1889's second-ask policy, keyed on
     * `graph.topologyVersion`: a ONE-SHOT query never builds, a WRITE-EVERY-READ workload never
     * reaches a second ask on any one version so it never builds either, and only a repeated read
     * on a stable topology builds — the case that wins. [[check-the-blocker-still-holds]].
     *
     * THE KEY IS REUSED, NOT RE-KEYED, which is the convention `optional-hop-values.ts` states
     * for this policy — and here it is load-bearing rather than tidy: `slotChainCount` reads
     * `chainCsrFor(graph, forward, labels)`, the SAME entry those single-hop callers warm, so a
     * graph where `V().out(T)` has already been asked hands this route a CSR it need not build.
     */
    if (twoHopDenseShape(hops) && seenBefore(graph, h0.kind === 'out', h0.labels[0])) {
      // UNFILTERED means the source set is every vertex, which is exactly this seed list.
      const dense = denseChainCount(hops, [...graph.verticesById.values()], graph);

      if (dense !== undefined) {
        return dense;
      }
    }

    let total = 0;

    for (const w of graph.verticesById.values()) {
      const inBox = h0.kind === 'out' ? w.adjTo : w.adjFrom;
      const arrive = inBox === undefined ? 0 : degreeOfTypes(inBox, h0.labels);

      if (arrive === 0) {
        continue; // nothing arrives here, so it contributes nothing however many edges leave
      }

      const outBox = h1.kind === 'out' ? w.adjFrom : w.adjTo;

      total += outBox === undefined ? 0 : arrive * degreeOfTypes(outBox, h1.labels);
    }

    return total;
  }

  // The surviving starts — each has multiplicity ONE, so the two-hop arm
  // below needs no map at all. Building one there was measured and is also DEAD WEIGHT: a
  // mutant dropping the `m *` factor from that arm SURVIVED, because `m` is provably 1 on the
  // initial frontier (`verticesByLabel` is a Set and `verticesById.values()` is unique). The
  // multiplicity map earns its place only from three hops on.
  //
  // Item 3684: AN ARRAY, filled by a plain loop. Both callers materialized the old generator (`[...survivors()]`,
  // `Array.from(survivors())`), and spreading a generator builds a `{ value, done }` result per element: one object per
  // SURVIVING start (census AY1 / `hasLabel(Q).out().out().count()`: ~67k a run). Same loop, same order.
  const survivors = (): Vertex[] => {
    const kept: Vertex[] = [];

    for (const v of source) {
      let ok = true;

      for (let i = 0; i < rest.length && ok; i += 1) {
        const step = rest[i];

        ok = passesVertexFilter(v, step);
      }

      if (ok) {
        kept.push(v);
      }
    }

    return kept;
  };

  // TWO hops need no frontier map: each first-hop target contributes its own degree, so the
  // answer is a double loop with an O(1) read at the bottom. Worth its own arm — the map
  // version measured 33.56/33.00/31.70ms against 26.83/24.26/25.89 over three alternated
  // rounds, because 120,000 `Map.set`/`get` pairs on vertex objects cost more than the edge
  // walk itself.
  if (hops.length === 2) {
    /*
     * ITEM-2130-FILTERED-DENSE: the CSR propagation, with the SURVIVORS as its seeds.
     *
     * **THE UNFILTERED IDENTITY IS GONE HERE AND THAT IS THE WHOLE COST** (items 2128/2129). Above,
     * an unfiltered two-hop count is O(V) with no edge walk — `arrive * degreeOfTypes(outBox)`, two
     * degree reads a vertex. A filter of ANY kind invalidates it, because `arrivals(w)` would have to
     * count in-edges FROM THE SURVIVORS, so the route fell to the per-edge walk below: **14.23 ms
     * unfiltered against 123 filtered, and 238 when the predicate is VACUOUS.** The vacuous arm being
     * dearer than the selective one is the identity's absence, not a predicate cost.
     *
     * `slotChainCount` needs no identity: it propagates multiplicities over a CSR in O(V + E) and
     * already takes an ARBITRARY seed set. It was simply never called with filtered seeds — its only
     * call site sat inside the `unfiltered` branch.
     *
     * The seeds are materialized because `slotChainCount` reads `seeds.length` for its own floor and
     * iterates them once; the generator cannot answer the first without being consumed.
     */
    const seeds = survivors();
    const dense = denseChainCount(hops, seeds, graph);

    if (dense !== undefined) {
      return dense;
    }

    const [h0, h1] = hops;
    const fwd0 = h0.kind === 'out';
    const fwd1 = h1.kind === 'out';
    let two = 0;

    for (const v of seeds) {
      const box0 = fwd0 ? v.adjFrom : v.adjTo;

      if (box0 === undefined) {
        continue;
      }

      for (const set of h0.labels.length === 0 ? box0.values() : bucketsOf(box0, h0.labels)) {
        for (const e of set) {
          const w = fwd0 ? e.to : e.from;
          const box1 = fwd1 ? w.adjFrom : w.adjTo;

          if (box1 !== undefined) {
            two += degreeOfTypes(box1, h1.labels);
          }
        }
      }
    }

    return two;
  }

  // THREE hops or more: carry a multiplicity per frontier vertex and push it along each edge.
  //
  // DENSE SLOTS when the frontier is wide and every hop walks the same index with the same labels
  // (item 1110). The slot walk below pays a `Float64Array` per pass, which is the wrong trade for a
  // narrow frontier — GQL's `Counts` records exactly that mistake, "an 8 MB zeroed array and a
  // 1M-entry scan, five times, for a frontier of a few hundred nodes", 30x SLOWER. So the seed has
  // to be wide, on the same `max(n/16, 1024)` cut that engine settled on.
  const seeds = survivors();

  return denseChainCount(hops, seeds, graph) ?? mapChainCount(hops, seeds);
};

/**
 * The 3+ hop chain count over DENSE SLOTS, with each slot's neighbour slots REMEMBERED.
 *
 * The same identity the `Map<Vertex, number>` walk above computes, with two representation changes
 * that items 1108 and 1109 measured in that order:
 *
 *   * the frontier is a `Float64Array` indexed by an interned SLOT rather than a `Map` keyed by
 *     vertex object. Item 1109's micro, on the engine's own shapes: `Map<Vertex,number>` get+set
 *     **31.7 ns a touch**, a `Float64Array` accumulate with the slot known **2.3**, interning plus
 *     the accumulate **15.7**;
 *   * each slot's neighbour SLOTS are stored on first visit, so later passes touch **no edges and
 *     no Map at all** — the 2.3 ns arm, against a measured **158 ns an edge** for a pass of the
 *     walk above (item 1109, by depth difference: `V().out()x4` 555.5 ms less
 *     `V().out().out().out()` 397.3).
 *
 * Storing SLOTS rather than vertices is the whole point, and item 1108 first got this wrong: a memo
 * of vertices would still need `next.get(w)`/`next.set(w)` per edge and would only save the
 * adjacency iteration, which the same item measured at 3-4%.
 *
 * THE CONDITIONS, checked by the caller:
 *
 *   * every hop walks the SAME index with the SAME labels — a memo is a function of (direction,
 *     labels), so hops that differ in either would read a list built for a different edge set;
 *   * the seed is WIDE, past `max(n/16, 1024)`. A `Float64Array` per pass is the wrong trade for a
 *     narrow frontier, and GQL's `Counts` doc records that as a 30x regression rather than a
 *     theory.
 *
 * Byte-identity: the total is a sum of exact-integer multiplicities, so the order slots enter the
 * frontier cannot change it, and parallel edges stay duplicated in the remembered list exactly as
 * the walk above pushes them twice.
 */
/**
 * The 3+ hop chain count as a `Map<Vertex, number>` multiplicity walk — the route for every chain
 * the dense-slot one declines (a mixed direction or mixed labels, or a narrow seed).
 *
 * EXTRACTED at item 1110, unchanged line for line. `hopChainCount` was at 33 of its 35 complexity
 * budget before that item and adding a second route put it over; lifting this walk out took the
 * caller down to a seed materialization and a `??`, which is also the shape items 159, 1033 and
 * 1091 argue for — two sibling routes chosen ONCE, rather than a branch inside a per-edge body.
 */
const mapChainCount = (hops: readonly HopStep[], seeds: readonly Vertex[]): number => {
  let cur = new Map<Vertex, number>();

  for (const v of seeds) {
    cur.set(v, 1);
  }

  for (let h = 0; h < hops.length - 1; h += 1) {
    const hop = hops[h];
    const forward = hop.kind === 'out';
    const next = new Map<Vertex, number>();

    for (const [v, m] of cur) {
      const byType = forward ? v.adjFrom : v.adjTo;

      if (byType === undefined) {
        continue;
      }

      for (const set of hop.labels.length === 0 ? byType.values() : bucketsOf(byType, hop.labels)) {
        for (const e of set) {
          const w = forward ? e.to : e.from;

          next.set(w, (next.get(w) ?? 0) + m);
        }
      }
    }

    cur = next;
  }

  // The last hop is a degree SUM, weighted by multiplicity.
  const lastHop = hops[hops.length - 1];
  const forward = lastHop.kind === 'out';
  let total = 0;

  for (const [v, m] of cur) {
    const byType = forward ? v.adjFrom : v.adjTo;

    if (byType !== undefined) {
      total += m * degreeOfTypes(byType, lastHop.labels);
    }
  }

  return total;
};

/**
 * The dense-slot chain count when it applies, `undefined` to keep the `Map<Vertex, number>` walk.
 *
 * The two conditions live here rather than at the call site so `hopChainCount` keeps its
 * complexity budget — it was already at 33 of 35 before this item.
 */
/*
 * EXPORTED FOR ITS OWN UNIT TEST, NOT FOR A CALLER — item 1983's practice for a route decision in this
 * file. Item 2130 relies on it answering for a PARTIAL seed set (the survivors of a filter), which is
 * a capability no answer-comparing test can see: replacing the call with `undefined` is
 * answer-equivalent, so that mutant SURVIVES by construction. Testing the function directly is the
 * strongest check available ([[perf-gate-needs-its-own-test]]).
 */
export const denseChainCount = (
  hops: readonly HopStep[],
  seeds: readonly Vertex[],
  graph: Graph,
): number | undefined =>
  oneWalkThroughout(hops) && seeds.length > Math.max(graph.vertexCount >> 4, 1024)
    ? slotChainCount(hops, seeds, graph)
    : undefined;

/**
 * May an UNFILTERED two-hop count try the dense slot route? (item 1983)
 *
 * **A ROUTE CHOICE, SO ANSWER-EQUIVALENT, and every behavioural test in this package is blind
 * to a mutant of it** — both arms count the same walks ([[perf-gate-needs-its-own-test]]). Exported
 * for its own unit test, not for a caller.
 *
 * All three conditions are load-bearing and none is cosmetic:
 *
 *   not `both`           a `both` hop arrives AND departs along both index boxes, so one CSR cannot
 *                        express it — item 590's reason that `both.out` and `out.both` differ.
 *                        `oneWalkThroughout` does NOT exclude it: two `both` hops share a `kind`
 *                        and labels, so it reports true, and only this clause refuses them. Measured
 *                        UNREACHABLE today — a `both` chain is answered by the `chainDegree` arm and
 *                        reached this gate 0 of 2 asks under a route counter — so it is a GUARD
 *                        against a later reordering rather than a fix. A wrong answer here would
 *                        be INVISIBLE: `denseChainCount` admits only when
 *                        `seeds.length > max(vertexCount >> 4, 1024)`, and every fixture in this
 *                        package is below that, so no existing test could reach it.
 *   `oneWalkThroughout`  the chain CSR is ONE index with ONE label set; a mixed-direction chain
 *                        (`out` then `in`) walks two, and taking this route for it would count a
 *                        FORWARD chain — a wrong answer, not a slow one.
 *   one label            `seenBefore` and `chainCsrFor` are keyed on a single type, and an UNTYPED
 *                        hop has `labels.length === 0`, so `labels[0]` would be `undefined` and the
 *                        key would collide across every untyped shape.
 *
 * The second-ask half of the gate is `seenBefore`, which has its own test in
 * `hop-values-csr.test.ts`. The CONJUNCTION at the call site is not reachable from a unit test
 * without a route counter, so a mutant dropping `&& seenBefore(...)` survives this file; it is
 * caught instead by `twohop-coldask-1983.mjs`, whose one-shot and write-every-read arms would move.
 */
export const twoHopDenseShape = (hops: readonly HopStep[]): boolean =>
  hops[0].kind !== 'both' && oneWalkThroughout(hops) && hops[0].labels.length === 1;

/** Do all hops walk the same index with the same labels? The memo is a function of exactly that. */
const oneWalkThroughout = (hops: readonly HopStep[]): boolean => {
  const [first] = hops;

  return hops.every(
    (h) =>
      h.kind === first.kind &&
      h.labels.length === first.labels.length &&
      h.labels.every((l, i) => l === first.labels[i]),
  );
};

/**
 * THE REMEMBERED NEIGHBOUR SLOTS, FLAT — the GQL twin's item 1418, applied here (item 1423).
 *
 * This held one `Int32Array` per slot, which is ~100,000 typed arrays on a 100,000-vertex graph,
 * every one RETAINED for the whole query and so promoted rather than collected cheaply. The GQL
 * sweep had the identical shape and the identical `Int32Array.from`; fixing it there measured
 * **10.1%** for the hand copy (item 1417) and **25.7%** for the flat buffer (item 1418), with the
 * collector's share falling **14.2% → 1.4%**.
 *
 * `len[slot] === undefined` is "not resolved yet", the same sentinel the array-of-arrays used, so
 * the branch in the pass loop is unchanged.
 */
export type SlotMemo = {
  flat: Int32Array;
  used: number;
  readonly off: number[];
  readonly len: number[];
};

/**
 * Room for `need` more entries, doubling as needed.
 *
 * EXPORTED FOR ITS OWN UNIT TEST, and item 1418 is why rather than caution. The GQL twin's
 * identical growth copy survived FOUR black-box attempts to mutate it — a 4,096-slot fixture (growth
 * verified firing 3 times by counter), a cycle, a path with sinks, and an out-degree-2 graph —
 * because the dropped entry belongs to whichever slot was written just before a growth and whether
 * it is ever read depends on frontier ordering. Two theories about why were wrong, each refuted by a
 * counter rather than by argument.
 *
 * So the guard is a direct test of the arithmetic: `memo-reserve.test.ts` asserts every previously
 * written entry survives each growth. Written here at the same time as the change, instead of after
 * a mutant proved it necessary a second time.
 */
export const memoReserve = (m: SlotMemo, need: number): void => {
  if (m.used + need <= m.flat.length) {
    return;
  }

  let cap = m.flat.length === 0 ? 1024 : m.flat.length;

  while (cap < m.used + need) {
    cap *= 2;
  }

  const grown = new Int32Array(cap);

  grown.set(m.flat.subarray(0, m.used));
  m.flat = grown;
};

/** The mutable state one pass of {@link slotChainCount} hands to the per-slot walk. */
/**
 * THE CHAIN CSR, REUSED ACROSS TRAVERSALS (item 1678) — the gremlin twin of item 1676's GQL cache.
 *
 * Item 1677 profiled a repeated 3-hop chain count at 100,000 vertices / 400,000 edges and found the
 * cost is not the walk: a fourth hop adds 2.4 ms to a 67 ms base, and the samples sit in the memo
 * FILL (`walkBucket` 28.9% + `expandSlot` 9.9%) and the last hop's degree sum (`degreeOfTypes`
 * 24.0%). Both are pure functions of topology, so both belong in a cache rather than in the call.
 *
 * WHY THIS IS EAGER WHERE THE OLD MEMO WAS LAZY. The old structure resolved a slot's
 * neighbours on first touch, numbering vertices in DISCOVERY order — which made the slot indices a
 * function of the seed set, so nothing about it could be shared between traversals. Numbering every
 * vertex up front by `verticesById` order is what makes the memo a pure function of
 * `(topologyVersion, direction, labels)`. The cost of eagerness is bounded by the route's own
 * admission rule: `denseChainCount` only fires when `seeds.length > max(vertexCount >> 4, 1024)`, so
 * most of the graph is seeded and the lazy build was already touching most of it.
 *
 * AND THE LAST HOP'S DEGREE IS NOW `len[slot]`, WHICH IS THE 24.0% GONE RATHER THAN MOVED.
 * `oneWalkThroughout` is the route's other admission condition and it requires every hop to walk the
 * same index with the same labels — so the final hop's `degreeOfTypes(byType, lastHop.labels)` counts
 * exactly the edges this CSR already walked for that slot. Parallel edges and self-loops are counted
 * the same way by both, which is what makes the substitution exact rather than approximate.
 *
 * THE KEY IS `graph.topologyVersion`, and nothing weaker would do (items 1674/1675):
 * `graph.version` and `graph.epoch(name)` advance on a DEFERRED step and read stale through a
 * sequence of mutations; `vertexCount`/`edgeCount` miss a delete-plus-add. `topologyVersion` also
 * covers edge-LABEL writes, which matters here because `labels` selects buckets of a type-keyed
 * adjacency that `addLabelToEdge` re-buckets without touching `insertEdge`.
 *
 * `labels` IS NOT SORTED INTO THE KEY. Two orderings name the same buckets and sharing is
 * tempting, but the fill iterates `labels` in order, so the neighbour runs differ in POSITION. The
 * count is a sum of integer-valued f64 and would survive, but the conservative key is the one that
 * ships where byte-identity is the invariant.
 */
export type ChainCsr = {
  readonly slotOf: ReadonlyMap<Vertex, number>;
  readonly vtx: readonly Vertex[];
  readonly memo: SlotMemo;
};

const MAX_CHAIN_SHAPES = 8;

const chainCsrCache = new WeakMap<Graph, { tv: number; byShape: Map<string, ChainCsr> }>();

/**
 * Append one bucket's neighbour slots to the flat buffer, returning how many were written.
 *
 * APPENDED TO ONE BUFFER, not a fresh typed array per slot (item 1423). The hand copy is deliberate
 * too: `Int32Array.from` goes through the iterator protocol even for a plain array, and the GQL twin
 * measured it 4.85x slower than this loop over 100,000 small arrays (item 1417).
 */
const appendBucket = (
  memo: SlotMemo,
  set: ReadonlySet<Edge>,
  forward: boolean,
  slotOf: ReadonlyMap<Vertex, number>,
): number => {
  memoReserve(memo, set.size);

  let n = 0;

  for (const e of set) {
    // Every vertex of this graph was numbered before the fill began, so this cannot miss.
    memo.flat[memo.used + n] = slotOf.get(forward ? e.to : e.from) ?? 0;
    n += 1;
  }

  memo.used += n;

  return n;
};

const buildChainCsr = (graph: Graph, forward: boolean, labels: readonly string[]): ChainCsr => {
  const vtx: Vertex[] = [];
  const slotOf = new Map<Vertex, number>();

  for (const v of graph.verticesById.values()) {
    slotOf.set(v, vtx.length);
    vtx.push(v);
  }

  const memo: SlotMemo = { flat: new Int32Array(0), used: 0, off: [], len: [] };

  for (let slot = 0; slot < vtx.length; slot += 1) {
    const byType = forward ? vtx[slot].adjFrom : vtx[slot].adjTo;
    const base = memo.used;
    let n = 0;

    if (byType !== undefined) {
      if (labels.length === 0) {
        for (const set of byType.values()) {
          n += appendBucket(memo, set, forward, slotOf);
        }
      } else {
        // ITERATE THE LABELS, not an array of their buckets: `bucketsOf` would allocate a fresh
        // array per vertex to hold exactly these sets in exactly this order, and item 1368 priced
        // that allocation at 3.7% of this row. Sound for the same reason `bucketsOf` is — the
        // multi-type guard has already cleared, so visiting each named bucket visits each edge once.
        for (const t of labels) {
          const set = byType.get(t);

          if (set !== undefined) {
            n += appendBucket(memo, set, forward, slotOf);
          }
        }
      }
    }

    memo.off[slot] = base;
    memo.len[slot] = n;
  }

  return { slotOf, vtx, memo };
};

/**
 * EXPORTED FOR `hop-chain-values.ts` (item 1680), and the slot numbering is what makes sharing
 * it sound: every CSR numbers vertices by `graph.verticesById` iteration order regardless of
 * direction or labels, so two CSRs for two different hop shapes agree on which slot is which vertex.
 * A lazily-numbered memo could not be shared this way, which is the reason item 1678 made it eager.
 */
const chainCsrAsked = new WeakMap<Graph, { tv: number; keys: Set<string> }>();

/**
 * Item 3134: are `chainCsrFor`'s tables for this shape worth using NOW — already built in this topology generation, or
 * asked for once before in it (the second ask builds them)? Records the ask. A write starts a new generation, so a
 * stale ask never counts.
 */
export const chainCsrWarm = (
  graph: Graph,
  forward: boolean,
  labels: readonly string[],
): boolean => {
  const tv = graph.topologyVersion;
  const key = `${forward ? '>' : '<'}${labels.join('\u0000')}`;
  const built = chainCsrCache.get(graph);

  if (built?.tv === tv && built.byShape.has(key)) {
    return true;
  }

  let asked = chainCsrAsked.get(graph);

  if (asked === undefined || asked.tv !== tv) {
    asked = { tv, keys: new Set() };
    chainCsrAsked.set(graph, asked);
  }

  if (asked.keys.has(key)) {
    return true;
  }

  asked.keys.add(key);

  return false;
};

export const chainCsrFor = (
  graph: Graph,
  forward: boolean,
  labels: readonly string[],
): ChainCsr => {
  const tv = graph.topologyVersion;
  let entry = chainCsrCache.get(graph);

  if (entry === undefined || entry.tv !== tv) {
    // A stale generation is dropped WHOLE: every shape built from the old topology is equally
    // invalid, and keeping the map would leak one dead entry per shape per write.
    entry = { tv, byShape: new Map() };
    chainCsrCache.set(graph, entry);
  }

  const key = `${forward ? '>' : '<'}${labels.join('\u0000')}`;
  const hit = entry.byShape.get(key);

  if (hit !== undefined) {
    return hit;
  }

  // CAPPED, because an entry holds a V-entry Map, a V-length array and a flat buffer sized by
  // the walked degree, and it lives as long as the graph. A generation is cleared on any topology
  // write, so growth needs many distinct shapes with no write between them — the shape of a report
  // sweeping one traversal per edge type. Cleared rather than evicted one at a time: there is no
  // recency information worth keeping and every entry costs one rebuild to recover.
  if (entry.byShape.size >= MAX_CHAIN_SHAPES) {
    entry.byShape.clear();
  }

  const built = buildChainCsr(graph, forward, labels);
  entry.byShape.set(key, built);

  return built;
};

const slotChainCount = (
  hops: readonly HopStep[],
  seeds: readonly Vertex[],
  graph: Graph,
): number => {
  // `oneWalkThroughout` has already cleared, so hop 0's direction and labels are every hop's.
  const { slotOf, vtx, memo } = chainCsrFor(graph, hops[0].kind === 'out', hops[0].labels);
  const n = vtx.length;
  let ways = new Float64Array(n);
  let frontier: number[] = [];

  for (const v of seeds) {
    const slot = slotOf.get(v);

    if (slot === undefined) {
      continue;
    }

    // ACCUMULATED RATHER THAN SET, which also fixes a latent difference from the old lazy path: it
    // gave a repeated seed TWO slots each weighted 1, so a duplicate counted twice. Adding into one
    // slot reaches the same total without depending on seeds being unique.
    if (ways[slot] === 0) {
      frontier.push(slot);
    }

    ways[slot] += 1;
  }

  const { flat, off, len } = memo;

  for (let h = 0; h < hops.length - 1; h += 1) {
    const next = new Float64Array(n);
    const nextFrontier: number[] = [];

    for (const slot of frontier) {
      const m = ways[slot];
      // A CONTIGUOUS RUN of the one buffer: an index walk rather than a pointer chase per slot.
      const base = off[slot];
      const run = len[slot];

      for (let i = 0; i < run; i += 1) {
        const to = flat[base + i];

        if (next[to] === 0) {
          nextFrontier.push(to);
        }

        next[to] += m;
      }
    }

    if (nextFrontier.length === 0) {
      return 0; // nothing reaches this position, so nothing reaches a later one
    }

    ways = next;
    frontier = nextFrontier;
  }

  // The last hop is a degree SUM weighted by multiplicity, and that degree is this slot's run
  // length — see the note on the cache above for why the substitution is exact.
  let total = 0;

  for (const slot of frontier) {
    total += ways[slot] * len[slot];
  }

  return total;
};

/** The wanted buckets of one adjacency box. Only reached when the multi-type guard above
 *  has cleared, so iterating several of them visits each edge once. */
const bucketsOf = (
  byType: ReadonlyMap<string, ReadonlySet<Edge>>,
  labels: readonly string[],
): ReadonlySet<Edge>[] => {
  const out: ReadonlySet<Edge>[] = [];

  for (const t of labels) {
    const set = byType.get(t);

    if (set !== undefined) {
      out.push(set);
    }
  }

  return out;
};

let startFilteredHopCounts = 0;

/** How many start-filtered hop counts carried a `hasNot` (item 3596): a test's evidence of the route. */
export const hasNotHopCountsForTest = (): number => startFilteredHopCounts;

const startFilteredHopCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  if (mid.length < 2) {
    return undefined;
  }

  const hop = mid[mid.length - 1];

  // `both` IS `out` PLUS `in` (item 1092), the sixth site of the self-loop reason item 1087
  // refuted. A `both` hop walks out-edges then in-edges, so a self-loop is incident twice and
  // YIELDED twice — which the sum of the two arms reproduces with no correction.
  //
  // BY RECURSION, not by generalizing the walk below. Item 1091's first cut folded `both` into a
  // shared arm with a box-list helper and cost the `out.out` CONTROL **1.54x** — a shape it could
  // not reach — because a per-vertex allocation and a call replaced an inlined box read. Recursing
  // leaves the body byte-identical, which is how items 1087 and 1089 avoided the same trap.
  //
  // Measured with a SELECTIVE label (one third `Q`, so it is not dropped as vacuous):
  // `hasLabel(Q).both(T).count()` 251.44 ms declining against `hasLabel(Q).out(T).count()` 7.65
  // on the rung.
  if (hop.kind === 'both') {
    const head = mid.slice(0, mid.length - 1);
    const outward = startFilteredHopCount([...head, { kind: 'out', labels: hop.labels }], graph);

    if (outward === undefined) {
      return undefined;
    }

    const inward = startFilteredHopCount([...head, { kind: 'in', labels: hop.labels }], graph);

    return inward === undefined ? undefined : outward + inward;
  }

  if (hop.kind !== 'out' && hop.kind !== 'in') {
    return undefined;
  }

  // `!== 1`, NOT `> 1` (item 2987): an UNLABELLED hop is every type, and `degreeOfTypes(byType, [])` sums every
  // type's bucket, so a two-type edge counts once per type. `> 1` let it through: `hasLabel(PERSON).in().count()`
  // answered 4 where the walk (and native) answer 3, found by the TS-vs-Rust gremlin fuzzer at seed 1174695584.
  if (hop.labels.length !== 1 && graph.multiTypeEdgeCount !== 0) {
    return undefined;
  }

  const filters: VertexFilter[] = [];
  // Item 3596: `hasNot(k…)` keeps a vertex exactly when NONE of the keys is in its bag (`dispatch.ts`'s `k in bag`), so it
  // is a per-vertex test like the others, read with `hasSomeKey`. `hasNot(k).out().count()` read 57 ms / 1.4M objects
  // on the pipeline against `has(k).out().count()`'s 16 here.
  const absent: (readonly string[])[] = [];

  for (const step of mid.slice(0, -1)) {
    if (step.kind === 'hasNot' && step.keys.length > 0) {
      absent.push(step.keys);
      continue;
    }

    const vf = asVertexFilter(step);

    if (vf === undefined) {
      return undefined;
    }

    if (
      vf.kind === 'has' &&
      seekWorthTaking(vf, graph.vertexPropertyIndex, graph.verticesById.size)
    ) {
      return undefined;
    }

    filters.push(vf);
  }

  const [first] = filters;

  // The source: the FIRST filter's bucket when that filter is a single-label `hasLabel`, because
  // the bucket is exactly its survivors and nothing before it could have faulted.
  // Item 3596: there may be NO such filter (only `hasNot`s), and then every vertex is the source.
  const canSeed = first?.kind === 'hasLabel' && first.labels.length === 1;
  // The condition is repeated rather than reusing `canSeed`, which narrows `first` inside the
  // branch and so needs no cast.
  const source: Iterable<Vertex> =
    first?.kind === 'hasLabel' && first.labels.length === 1
      ? (graph.verticesByLabel.get(first.labels[0]) ?? EMPTY_VERTICES)
      : graph.verticesById.values();
  const rest = canSeed ? filters.slice(1) : filters;
  const forward = hop.kind === 'out';
  let n = 0;

  for (const v of source) {
    let ok = true;

    for (let i = 0; i < rest.length && ok; i += 1) {
      const step = rest[i];

      ok = passesVertexFilter(v, step);
    }

    for (let i = 0; i < absent.length && ok; i += 1) {
      ok = !hasSomeKey(v.properties, absent[i]);
    }

    if (!ok) {
      continue;
    }

    // The vertex's OWN adjacency box, not a hash of its id into the graph's map — the GQL twin
    // has read the box since items 162 and 321. Measured on the first version of this function,
    // 100,000 vertices / 500,000 edges, same answer either way:
    //
    //   graph.edgesFromByLabel.get(v.id)   22.13 ms   16.25 ms   12.51 ms
    //   v.adjFrom                          16.25       1.99      10.68
    //
    // for `hasLabel('Person')` (every vertex), `hasLabel('Few')` (a quarter) and
    // `has(age, gt(44))`. The box wins on all three, by 1.4x where it reads every vertex and 2.7x
    // on the quarter — a string-keyed `Map.get` is ~190 ns (item 194) and the getter caches the
    // lookup per vertex, so the saving grows with how often a vertex is revisited.
    const byType = forward ? v.adjFrom : v.adjTo;

    if (byType !== undefined) {
      n += degreeOfTypes(byType, hop.labels);
    }
  }

  startFilteredHopCounts += absent.length > 0 ? 1 : 0;

  return n;
};

/**
 * The index of the ONE movement step in `mid`, or `undefined` if there is none or more than one.
 *
 * More than one hop is `hopChainCount`'s shape and must not be taken by a single-hop rung — a rung
 * that silently accepted the first of two hops would answer a different question.
 */
const soleHopAt = (mid: readonly Step[]): number | undefined => {
  let at: number | undefined;

  for (let i = 0; i < mid.length; i += 1) {
    const k = mid[i].kind;

    if (k === 'out' || k === 'in' || k === 'both') {
      if (at !== undefined) {
        return undefined;
      }

      at = i;
    }
  }

  return at;
};

/**
 * Every step as a vertex filter, or `undefined` if any step is something else.
 *
 * An indexable `has` is REFUSED rather than accepted, because the index-seed path is strictly
 * better than the scan a caller would do with it — the same decline `startFilteredHopCount` makes
 * inline, kept in one place now that several rungs need it.
 *
 * `refuseSeekable: false` IS FOR A FAR-SIDE RUN ONLY, and the asymmetry is deliberate rather
 * than a relaxation (item 1603). The refusal exists because a seek seeds the SOURCE and
 * `countShortcut`/the values shortcuts run before `seedFromIndex`, so a tally or walk that scanned
 * would preempt a better route. Nothing seeds from the FAR side of a hop — `seedForStep` reads the
 * source step — so refusing there declines the shape on every indexed graph and gains nothing. Item
 * 1602's `interleavedHopChainCount` makes the same split for its interior run, and both pin the two
 * halves with the index present.
 */
export const collectVertexFilters = (
  steps: readonly Step[],
  graph: Graph,
  refuseSeekable = true,
): VertexFilter[] | undefined => {
  const out: VertexFilter[] = [];

  for (const step of steps) {
    const vf = asVertexFilter(step);

    if (vf === undefined) {
      return undefined;
    }

    if (
      refuseSeekable &&
      vf.kind === 'has' &&
      seekWorthTaking(vf, graph.vertexPropertyIndex, graph.verticesById.size)
    ) {
      return undefined;
    }

    out.push(vf);
  }

  return out;
};

// `collectHasFilters` was here and is GONE (item 1302): it was the far-side reader for
// `bothFilteredHopCount` and `farFilters` replaces it, so keeping it would leave a second far-side
// reader that admits only `has` — which is precisely the drift item 1282 recorded as the defect
// (one detector of five converted, four siblings left declining). Its only behaviour not carried
// over is the absence of the `values`-must-be-last rule, which `farFilters` adds and which is
// strictly more correct.

/**
 * How many edges in one adjacency bucket have a far end passing every far filter.
 *
 * AT MODULE SCOPE DELIBERATELY. The first version of this was a closure declared inside the
 * per-vertex loop of `bothFilteredHopCount`, which allocates one closure per VERTEX — 200,000 of
 * them on the fixture item 932 measured. The repo has this lesson already: a walk written inline in
 * a returned closure gave UNRELATED queries a new slow mode at 4x, and the fix was to hoist it to
 * module scope. The parameter list is the price of not allocating.
 */
const tallyFarEnds = (
  // `Iterable` rather than `ReadonlySet` since item 1302: `filteredHopCount`'s edge-driven arm now
  // calls this, and `bucketsFor` can yield `graph.edges` itself for an untyped hop. Only `for...of`
  // is used below, so nothing here wanted a `Set`.
  set: Iterable<Edge>,
  forward: boolean,
  keys: readonly string[],
  preds: readonly Predicate[],
  labelSets: readonly (readonly string[])[],
): number => {
  const width = keys.length;
  const [k0] = keys;
  const [p0] = preds;
  const k1 = width > 1 ? keys[1] : '';
  const p1 = width > 1 ? preds[1] : preds[0];
  const k2 = width > 2 ? keys[2] : '';
  const p2 = width > 2 ? preds[2] : preds[0];
  // HOISTED out of the per-EDGE loop (item 1302), because read as `labelSets.length !== 0` inside
  // it this is a property load per edge and this walk is the per-edge one. Item 934 found that what
  // costs on these walks is exactly that — the per-row property load off a wider object, not the
  // comparison — so the hoist is principled rather than speculative.
  //
  // IT IS NOT A MEASURED WIN, and the honest version matters more than the flattering one. A full
  // sweep read the no-far-label both-sides shape at 0.94x against a 1.00x control band, which is
  // what prompted this; but an ISOLATED 5-round A/B then put it at 1.09x the other way with a
  // within-arm spread of 1.26-1.39x and the CONTROL's own spread at 1.46x. So the arm is
  // indistinguishable from flat at this instrument's resolution and neither reading is outside
  // noise. The hoist stays on the argument above, not on a number.
  const anyLabels = labelSets.length !== 0;
  let n = 0;

  for (const edge of set) {
    const far = forward ? edge.to : edge.from;

    // The far-end label tests (item 1302). Before the property chain for the same reason the
    // far-driven rung gives: the order between the groups is unobservable because neither can
    // fault, and a label is the more selective test on these shapes.
    if (anyLabels && !passesLabels(far, labelSets)) {
      continue;
    }

    let hit: boolean;

    if (width === 1) {
      hit = matches(p0, far.properties[k0]);
    } else if (width === 2) {
      hit = matches(p0, far.properties[k0]) && matches(p1, far.properties[k1]);
    } else if (width === 3) {
      hit =
        matches(p0, far.properties[k0]) &&
        matches(p1, far.properties[k1]) &&
        matches(p2, far.properties[k2]);
    } else {
      hit = true;

      for (let i = 0; i < width && hit; i += 1) {
        hit = matches(preds[i], far.properties[keys[i]]);
      }
    }

    if (hit) {
      n += 1;
    }
  }

  return n;
};

/**
 * `V().hasLabel(L).has(x, p).out(T).has(k, q).count()` — filters on BOTH sides of the hop.
 *
 * ITEM 932 MEASURED THIS AS THE WORST CELL IN THE CROSS-SURFACE MATRIX, and item 930 had named it
 * and said why. The hop sits in the MIDDLE, where none of the existing rungs can reach it:
 * `filteredHopCount` needs the hop FIRST, `startFilteredHopCount` needs it LAST, and
 * `filterChainCount` rejects the `out` outright. So the whole shape fell to the general traversal.
 * Moving ONE of two filters across the hop — same answer, same number of predicate tests, only the
 * position different — cost 5.06x: `out(E).has(k).has(j)` 54.81 ms against
 * `has(k).out(E).has(j)` 277.41 at 200,000 vertices / 600,000 edges.
 *
 * WHY THIS ONE IS EDGE-DRIVEN WHERE `filteredHopCount` IS FAR-DRIVEN, which is the whole design
 * difference and not an oversight. `filteredHopCount` tests each far VERTEX once and adds its whole
 * degree, because with no start filter every edge of the type reaches it. Here a far vertex's
 * contribution depends on WHICH of its in-edges start at a surviving vertex, so a per-vertex test
 * multiplied by degree would count edges from rejected starts. The walk therefore visits each
 * qualifying EDGE once — strictly more predicate evaluations than the far-driven arm, and still far
 * less than materialising traversers through the general path.
 *
 * It also makes the evaluated set exactly the general walk's: start filters in written order with a
 * short-circuit, then the far filters only for edges leaving a surviving start — which is what
 * `rows.filter(start).flatMap(expand).filter(far)` evaluates. Nothing gains or loses an evaluation,
 * so no fault can appear or disappear (and per item 930, `matches` cannot fault anyway).
 */
/** Does `v` pass a run of start-side `hasLabel` / `has` filters (the walk's own test, in written order)? */
const passesStart = (v: Vertex, rest: readonly Step[]): boolean => {
  for (const step of rest) {
    const ok =
      step.kind === 'hasLabel'
        ? hasAnyLabel(v.labelSet, step.labels)
        : step.kind === 'has' && matches(step.pred, v.properties[step.key]);

    if (!ok) {
      return false;
    }
  }

  return true;
};

/**
 * Item 3134: `bothFilteredHopCount`'s walk when the far side is LABEL TESTS ONLY — the far test becomes a slot-mask
 * read over `chainCsrFor`'s cached tables (one edge per entry for the hop's types; the caller's multi-type guard
 * still applies). The mask is built per call, never cached.
 */
const maskedHopCount = (
  graph: Graph,
  source: Iterable<Vertex>,
  rest: readonly Step[],
  forward: boolean,
  types: readonly string[],
  farLabels: readonly (readonly string[])[],
): number => {
  const { slotOf, vtx, memo } = chainCsrFor(graph, forward, types);
  const { flat, off, len } = memo;
  const mask = new Uint8Array(vtx.length);

  for (const l of farLabels[0]) {
    for (const v of graph.verticesByLabel.get(l) ?? EMPTY_VERTICES) {
      const s = slotOf.get(v);

      if (s !== undefined && passesLabels(v, farLabels)) {
        mask[s] = 1;
      }
    }
  }

  let n = 0;

  for (const v of source) {
    const s = slotOf.get(v);

    if (s === undefined || !passesStart(v, rest)) {
      continue;
    }

    for (let j = off[s], end = off[s] + len[s]; j < end; j += 1) {
      n += mask[flat[j]];
    }
  }

  return n;
};

const bothFilteredHopCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  const at = soleHopAt(mid);

  // At least one step on each side, which is what makes this disjoint from both siblings.
  if (at === undefined || at === 0 || at === mid.length - 1) {
    return undefined;
  }

  const hop = mid[at];

  // `both` IS `out` PLUS `in` (item 1092) — see `startFilteredHopCount` for why by recursion and
  // not by widening the walk. Measured with a selective label:
  // `hasLabel(Q).both(T).has(age,gt 60).count()` 389.78 ms declining against the `out` twin's
  // 48.81 on the rung.
  if (hop.kind === 'both') {
    const head = mid.slice(0, at);
    const tail = mid.slice(at + 1);
    const outward = bothFilteredHopCount(
      [...head, { kind: 'out', labels: hop.labels }, ...tail],
      graph,
    );

    if (outward === undefined) {
      return undefined;
    }

    const inward = bothFilteredHopCount(
      [...head, { kind: 'in', labels: hop.labels }, ...tail],
      graph,
    );

    return inward === undefined ? undefined : outward + inward;
  }

  if (hop.kind !== 'out' && hop.kind !== 'in') {
    return undefined;
  }

  // Several named types AND an edge carrying two of them would be visited once per type by the
  // per-bucket walk below, counting it twice. Same guard as `startFilteredHopCount`.
  // `!== 1`, NOT `> 1` (item 2987): an UNLABELLED hop is every type, and `degreeOfTypes(byType, [])` sums every
  // type's bucket, so a two-type edge counts once per type. `> 1` let it through: `hasLabel(PERSON).in().count()`
  // answered 4 where the walk (and native) answer 3, found by the TS-vs-Rust gremlin fuzzer at seed 1174695584.
  if (hop.labels.length !== 1 && graph.multiTypeEdgeCount !== 0) {
    return undefined;
  }

  const starts = collectVertexFilters(mid.slice(0, at), graph);
  // `farFilters` rather than `collectHasFilters` since item 1302 — the far side of a vertex hop
  // takes `hasLabel` exactly as `collectVertexFilters` has always taken it on the start side. That
  // asymmetry between the two sides of one hop was the defect; see `farFilters` for the numbers.
  const fars = farFilters(mid.slice(at + 1));

  if (starts === undefined || fars === undefined) {
    return undefined;
  }

  const [first] = starts;
  // The source: the FIRST filter's bucket when that filter is a single-label `hasLabel`, because
  // the bucket is exactly its survivors and nothing before it could have faulted.
  const canSeed = first.kind === 'hasLabel' && first.labels.length === 1;
  const source: Iterable<Vertex> =
    first.kind === 'hasLabel' && first.labels.length === 1
      ? (graph.verticesByLabel.get(first.labels[0]) ?? EMPTY_VERTICES)
      : graph.verticesById.values();
  const rest = canSeed ? starts.slice(1) : starts;
  const forward = hop.kind === 'out';
  // Extracted ONCE, for item 934's reason: `f.key` / `f.pred` off a `Step` is a polymorphic load,
  // and this one feeds a loop that runs per EDGE rather than per vertex.
  const farKeys = fars.filters.map((f) => f.key);
  const farPreds = fars.filters.map((f) => f.pred);
  const farLabels = fars.labelSets;

  // Item 3134: a far side of LABEL TESTS ONLY reads a per-query slot mask over the cached CSR instead of the far
  // vertex's `labelSet` per EDGE. `hasLabel(Q).out(E).hasLabel(Q).count()` read 82 ms at 200,000 vertices / fanout 8,
  // nearly all of it the per-edge label lookup. The mask is built THIS CALL (no label cache to go stale) from the
  // first label set's buckets, each candidate tested by the same `passesLabels`.
  //
  // SECOND-ASK POLICY (item 3127's, GQL): building the CSR costs a one-shot query more than the mask saves (cold
  // 166-171 -> 196-235 ms), so the mask runs only once the tables exist or the same shape is asked a second time in
  // one topology generation. A first ask takes the per-edge walk below, unchanged.
  if (
    fars.filters.length === 0 &&
    farLabels.length !== 0 &&
    chainCsrWarm(graph, forward, hop.labels)
  ) {
    return maskedHopCount(graph, source, rest, forward, hop.labels, farLabels);
  }

  let n = 0;

  for (const v of source) {
    let ok = true;

    for (let i = 0; i < rest.length && ok; i += 1) {
      const step = rest[i];

      ok = passesVertexFilter(v, step);
    }

    if (!ok) {
      continue;
    }

    // The vertex's OWN adjacency box, not a hash of its id into the graph's map (items 162/321/591).
    // START-driven, so `out` reads the FROM side — the opposite of `filteredHopCount`, which drives
    // from the far end.
    const byType = forward ? v.adjFrom : v.adjTo;

    if (byType === undefined) {
      continue;
    }

    // An EMPTY type list is an untyped hop and so every type — reached only where no edge carries
    // two types, which is what makes walking the buckets separately safe. `degreeOfTypes` splits on
    // the same condition.
    if (hop.labels.length === 0) {
      for (const set of byType.values()) {
        n += tallyFarEnds(set, forward, farKeys, farPreds, farLabels);
      }

      continue;
    }

    for (const t of hop.labels) {
      const set = byType.get(t);

      if (set !== undefined) {
        n += tallyFarEnds(set, forward, farKeys, farPreds, farLabels);
      }
    }
  }

  return n;
};

/** The one intermediate step whose count is a bucket size. */
/**
 * `V().values(k).dedupe().count()` — one pass over the vertices, no traverser (item 2169).
 *
 * **ADDING `dedupe()` DROPPED THIS SHAPE OFF A FUSED RUNG ONTO THE GENERATOR PIPELINE.** A windowed
 * profile of the two arms:
 *
 * ```text
 *     V().values(k).count()   2.70 ms/rep    one fused loop
 *     + dedupe()              8.71           generatorResume 73.3%, startTraverser 19.1%
 * ```
 *
 * Flagged by the floor-subtracted Gremlin screen at **+5.95 ms against native's +0.79 — 7.5x on the
 * STEP's own cost** — where its RAW ratio is only 6.6x and would have been dismissed as item 2167's 48x
 * property-scan floor. The same screen shows `values(k).order()` at PARITY and
 * `out().dedupe().count()` CHEAPER than its floor, so this is specific, not "dedupe is slow".
 *
 * **BOTH EXISTING DEDUPE RUNGS ARE ELEMENT-BASED, which is why this one was missing**:
 * `distinctHopCount` (one hop) and `dedupedHopChainCount` (two or more, "one hop is the rung above").
 * Item 2079 fused the `where`-GATED values-dedupe and item 1970 the `limit` form; the bare `count()` was
 * unserved.
 *
 * ### THE THREE SEMANTICS, ESTABLISHED EMPIRICALLY RATHER THAN READ
 *
 * ```text
 *     vertices: k=1, k=1, k=2, k=null, (absent)
 *     values(k)                 [1, 1, 2, null]    <- SKIPS the absent, EMITS the explicit null
 *     values(k).dedupe()        [1, 2, null]       <- null is a DISTINCT value
 *     values(k).dedupe().count()         3
 * ```
 *
 * So: an ABSENT key contributes nothing, an explicit `null` is a value, and the distinctness test must
 * be `valueDedupeFilter` — the very function the generator path uses, which handles composites, object
 * refs, `Date`s and `Temporal`s. **A plain `Set` of raw values would answer differently for those**, and
 * this package has dedicated tests for temporal and namespaced dedupe keys.
 */
const valuesDedupeCount = (mid: readonly Step[], graph: Graph): number | undefined => {
  if (mid.length !== 2) {
    return undefined;
  }

  const [proj, filter] = mid;

  if (proj.kind !== 'values' || proj.keys.length !== 1) {
    return undefined;
  }

  /*
   * `labels` or a `by` on the dedupe changes what it keys on, and both are refused for the same reason
   * the sibling rungs refuse them.
   */
  if (
    filter.kind !== 'dedupe' ||
    (filter.labels?.length ?? 0) > 0 ||
    (filter.bys?.length ?? 0) > 0
  ) {
    return undefined;
  }

  const [key] = proj.keys;
  const keep = valueDedupeFilter();
  let n = 0;

  for (const v of graph.verticesById.values()) {
    const { properties } = v;

    /*
     * `key in properties` AND NOT `=== undefined`: an explicit `null` IS emitted by `values()` and is
     * a distinct dedupe value, while an ABSENT key emits nothing at all. Testing for `undefined` would
     * conflate them and under-count by one whenever a null is present.
     *
     * **AND THE VALUE IS PASSED RAW, NOT `?? null`, WHICH I BRIEFLY GOT WRONG.** A property can
     * genuinely HOLD `undefined` (`{k: undefined}` stores `in-map: true, value: undefined`), and
     * `values()` RENDERS it as `null` — so the raw stream for `k=1, k=undefined, k=null` prints
     * `[1, null, null]` and looks like two duplicates. But the UNFUSED `values(k).dedupe()` returns
     * all THREE rows: the generator's dedupe keys on the raw value, where `undefined` and `null` are
     * distinct, and only the rendering collapses them. **So 3 is the answer this rung must give**, and
     * coalescing to `null` first made it 2 — a wrong answer measured against its own unfused spelling.
     *
     * That the rendered output then shows a seeming duplicate is a PRE-EXISTING conformance question
     * about `values()` and `undefined`, not something a count rung should decide. See item 2169's note.
     */
    if (key in properties && keep(properties[key])) {
      n += 1;
    }
  }

  return n;
};

const vertexStepCount = (step: Step, graph: Graph): number | undefined => {
  if (step.kind === 'hasLabel') {
    return labelledCount(step.labels, graph);
  }

  if (step.kind === 'out' || step.kind === 'in') {
    return adjacentCount(step.labels, graph);
  }

  // THE EDGE STEPS ARE THE SAME BUCKET (item 1088), and this rung had none of them — so
  // `V().outE(T).count()` enumerated 600,000 edges at 125.54 ms where `V().out(T).count()`, the
  // same number by the same arithmetic, was already O(1). `inE` 119.15 and `bothE` 224.95 likewise.
  //
  // `out` traverses one edge per emitted traverser and `outE` emits the edge itself, so both count
  // |E_T| — and TINKERPOP GROUND TRUTH FOR THIS IS ALREADY IN THIS FILE, recorded on
  // `edgeHopSeededCount`: "on 4 `T` edges including a self-loop, `V().outE(T).count()` and
  // `V().inE(T).count()` are both 4 while `V().bothE(T).count()` is 8". So `outE`/`inE` are
  // `adjacentCount` and `bothE` is twice it, exactly as for the vertex steps — the self-loop
  // included, since it is one edge from its source and one from its target.
  if (step.kind === 'outE' || step.kind === 'inE') {
    return adjacentCount(step.labels, graph);
  }

  // `hasKey` REACHES THIS ARM TOO, and until item 1283 it did not — which is where the whole
  // presence gap actually lived. The chain rungs were the obvious suspects and are fixed above, but
  // a VACUOUS label is dropped by a pre-pass, so `V().hasLabel(L).has(k).count()` on a
  // single-label graph reduces to `V, hasKey, count` and lands HERE, on the single-step arm, with
  // `mid.length === 1`. This arm knew `hasLabel`, `out`/`in`, `outE`/`inE`, `has` and
  // `both`/`bothE` — and not `hasKey`, so the query fell to the general traversal stream.
  //
  // Measured at 200,000 vertices with SELECTIVITY MATCHED (`has(k)` and `has(k, gt(-1))` both keep
  // every row and answer identically), which is what rules out a per-survivor cost masquerading as
  // a presence gap:
  //
  // ```text
  //   V().hasLabel(L).has('age', gt(-1)).count()   2.573 ms    took this arm already
  //   V().hasLabel(L).has('age').count()           7.543       fell to the stream
  // ```
  //
  // `propertyCount` serves it unchanged: `matches` handles `{op:'present'}` (`predicates.ts`), and
  // its own decline-when-seedable condition applies to the synthetic step exactly as to a real one.
  const asHas = asHasFilter(step);

  if (asHas !== undefined) {
    return propertyCount(asHas, graph);
  }

  // `both` IS TWICE THE BUCKET (item 1087). This used to decline, saying "a self-loop is incident
  // twice and the total is not a bucket size". The first half is true and the second does not
  // follow: `out` visits every edge once from its source and `in` once from its target, the loop
  // included, so `both` is their sum — `2 * adjacentCount` — and TinkerPop 3.7.3 confirms it
  // (`both` 6 against `out` 3 and `in` 3 on three edges, one of them a loop).
  //
  // `adjacentCount`'s own soundness condition carries over unchanged, since this only doubles what
  // it returns: it declines a multi-label hop on a graph with a multi-type edge, because summing
  // per-label buckets would count such an edge once per label.
  if (step.kind === 'both' || step.kind === 'bothE') {
    const one = adjacentCount(step.labels, graph);

    return one === undefined ? undefined : 2 * one;
  }

  return undefined;
};

/**
 * `V().has(k, pred).count()` — tallied over the vertex set instead of run through the traverser
 * pipeline.
 *
 * The ONE shape in this file that is not a counter or a bucket read, and it earns that by being
 * measured against a hand-written floor rather than against the engine it replaces. On 200,000
 * vertices (audit item 234):
 *
 *     the traverser pipeline                    7.65ms   38.2ns a vertex
 *     a hand-written tally, same answer          2.30ms   11.5ns
 *     the scan alone, touching no property       0.91ms    4.6ns
 *
 * So 3.3x of that row is the pipeline, not the predicate — a traverser allocated per vertex to be
 * filtered and discarded.
 *
 * AND THE 2.5x BETWEEN THE TALLY AND THAT FLOOR WAS NOT THE PREDICATE EITHER (item 1492). It sat
 * unexplained for 1,258 items; decomposed one arm per process, it is `matches`'s own megamorphic
 * dispatch — ~20 call sites and every predicate shape through one `switch`, so it cannot inline.
 * The keyed read is free (a dynamic `properties[key]` measured 5.17 ns against an inline literal's
 * 4.94) and a closure costs the same as inline code (4.38-5.05), which is what made
 * `specializePredicate` the fix rather than a guess. This loop is now 1.92x faster and sits within
 * 1.21x of a hand-written one; the figures above are the ORIGINAL readings, kept because the 3.3x
 * they justify is still why this function exists.
 *
 * The same measurement RETRACTED this item's other two candidates:
 * `V().out().has().count()` is 50.62ms against a 44.24ms floor, so its 32.6x gap to the native
 * engine is a data-layout difference and not an overhead to recover.
 *
 * **It declines when the index could seed**, which is the load-bearing condition rather than a
 * nicety. `countShortcut` is consulted BEFORE `seedFromIndex`, so a tally that scanned anyway
 * would answer in O(V) where the general path's seed answers in O(matches) — a fast path LOSING an
 * index, which is item 149's failure (the tell there was two identical `bench:usage` columns). The
 * tally therefore fires exactly where the general path would have scanned, so it cannot be slower
 * than what it replaces.
 *
 * Raise parity is free, and for a stronger reason than usual: `matches` is applied to every vertex
 * in `verticesById` order, which is precisely what `V()` emits and what the `has` step filters. The
 * evaluated set and its order are identical, so no fault can appear or disappear. (`matches` is
 * total in any case — the ordering predicates return false for a missing or incomparable value
 * rather than throwing.)
 */
const propertyCount = (step: Extract<Step, { kind: 'has' }>, graph: Graph): number | undefined => {
  if (seekWorthTaking(step, graph.vertexPropertyIndex, graph.verticesById.size)) {
    return undefined;
  }

  let n = 0;
  // HOISTED (item 1492). `matches` is one site shared by ~20 callers and every predicate shape,
  // so it is megamorphic and cannot inline; a specialized closure is monomorphic at THIS call and
  // measured the same as inline code. 14.20 -> 5.45 ns a vertex on this loop. `undefined` means the
  // predicate has no operator form, and then this is exactly the loop it was before.
  const fast = specializePredicate(step.pred);
  const { key } = step;

  // `verticesById.values()` rather than the `vertices` view, which allocates an object per access
  // to wrap this very iterator.
  if (fast !== undefined) {
    for (const v of graph.verticesById.values()) {
      if (fast(v.properties[key])) {
        n += 1;
      }
    }

    return n;
  }

  for (const v of graph.verticesById.values()) {
    if (matches(step.pred, v.properties[key])) {
      n += 1;
    }
  }

  return n;
};

/**
 * `out(T)` / `in(T)` emit one traverser per traversed EDGE, so counting them over
 * the whole vertex set counts the edges of those types — which is the bucket size.
 *
 * Summing across several types is only sound when no edge can sit in two of the
 * buckets, the same condition the GQL shortcut uses (`multiTypeEdgeCount === 0`);
 * otherwise a two-type edge would be counted twice while the walk yields it once.
 */
/**
 * Label cap for {@link adjacentCount}'s union route. Bucket `i` pays `i` membership tests per edge,
 * so the work is `O(k x |E|)` for `k` labels — well under the pipeline at the two or three a query
 * names, and unmeasured above that, so it declines past this.
 */
const UNION_COUNT_MAX_LABELS = 8;

/**
 * `|union of the named buckets|`, counted without a `seen` set and WITHOUT caring what order the
 * query named them in.
 *
 * A member belongs to exactly one FIRST bucket, so count it where it first appears: bucket 0
 * contributes its `.size` untouched and bucket `i` counts only what no earlier bucket holds. That
 * needs no overlap counter, which is why this serves both the edge buckets (`adjacentCount`) and the
 * vertex-label buckets (`labelledCount`) — ONE copy of the rule, the drift item 1078 records as the
 * defect when a soundness condition was open-coded in seven places.
 *
 * THE GQL TWIN IS `globalBucketUnion` in `gql/src/executor/shortcuts.ts` (item 1386), and these
 * two ARE a deliberate pair of copies — this repo treats the surfaces as parallel implementations
 * sharing only core's data types. **But the order defect below drifted across them and had to be
 * fixed twice, two items apart (1382 then 1384).** If you change one, read the other.
 *
 * SORTED DESCENDING, and item 1382 is why. Bucket 0 is FREE and every later bucket is iterated,
 * so an unsorted walk costs whatever order the query happened to name: item 1379 shipped that and
 * `outE('E','F')` measured **1.781 ms** against `outE('F','E')`'s **6.468**, 3.63x, both answering
 * 400000 — an equivalent-spelling gap of exactly the kind CLAUDE.md says returns the right answer
 * and costs 100-300x. Largest-first makes the order unobservable AND minimises the work, because the
 * bucket that is free should be the biggest one.
 */
const unionOfBuckets = <T>(
  names: readonly string[],
  index: ReadonlyMap<string, ReadonlySet<T>>,
): number => {
  const buckets: ReadonlySet<T>[] = [];

  for (const name of names) {
    const bucket = index.get(name);

    if (bucket !== undefined && bucket.size > 0) {
      buckets.push(bucket);
    }
  }

  if (buckets.length === 0) {
    return 0;
  }

  buckets.sort((a, b) => b.size - a.size);

  let n = buckets[0].size;

  for (let i = 1; i < buckets.length; i += 1) {
    for (const member of buckets[i]) {
      let earlier = false;

      for (let j = 0; j < i; j += 1) {
        if (buckets[j].has(member)) {
          earlier = true;

          break;
        }
      }

      if (!earlier) {
        n += 1;
      }
    }
  }

  return n;
};

/**
 * The per-vertex twin of {@link adjacentCount}: how many traversers does ONE hop step emit from ONE
 * vertex?
 *
 * IT REUSES `unionOfBuckets` RATHER THAN SUMMING THE LABELS, and that is load-bearing, not tidy.
 * A vertex's `adjFrom`/`adjTo` is a `Map<label, Set<Edge>>`, so an edge labelled `['T','S']` sits in
 * BOTH buckets and `out('T','S')` would double-count it. That helper exists in this file precisely
 * to hold one copy of the overlap rule (its own header records item 1078's seven-copy drift), and it
 * is generic over `ReadonlyMap<string, ReadonlySet<T>>` — which is exactly the adjacency's shape.
 *
 * `both`/`bothE` IS out + in, SELF-LOOP INCLUDED TWICE. A self-loop is one edge from its source
 * and one from its target, so it is in `adjFrom` AND `adjTo` — which is the TinkerPop ground truth
 * this file already records on `edgeHopSeededCount`: on 4 `T` edges including a self-loop,
 * `outE(T)` and `inE(T)` are both 4 while `bothE(T)` is 8.
 *
 * THE UNTYPED HOP IS DECLINED. `out()` traverses every incident edge, and a vertex keeps no total
 * — the union across every bucket would be correct but is not O(1), and summing the buckets
 * overcounts a multi-label edge. The general path answers it.
 */
const SEEDABLE_HOPS: ReadonlySet<string> = new Set(['out', 'in', 'both', 'outE', 'inE', 'bothE']);

/**
 * Can {@link seededHopDegree} answer this step at all?
 *
 * IT IS CHECKED BEFORE THE ID LOOP, NOT INSIDE IT. Asked per resolving id, an UNTYPED hop would
 * decline for a seed set where something resolves and return 0 for one where nothing does — the same
 * query answered two ways depending on the data. The answer 0 happens to be right in that case, but
 * the route must not depend on it.
 */
const seedableHop = (step: Step): boolean =>
  SEEDABLE_HOPS.has(step.kind) &&
  (step as Step & { readonly labels?: readonly string[] }).labels !== undefined &&
  (step as Step & { readonly labels: readonly string[] }).labels.length > 0;

const seededHopDegree = (step: Step, vertex: Vertex): number | undefined => {
  const outward = (labels: readonly string[]): number | undefined =>
    labels.length === 0 ? undefined : unionOfBuckets(labels, vertex.adjFrom ?? EMPTY_ADJ);

  const inward = (labels: readonly string[]): number | undefined =>
    labels.length === 0 ? undefined : unionOfBuckets(labels, vertex.adjTo ?? EMPTY_ADJ);

  switch (step.kind) {
    case 'out':
    case 'outE':
      return outward(step.labels);
    case 'in':
    case 'inE':
      return inward(step.labels);
    case 'both':
    case 'bothE': {
      const o = outward(step.labels);
      const i = inward(step.labels);

      return o === undefined || i === undefined ? undefined : o + i;
    }
    default:
      return undefined;
  }
};

const EMPTY_ADJ: ReadonlyMap<string, ReadonlySet<Edge>> = new Map();

/**
 * `count()` over an ID-SEEDED source: `V(ids).count()` and `V(ids).<one hop>.count()`.
 *
 * THE MULTIPLICITY IS `sourceFromIds`', NOT A SET'S. That generator walks the ids IN ORDER and
 * yields one traverser per RESOLVING id with no dedup — so a DUPLICATE id counts twice and a MISSING
 * one not at all. `V('a','a').count()` is 2.
 *
 * AND IT RESOLVES THROUGH `asStringId`, so a non-string id RAISES here exactly as it does in
 * `applySource`. Item 1643 shipped a seeding rewrite that answered where the general path raised,
 * and only a pre-existing test caught it; this rung would have the same hole if it resolved ids
 * itself.
 *
 * Everything else declines to the general path: more than one intermediate step, an edge source with
 * a hop, an untyped hop, a filter.
 */
const idSeededCount = (
  source: Step & { readonly ids?: readonly ID[] },
  mid: readonly Step[],
  graph: Graph,
): number | undefined => {
  const { ids } = source;

  if (ids === undefined || ids.length === 0) {
    return undefined;
  }

  if (mid.length === 0) {
    let n = 0;

    for (const id of ids) {
      const found =
        source.kind === 'V'
          ? graph.getVertexById(asStringId(id))
          : graph.getEdgeById(asStringId(id));

      if (found) {
        n += 1;
      }
    }

    return n;
  }

  // A hop needs a VERTEX to hop from, and only one step may follow the source — a filter or a second
  // hop is the general path's business.
  if (mid.length > 1 || source.kind !== 'V' || !seedableHop(mid[0])) {
    return undefined;
  }

  let total = 0;

  for (const id of ids) {
    const vertex = graph.getVertexById(asStringId(id));

    if (!vertex) {
      continue;
    }

    const degree = seededHopDegree(mid[0], vertex);

    if (degree === undefined) {
      return undefined;
    }

    total += degree;
  }

  return total;
};

/**
 * `V().hasId(ids).count()` / `E().hasId(ids).count()`: how many DISTINCT ids resolve?
 *
 * THE MULTIPLICITY IS NOT {@link idSeededCount}'S, AND THE DIFFERENCE IS LOAD-BEARING. The
 * seeded source walks the id LIST (`sourceFromIds`), so `V('a','a').count()` is **2**; `hasId` is a
 * FILTER over the element set — `step.ids.includes(v.id)`, one test per element — so
 * `V().hasId('a','a').count()` is **1**. That is item 1306's finding, which is why `hasId(ids)` is
 * not rewritten to `V(ids)` wholesale, and it is why this is a second rung rather than a call into
 * the first one.
 *
 * AND A NON-STRING ID MATCHES NOTHING RATHER THAN RAISING, which is the other half of the same
 * asymmetry: ids are strings here, `includes` does not coerce, and `V(5)` throws while
 * `V().hasId(5)` answers 0 (item 1643 shipped a rewrite that got this backwards and a pre-existing
 * test caught it). So non-strings are skipped here, NOT passed through `asStringId`.
 */
/**
 * `V().hasId(ids).<one hop>.count()`: the degree sum over the DISTINCT resolving ids.
 *
 * The dedup is {@link distinctIdCount}'s and the degree is {@link seededHopDegree}'s — so this
 * differs from {@link idSeededCount}'s hop arm in exactly one way, the multiplicity, which is the
 * one way the two spellings genuinely differ.
 */
const distinctIdDegreeSum = (ids: readonly ID[], hop: Step, graph: Graph): number | undefined => {
  const seen = new Set<string>();
  let total = 0;

  for (const id of ids) {
    if (typeof id !== 'string' || seen.has(id)) {
      continue;
    }

    seen.add(id);

    const vertex = graph.getVertexById(id);

    if (!vertex) {
      continue;
    }

    const degree = seededHopDegree(hop, vertex);

    if (degree === undefined) {
      return undefined;
    }

    total += degree;
  }

  return total;
};

const distinctIdCount = (ids: readonly ID[], kind: 'V' | 'E', graph: Graph): number => {
  const seen = new Set<string>();
  let n = 0;

  for (const id of ids) {
    // Not `asStringId` — see the header. A numeric id cannot equal any element's string id.
    if (typeof id !== 'string' || seen.has(id)) {
      continue;
    }

    seen.add(id);

    if (kind === 'V' ? graph.getVertexById(id) : graph.getEdgeById(id)) {
      n += 1;
    }
  }

  return n;
};

const adjacentCount = (labels: readonly string[], graph: Graph): number | undefined => {
  if (labels.length === 0) {
    return graph.edgeCount; // every edge, traversed once from its own endpoint
  }

  if (labels.length === 1) {
    return graph.edgesByLabel.get(labels[0])?.size ?? 0;
  }

  if (graph.multiTypeEdgeCount === 0) {
    // No edge sits in two buckets, so the union IS the sum and every bucket stays O(1).
    let n = 0;

    for (const label of labels) {
      n += graph.edgesByLabel.get(label)?.size ?? 0;
    }

    return n;
  }

  // UNION_COUNT (item 1379). Several labels AND a two-type edge somewhere, so the sum overcounts —
  // but the UNION is still cheap, and declining here sent the query to the traverser pipeline at
  // ~495 ns an edge (item 1378: 198.045 ms against 0.008 for the single-label spelling).
  //
  // An edge belongs to exactly one FIRST bucket, so count it where it first appears: bucket 0
  // contributes its `.size` untouched, and bucket `i` counts only what no earlier bucket holds.
  // That is item 1377's transform applied to a count instead of an iteration.
  //
  // CAPPED, because bucket `i` pays `i` membership tests per edge: the work is bounded by
  // `k x |E|` for `k` labels, which is far under the pipeline at the two or three labels a query
  // actually names and is not measured above that. Past the cap this declines as it always did.
  if (labels.length > UNION_COUNT_MAX_LABELS) {
    return undefined;
  }

  return unionOfBuckets(labels, graph.edgesByLabel);
};

/**
 * `hasLabel(a, b, …)` keeps a vertex carrying ANY of the labels, so the answer is
 * the union of the buckets — which is only a SUM when they cannot overlap. A
 * vertex may carry several labels, so the multi-label case needs the union and is
 * left to the general path rather than guessed at.
 */
const labelledCount = (labels: readonly string[], graph: Graph): number | undefined => {
  if (labels.length === 1) {
    return graph.verticesByLabel.get(labels[0])?.size ?? 0;
  }

  // THE UNION, where this used to decline unconditionally (item 1382). A vertex may carry several
  // labels, so summing buckets overcounts — but the union is cheap and needs no overlap counter,
  // which matters here because the graph tracks `multiTypeEdgeCount` for EDGES and nothing
  // equivalent for vertex labels, so the old `labels.length !== 1` decline never consulted the data
  // at all. Measured: `hasLabel('P')` 0.0070 ms against `hasLabel('P','Q')` 9.294, identical at
  // every overlap fraction because the decline was unconditional.
  if (labels.length === 0 || labels.length > UNION_COUNT_MAX_LABELS) {
    return undefined;
  }

  return unionOfBuckets(labels, graph.verticesByLabel);
};
