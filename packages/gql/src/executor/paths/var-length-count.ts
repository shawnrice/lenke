/**
 * COUNTING A VAR-LENGTH PATH WITHOUT WALKING IT — the closed-form rung for `-[:T]->{m,n}`.
 *
 * THE LARGEST SELF-CONTAINED UNIT IN `shortcuts.ts`, and it was found by ownership rather than by
 * theme (item 1669). `shortcuts.ts` is not a tangle — 169 of its 173 symbols sit in no cycle at all
 * — it is a flat fan-out from 13 `detect*` entry points over ~10,000 lines of helpers. So the
 * question that yields a module boundary is not "what is cyclic" but "who can REACH this": 17
 * helpers here are reachable from `detectVarLengthCount` and from nothing else, which makes them its
 * machinery rather than the file\'s.
 *
 * THE TRAIL TABLES ARE THE SUBTLE PART AND THEY ARE WHY THIS IS ONE MODULE. A WALK may revisit;
 * a TRAIL may not reuse an edge. So a closed-form count over a walk is a degree recurrence, while
 * the same count over a trail must SUBTRACT the paths that reuse an edge — which at depth 3 is
 * `reusedTrailsAt3` and at depth 4 needs the pair multiplicities in `Trail4Tables`. Those
 * corrections are only correct TOGETHER with the recurrence they correct; separating them would let
 * one be changed without the other, and the failure mode is a wrong COUNT, not a slow one.
 *
 * `depth4Admissible` and `mirrorAdmissible` are the guards that decide when the closed form may be
 * used at all. They stay here for the same reason.
 */

import type { Edge, Graph, Vertex } from '@lenke/core';

import type { Clause, LabelExpr, PathPattern, Projection } from '../../ast.js';
import { edgesOfTypes, relTypeNames } from '../adjacency.js';
import type { CClause, CNode, Params, Row } from '../core.js';
import { csrAskedBefore, csrFor, csrIsBuilt } from '../csr-cache.js';
import { vacuousLabel } from '../labels.js';
import { seekedSeeds } from '../matching.js';
import type { InlinePred } from '../routes/inline-gate.js';
import { inlineHolds } from '../routes/inline-gate.js';
import { columnName } from '../rows.js';
import { alwaysTrue, chainGatesOf, countStarColumn, gateWith } from '../shortcuts.js';
import { acyclicCountRow } from './acyclic-count.js';

/**
 * A one-hop count whose ONLY constraint is a label on one end: the DEGREE SUM over that end's
 * label bucket, or `null` when neither walk fits and the caller must keep its per-edge walk.
 *
 * The unfiltered branch of {@link buildOneHopCount} had two rungs — the O(1) bucket size when
 * BOTH ends are unconstrained, and a per-edge walk testing both endpoints' labels otherwise —
 * so a start label `vacuousLabel` could not elide fell off a cliff. At 200,000 vertices and
 * 600,000 `E` edges, min of 9 over three alternated rounds:
 *
 *   MATCH (a)-[:E]->(b)   RETURN count(*)     0.001 ms   <- bucket size, unchanged
 *   MATCH (a:P)-[:E]->(b) RETURN count(*)    44.734 ms -> 18.048 ms   2.48x
 *   MATCH (a)-[:E]->(b:P) RETURN count(*)   156.784 ms -> 35.777 ms   4.38x
 *   MATCH (a:P)<-[:E]-(b) RETURN count(*)   160.251 ms -> 35.880 ms   4.47x
 *   MATCH (a:Q)-[:E]->(b) RETURN count(*)    36.981 ms ->  7.530 ms   4.91x
 *   MATCH (a:S)-[:E]->(b) RETURN count(*)    30.736 ms ->  0.004 ms   7684x
 *
 * The `:S` row is the one that settles that this was a missing rung and not a tuning question:
 * FOUR vertices with ZERO edges, and the query scanned 600,000 edges to find none. A label is
 * a per-vertex constraint; nothing about the degree-sum walk ever needed a predicate.
 *
 * Both walks are REUSED rather than reimplemented, with the inline branch's bare-predicate
 * device: they take their constraint from `pa`/`pb` and apply `pred.fn` on top, so an
 * always-TRUE predicate reduces each to "iterate the label bucket, sum the degree". The
 * alternative — a third loop — is what this file has already paid for once: the far endpoint
 * sat on the per-edge tally for eight items because its fit rule was a separate copy.
 *
 * MODULE SCOPE, AND THAT IS MEASURED, NOT STYLISTIC. Written inline in the closure
 * `buildOneHopCount` returns, this cost the two spellings that ALREADY took the walk a
 * consistent 0.95-0.96x — `clause WHERE start` and `inline start`, slower in all three rounds,
 * on a path whose only textual change was one extra disjunct evaluated once per query. Hoisted,
 * they return to 1.00-1.01x. That is `ts-closure-size-is-load-bearing` for the FOURTH time in
 * this file (items 119, 141, 159), and the first time it was predicted by the note at the call
 * site rather than discovered.
 */
/**
 * `count(*)` over a bounded var-length OUT hop, by DEGREE ARITHMETIC in O(V + E) rather than by
 * enumerating the O(paths) walks (item 573).
 *
 * The native engine has answered this shape algebraically since item 64 (`try_degree_algebra`);
 * TS enumerated, and the gap is ALGORITHMIC rather than the data-layout ceiling item 566
 * measured. Priced at 40,000 vertices / 120,000 edges, one case per process:
 *
 *   MATCH (a:P)-[:T]->{1,2}(y) RETURN count(*)              ts 300.22ms   nv 0.61   491x
 *   MATCH (a:P)((x)-[e:T]->(y)){1,2} RETURN count(*)           252.74          0.65  391x
 *
 * 479,998 paths against a V+E of 160,000, so enumeration is doing ~3x the work a closed form
 * needs — before the per-element constant.
 *
 * THE ARITHMETIC, for `max <= 2` and `Dir::Out`, mirroring the native function so the two cannot
 * drift: a 1-hop path is one wanted out-edge of a source whose target passes; a 2-hop path
 * `s -> y -> z` is one such edge times `y`'s own PASSING out-degree. A TRAIL then excludes the
 * single path that reuses the same edge, `s -> s -> s` over a self-loop, which `deg(s)` counted;
 * a WALK permits it and makes no correction. `{0,n}` adds the zero-length path per source, whose
 * endpoint is the SOURCE itself and so is the one row an endpoint test applies to directly.
 *
 * WALK/TRAIL ONLY. The degree algebra counts node-repeating paths, which SIMPLE and ACYCLIC
 * forbid — those have to enumerate, and `pattern.mode` is checked for exactly that.
 *
 * `set.size` is what makes the degree precompute cheap: a vertex's wanted out-degree is a sum of
 * per-label set sizes, O(#types) rather than O(degree) — so the whole first pass is O(V) when no
 * endpoint test needs a per-neighbour look. An endpoint test forces the per-neighbour walk and
 * the pass becomes O(E), which is still the closed form's budget.
 */
export type DegreeCountSpec = {
  types: string[] | undefined;
  min: number;
  max: number;
  isTrail: boolean;
  /** Walk the IN-adjacency instead of the out-adjacency — the mirror spelling (item 744). */
  inward: boolean;
  startName: string | undefined;
  /**
   * A per-SEED test, from either spelling of a start predicate (item 1907) — `undefined` when
   * there is none.
   *
   * **SOUND BECAUSE EVERY ARM OF THIS RUNG ACCUMULATES OVER THE SOURCE LIST, which is worth
   * stating because the arithmetic is not obviously per-source.** The level arrays `u_j` span all
   * vertices, as they must — a path traverses them — but the answer is read off as
   * `sum over sources s of u_j(s)`, the depth-3 trail correction's terms are each anchored at the
   * SOURCE (a self-loop at the source, an edge out of it), and `trailCorrectionAt`/`trailsAt4From`
   * take `srcIdx` / a source index. So restricting the sources restricts exactly the outer sum and
   * nothing the tables hold.
   */
  seedPasses?: (v: Vertex) => boolean;
  /**
   * The SOURCE LIST, seeked through the index when one serves the start predicate (item 1979) —
   * `undefined` when there is no start predicate, where the sources are the start label's extent
   * and there is nothing to seek.
   *
   * `undefined` ALSO MEANS "NO INDEX SERVED IT", in which case the caller keeps the label-extent
   * path it always had. Routing the unindexed case through the seeker's generator instead cost
   * 1.37-1.72x — see `seekedSeeds`, which exists for exactly this distinction.
   *
   * **A SUPERSET, NOT THE ANSWER, which is why `seedPasses` still runs over it.**
   * `seedVertices` narrows by label and by whatever index serves the node, and its own contract is
   * that "the seed only has to be a SUPERSET (`matchNode` and the residual `WHERE` re-validate)" —
   * it also declines a seek that is not selective enough (`seekIsWorthIt`, break-even ~18%) and
   * falls back to the label scan, which is exactly what this rung did for every query before this.
   * So a broad seed resolves as it always did and a narrow one stops reading every vertex.
   *
   * **BOTH SPELLINGS MOVE TOGETHER FOR FREE**, which is item 583's requirement and the reason
   * this is a two-line change rather than a predicate lift: `compileLinear` already attaches a
   * clause `WHERE` to the compiled start node as `pred`/`seedHints`, so passing that node to
   * `seedVertices` seeks the clause form and the inline form alike. Measured on a 20,000-vertex
   * graph: both yield 1 candidate.
   */
  seeds?: () => readonly Vertex[] | undefined;
  passes: (v: Vertex) => boolean;
  /** True when `passes` cannot reject, so the degree is a set SIZE rather than a walk. */
  passesIsVacuous: boolean;
  // Item 3435: weight each walk by its LENGTH (`sum(path_length(p))`), in the level-recurrence arms only.
  byLength?: boolean;
  // Item 3462: weight each walk by its ENDPOINT's value (`sum(<far>.k)`), WALK level-recurrence arms only. A non-number
  // weighs NaN, which every sum carries through, so a NaN total is the caller's run-time decline.
  weight?: (v: Vertex) => number;
  // Item 3470: `avg`'s denominator, accumulated BESIDE the main total by the per-source frontier (the same frontier
  // carries both). `filled` is set only when that arm completes; otherwise the caller runs a second pass.
  divisor?: { readonly weight: (v: Vertex) => number; total: number; filled: boolean };
};
/** Bundled, not eight positional parameters: the arity limit, and the same reason
 *  `buildOneHopCount` bundles its `ends`. */
/**
 * `count(*)` over a bounded WALK of ANY depth, counted by LEVELS (item 588) — the TypeScript twin
 * of native's `walk_levels_total`.
 *
 *   u_0(v) = 1 if the endpoint test passes v, else 0
 *   u_j(v) = sum over wanted out-edges v -> y of u_{j-1}(y)
 *
 * so the answer is `sum over sources s, over j in min..=max, of u_j(s)`, one pass over the graph
 * per level instead of one per PATH. Specialize it to max = 2 by hand and it is
 * `varLengthDegreeCount`'s arithmetic term for term: `u_1(s)` is the passing out-degree its
 * `degreeOf` memoizes and `u_2(s)` the sum of neighbours' passing out-degrees.
 *
 * Item 587 shipped this in native, where the bench then priced the TS side of the SAME shape at
 * `ts 8362.9ms against ffi 5.6` — the largest TS/native gap in `bun run bench`, because TS had no
 * depth-3 rung at all and enumerated every path.
 *
 * THE LEVELS ARE DENSE ARRAYS OVER A FLATTENED ADJACENCY (item 589), not maps over vertices. Item
 * 588 shipped this as `Map<Vertex, number>` and left TS at 115x native, ASSERTING the map was the
 * cause. Measured rather than assumed, at 60,000 vertices / 180,000 edges:
 *
 *   cost is linear in depth          23.83 ms per level, intercept 3.12 ms
 *   walk the adjacency only           3.34 ms
 *   ... + one Map.get per edge       19.05        so the map is 15.71 of the 23.83
 *   ... + Map.get INDEX, dense read  19.52        going THROUGH a map to get an index is as slow
 *   one Map.set per vertex            2.30
 *   ------------------------------------------
 *   BUILD a CSR once (E map lookups) 18.28        one level's worth, paid once
 *   dense read from the built CSR     0.10 ms per level
 *   dense write per vertex            0.18
 *
 * So depth k goes from ~23.8k to ~18.3 + 0.3k. The map had to be removed from the per-level loop
 * ENTIRELY for that — resolving an index through a map per edge costs the same 19.5ms, which is why
 * the neighbour indices are precomputed instead of looked up.
 *
 * `Float64Array` holds exactly what the map held: a JS number IS an f64, and the sums run in the
 * same adjacency order, so this is a layout change and not a semantic one.
 *
 * WALK ONLY, exactly as in native. A trail forbids reusing an edge, which is not a function of the
 * current level: `u_j` would have to know which edges the walk already used, making it a map over
 * walks rather than over vertices.
 */
/**
 * The walks of length 3 from `v` that REUSE an edge — subtracted from `u_3(v)` to turn a walk count
 * into a trail count (item 601).
 *
 * MODULE SCOPE, not a closure inside `walkLevelCount`. Two reasons and they agree: the lint
 * complexity cap refused the enclosing function at 36, and [[ts-closure-size-is-load-bearing]]
 * records that a walk written INLINE in a returned closure gave UNRELATED queries a new slow mode
 * (4x). The arrays come in as parameters so nothing is captured.
 *
 * `off`/`nbr` are the flattened wanted-type adjacency, `pass` is `u_0` (the endpoint mask as 0/1),
 * `selfLoops[v]` the number of `v -> v` edges and `passDeg[v]` the PASSING out-degree.
 */
export const reusedTrailsAt3 = (
  v: number,
  off: Int32Array,
  nbr: Int32Array,
  pass: Float64Array,
  selfLoops: Float64Array,
  passDeg: Float64Array,
): number => {
  const end = off[v + 1];
  // e0 == e1: a self-loop at `v`, then any passing edge out of `v`. The walk ends at that third
  // edge's target, which is why the factor is the passing out-degree and not the raw one.
  let bad = selfLoops[v] * passDeg[v];

  for (let k = off[v]; k < end; k += 1) {
    const b = nbr[k];

    if (pass[b] === 0) {
      continue; // both remaining cases end at `b`
    }

    // e1 == e2: a self-loop at the landing, taken twice.
    bad += selfLoops[b];

    // e0 == e2: an edge back from `b` to `v`, then THIS edge again. COUNTED, not a boolean — two
    // parallel `v -> b` edges make `e0, b -> v, e2` a valid trail when `e0 !== e2`, so there is
    // one bad walk per reverse edge and "does a reverse edge exist" is the wrong question. A
    // mutant written that way is caught only by a fixture with parallel edges.
    const bEnd = off[b + 1];

    for (let j = off[b]; j < bEnd; j += 1) {
      if (nbr[j] === v) {
        bad += 1;
      }
    }
  }

  // All three equal: a self-loop at `v` used three times, ending back at `v`. Each of the three
  // terms above removed it once, so it comes back twice.
  return bad - 2 * selfLoops[v] * pass[v];
};
/**
 * Everything depth 4 needs beyond the depth-3 tables — bundled for the reason this file already
 * bundles `DegreeCountSpec` and native bundles `Trail3Tables`: the arity limit, and the
 * alternative is positional soup (item 692).
 */
export type Trail4Tables = {
  off: Int32Array;
  nbr: Int32Array;
  selfLoops: Float64Array;
  /** `walk_2(v)`, snapshotted before the level loop overwrote it. */
  walk2: Float64Array;
  /** `t3(v) = walk_3(v) − reusedTrailsAt3(v)`, the per-source depth-3 count. */
  t3: Float64Array;
  /** `m(u,v)` — the ordered-pair edge multiplicity, O(1) off an O(E) map. */
  mult: (u0: number, v0: number) => number;
};
/**
 * `u3(b, a)` — the 3-trails STARTING AT `b` that USE a given edge `a → b` (item 692).
 *
 * A trail uses each edge at most once, so that edge sits in exactly ONE of the three positions.
 * The cases are therefore DISJOINT and simply add, which is what replaces inclusion-exclusion over
 * depth 4's six equality events and its 63 intersections (item 600 declined to derive those; item
 * 687 sidestepped them). Validated 600/600 against brute force with 8/8 mutants caught (item 689).
 *
 * EDGE-IDENTITY-FREE, and that is load-bearing: this CSR carries neighbours only, so parallel edges
 * are indistinguishable slots and no `f ≠ e0` test could be written directly. Every such exclusion
 * reduces to a ±1 correction keyed on whether the edge LEAVES `b` — i.e. on `a === b`.
 *
 * Derived for a TRIVIAL endpoint mask, which is why the caller is gated on `passesIsVacuous`.
 */
export const usedTrailsAt3 = (b: number, a: number, t: Trail4Tables): number => {
  const { off, nbr, selfLoops, walk2, mult } = t;
  const bEnd = off[b + 1];
  const od = bEnd - off[b];
  const loops = selfLoops[b];
  let total = 0;
  let acc = 0;

  if (a === b) {
    // The edge is a SELF-LOOP at `b`, so it leaves `b` and competes with f1 and f2.
    //   f0 = e0: e0, then a 2-trail from b avoiding e0
    //   f1 = e0: a self-loop f0 ≠ e0, then e0, then f2 ∉ {f0, e0}
    total += walk2[b] - loops * od + (loops - 1) * (od - 2);
    total += (loops - 1) * (od - 2);

    // f2 = e0: a 2-trail b→c→b, then e0. The one f0 that IS e0 is removed AFTER the sum rather
    // than skipped inside it — that is what keeps this free of edge identities.
    for (let j = off[b]; j < bEnd; j += 1) {
      const c = nbr[j];

      acc += c === b ? loops - 2 : mult(c, b);
    }

    return total + acc - (loops - 2);
  }

  // The edge does not leave `b`, so it can be neither f0 nor f2 and only the landing tests matter.
  total += mult(b, a) * (od - 1);

  for (let j = off[b]; j < bEnd; j += 1) {
    acc += mult(nbr[j], a);
  }

  return total + acc;
};
/** `T4(s)` — the 4-trails starting at `s`, as `Σ_{e0: s→b} [ t3(b) − u3(b, s) ]` (item 692). */
export const trailsAt4From = (s: number, t: Trail4Tables): number => {
  const end = t.off[s + 1];
  let total = 0;

  for (let k = t.off[s]; k < end; k += 1) {
    const b = t.nbr[k];

    total += t.t3[b] - usedTrailsAt3(b, s, t);
  }

  return total;
};
/**
 * The ordered-pair edge multiplicity `m(u,v)`, as a lookup over an O(E) map.
 *
 * This is the "auxiliary O(E) structure" item 600b named and declined to assume. With it depth 4's
 * expensive term costs `Σ_b in(b)·out(b)` — the TWO-walk count — in lookups, where probing the
 * adjacency for the same number costs the THREE-walk count: item 689 measured 197x against
 * enumeration where item 686's adjacency-probing estimate predicted ~78x.
 *
 * A Map, against this function's own rule that "no level consults a Map at all" — that rule
 * protects depths 1-3, which never reach here. The alternative is a neighbour-SORTED CSR, which
 * item 688 priced as the wrong trade for TypeScript specifically, since this CSR is rebuilt per
 * QUERY while native's is a persistent overlay.
 */
export const pairMultiplicities = (
  off: Int32Array,
  nbr: Int32Array,
): ((u0: number, v0: number) => number) => {
  // ABLATION (item 1453): the multiplicity of (u, v) is how many times v appears in u's CSR
  // neighbour slice, which the slice itself answers. No Map, no boxed keys, no allocation.
  return (u0, v0) => {
    let seen = 0;
    const end = off[u0 + 1];

    for (let k = off[u0]; k < end; k += 1) {
      if (nbr[k] === v0) {
        seen += 1;
      }
    }

    return seen;
  };
};
/**
 * The per-LEVEL trail correction: what to SUBTRACT from the walk count at level `len`.
 *
 * PER LEVEL and not once per range, which is the distinction item 602 records — a correction
 * applied once for the whole range answers `{3,3}` correctly and `{1,3}` wrongly. Level 1 needs
 * none, since one edge cannot repeat.
 */
export const trailCorrectionAt = (
  len: number,
  srcIdx: Int32Array,
  u: Float64Array,
  csr: { off: Int32Array; nbr: Int32Array },
  masks: { pass: Float64Array; selfLoops: Float64Array; passDeg: Float64Array },
  tables4: Trail4Tables | undefined,
): number => {
  const { pass, selfLoops, passDeg } = masks;
  let bad = 0;

  // LEVEL 2: the one path that reuses a self-loop, `s -> s -> s`, and only when the endpoint
  // passes — the correction the `max <= 2` closed form already applied.
  if (len === 2) {
    for (const si of srcIdx) {
      bad += selfLoops[si] * pass[si];
    }
  } else if (len === 3) {
    // NOT gated on `tables4`: depth 3 never builds it, and gating here would silently drop the
    // level-3 correction for `max === 3` — caught by the brute-force oracle on the first run.
    for (const si of srcIdx) {
      bad += reusedTrailsAt3(si, csr.off, csr.nbr, pass, selfLoops, passDeg);
    }
  } else if (len === 4 && tables4 !== undefined) {
    // LEVEL 4 (item 692): `walk4(s) − T4(s)`, by the identity validated at items 687 and 689.
    for (const si of srcIdx) {
      bad += u[si] - trailsAt4From(si, tables4);
    }
  }

  return bad;
};
/**
 * Depth 4's tables, built at the end of LEVEL 3 — where `u` still holds `walk_3` (item 692).
 *
 * `reusedTrailsAt3` runs once per VERTEX, not once per edge: the identity needs `t3` at every
 * landing, and a landing is reached by `in(b)` different edges. That makes this O(V + the 2-walk
 * count), the same order as the depth-3 route's own work rather than a new asymptote (item 688).
 */
export const buildTrail4Tables = (
  walk3: Float64Array,
  csr: { off: Int32Array; nbr: Int32Array },
  masks: { pass: Float64Array; selfLoops: Float64Array; passDeg: Float64Array },
  walk2: Float64Array,
  mult: (u0: number, v0: number) => number,
): Trail4Tables => {
  const { off, nbr } = csr;
  const { pass, selfLoops, passDeg } = masks;
  const t3 = new Float64Array(walk3.length);

  for (let v = 0; v < walk3.length; v += 1) {
    t3[v] = walk3[v] - reusedTrailsAt3(v, off, nbr, pass, selfLoops, passDeg);
  }

  return { off, nbr, selfLoops, walk2, t3, mult };
};
/**
 * The depth-3/4 trail correction's masks, all three O(V + E) off the CSR.
 *
 * `pass` is `u_0` — the endpoint mask as 0/1, captured BEFORE the level loop overwrites `u`.
 * `selfLoops[v]` counts wanted `v -> v` edges, and `passDeg[v]` is the PASSING out-degree, which is
 * what the `e0 == e1` term needs: that walk ends at the third edge's target, so the factor is the
 * passing out-degree and not the raw one. All three are built with the same mask the level loop
 * uses, so a correction can never count an edge the walk would not have traversed.
 */
export const buildTrailMasks = (
  u0: Float64Array,
  csr: { off: Int32Array; nbr: Int32Array },
): { pass: Float64Array; selfLoops: Float64Array; passDeg: Float64Array } => {
  const { off, nbr } = csr;
  const pass = Float64Array.from(u0);
  const selfLoops = new Float64Array(pass.length);
  const passDeg = new Float64Array(pass.length);

  for (let v = 0; v < pass.length; v += 1) {
    const end = off[v + 1];
    let sl = 0;
    let pd = 0;

    for (let k = off[v]; k < end; k += 1) {
      const y = nbr[k];

      if (y === v) {
        sl += 1;
      }

      pd += pass[y];
    }

    selfLoops[v] = sl;
    passDeg[v] = pd;
  }

  return { pass, selfLoops, passDeg };
};
/**
 * The four CSR tables the per-source routes read, exactly the ones {@link csrFor} returns. Named so
 * the two routes take one argument rather than four and stay inside the lint's parameter cap.
 */
type PerSourceTables = {
  readonly order: readonly Vertex[];
  readonly idx: ReadonlyMap<Vertex, number>;
  readonly off: Int32Array;
  readonly nbr: Int32Array;
};

/**
 * May a SEEDED count try the per-source route instead of the level recurrence? (item 1978)
 *
 * The recurrence is O(`levels` · (|V| + |E|)) WHATEVER the seed admits, because `u_j` spans every
 * vertex — item 1907's soundness argument ("the level arrays span all vertices, as they must — a
 * path traverses them") read as a cost statement. Item 1977 measured that: 22.9-25.4 ns PER VERTEX,
 * dead flat across 8x of |V|, for a query with ONE source, where the same count written as a
 * `COUNT { }` subquery cost 5.47 us — **83x at 20,000 vertices and 141x at 40,000, unbounded in |V|**.
 *
 * A pure function because it is the ROUTE CHOICE and a route choice is answer-equivalent: every
 * mutant of an inline gate survives the differential tests, so the arithmetic has to be reachable
 * from a unit test ([[perf-gate-needs-its-own-test]]). `var-length-gate.test.ts` owns it.
 *
 * IT IS DELIBERATELY NOT THE COST COMPARISON. `sources · deg^levels` against the recurrence
 * would be the natural gate and is wrong here: `deg` is an AVERAGE, and this repo's own fixtures
 * include ones piling 93% of the edges on 7% of the vertices (item 702), so a skewed graph makes
 * the estimate arbitrarily optimistic. The estimate only decides whether to ATTEMPT; the attempt
 * carries a WORK BUDGET and abandons, so skew costs bounded waste rather than a wrong route.
 *
 * AND IT REQUIRES A SEED. With no seed predicate `src` is every vertex (or every vertex of the
 * start label), the attempt could only ever blow its budget, and the 2x it would cost lands on
 * item 573's unseeded rung — the shape this file was built for.
 */
export const perSourceAdmissible = (seeded: boolean, sources: number, vertices: number): boolean =>
  seeded && sources > 0 && sources * PER_SOURCE_MIN_RATIO <= vertices;

/**
 * How much more selective than the whole vertex set a seed must be to attempt the per-source route.
 *
 * SWEPT, not chosen: see item 1978's entry. The per-source route wins hugely at one source and
 * loses only its bounded attempt when the seed is broad, so the threshold wants to sit well inside
 * the measured crossover rather than on it.
 */
const PER_SOURCE_MIN_RATIO = 8;

/**
 * The work a per-source attempt may spend before abandoning to the recurrence.
 *
 * Set to the RECURRENCE'S OWN COST, so an abandoned attempt costs at most what the route it falls
 * back to was always going to cost: the worst case is 2x and the typical case is item 1977's 83x.
 * That bound is what makes the admissibility test above allowed to be approximate.
 */
export const perSourceBudget = (levels: number, vertices: number, edges: number): number =>
  levels * (vertices + edges);

/**
 * Item 3439: the far test per vertex SLOT, evaluated at most once per query. Both per-source arms ask it on every
 * visit, and a vertex is reached from many sources (S5: ~495,000 visits over 200,000 vertices, each an `inlineHolds`).
 * The memo changes only HOW OFTEN a vertex is asked, never WHICH vertices are, so a raising predicate raises on the
 * same set. Per query, never cached: the predicate reads properties, which `topologyVersion` does not track.
 */
const slotPasses = (order: readonly Vertex[], spec: DegreeCountSpec): ((v: number) => boolean) => {
  const { passes } = spec;

  if (spec.passesIsVacuous) {
    return (v) => passes(order[v]);
  }

  // 0 = not yet asked, 1 = passes, 2 = fails.
  const memo = new Uint8Array(order.length);

  return (v) => {
    const known = memo[v];

    if (known !== 0) {
      return known === 1;
    }

    const ok = passes(order[v]);

    memo[v] = ok ? 1 : 2;

    return ok;
  };
};

/**
 * Item 3462: the endpoint weight per CSR slot, read once per slot rather than once per reach (`slotPasses`' idea). A
 * frontier reaches one vertex from many sources and at several levels, so the unmemoized property read cost the gated
 * census bW10 ~2.6x its own `count(*)`. `undefined` (no weight) is the plain count's 1, without a call.
 */
const slotWeight = (
  order: readonly Vertex[],
  weight: ((v: Vertex) => number) | undefined,
): ((v: number) => number) | undefined => {
  if (weight === undefined) {
    return undefined;
  }

  const memo = new Float64Array(order.length);
  const known = new Uint8Array(order.length);

  return (v) => {
    if (known[v] === 0) {
      memo[v] = weight(order[v]);
      known[v] = 1;
    }

    return memo[v];
  };
};

/**
 * A WALK count from each source, as a frontier carrying multiplicity.
 *
 * `u_0 = passes` propagated BACKWARDS is what the recurrence computes, so `u_j(s)` is the number of
 * j-walks from `s` ending at a passing vertex. Forwards from one source that is a frontier
 * expansion of depth `max` — the same sums, and no |V|-wide vector.
 *
 * RETURNS `undefined` RATHER THAN A NUMBER IT CANNOT GUARANTEE, in two cases that are both about
 * agreeing with the route it replaces:
 *
 *   over budget         the graph was too dense for this route; the caller runs the recurrence.
 *   past 2^53           the recurrence sums f64 and so does this, and both are EXACT for integers
 *                       below 2^53 — which is why reordering the sums cannot change the answer and
 *                       byte-identity survives. Above it they could round differently, so this
 *                       declines instead. A walk count that large is unreachable in practice; the
 *                       guard costs one comparison per level and makes the claim total.
 */
const perSourceWalkCount = (
  src: readonly Vertex[],
  tables: PerSourceTables,
  spec: DegreeCountSpec,
  budget: number,
): number | undefined => {
  const { order, idx, off, nbr } = tables;
  const { min, max, passes } = spec;
  const weighed = spec.byLength === true;
  const holds = slotPasses(order, spec);
  const weigh = slotWeight(order, spec.weight);
  const { divisor } = spec;
  const divide = slotWeight(order, divisor?.weight);
  let work = 0;
  let total = 0;
  let below = 0;

  for (const s of src) {
    if (min === 0 && passes(s)) {
      total += 1;
    }

    let frontier = new Map<number, number>([[idx.get(s) ?? 0, 1]]);

    for (let len = 1; len <= max; len += 1) {
      const next = new Map<number, number>();

      // Item 3490: KEYS then `get`, not `for (const [v, c] of frontier)`: the entry form builds a `[key, value]` array per
      // element (item 3040's finding), 799k arrays for one gated `WALK {1,3}` sum. Same insertion order, so the
      // weighted total adds in the same sequence and keeps its bits.
      for (const v of frontier.keys()) {
        const c = frontier.get(v)!;
        const end = off[v + 1];

        work += end - off[v];

        if (work > budget) {
          return undefined;
        }

        for (let k = off[v]; k < end; k += 1) {
          const w = nbr[k];

          next.set(w, (next.get(w) ?? 0) + c);
        }
      }

      frontier = next;

      if (len >= min) {
        for (const v of frontier.keys()) {
          const c = frontier.get(v)!;

          if (holds(v)) {
            total += (weighed ? c * len : c) * (weigh === undefined ? 1 : weigh(v));
            below += divide === undefined ? 0 : c * divide(v);
          }
        }
      }
    }

    if (total > Number.MAX_SAFE_INTEGER) {
      return undefined;
    }
  }

  if (divisor !== undefined) {
    divisor.total = below;
    divisor.filled = true;
  }

  return total;
};

/**
 * A TRAIL count from each source, by enumerating trails over CSR POSITIONS.
 *
 * THIS NEEDS NO INCLUSION-EXCLUSION AT ALL, which is the part worth stating. The recurrence
 * counts WALKS and subtracts edge-reuse terms — `trailCorrectionAt`'s depth-2/3/4 closed forms,
 * derived over items 600/601/692 and the reason the detector is bounded at 4. Enumerating from one
 * source instead, "no edge reused" is just a mark per position, so the correction has nothing to
 * correct and the DEPTH BOUND is not needed on this route.
 *
 * POSITIONS, NOT NEIGHBOURS. One CSR position is one EDGE — `csr-cache` builds `nbr` from
 * `edgesOfTypes`, which dedupes a MULTI-LABEL edge through a `Set`, so a position cannot be the
 * same edge twice. Marking neighbours instead would forbid two PARALLEL edges to the same vertex,
 * which are distinct edges and a legal trail: item 600 records parallel edges as exactly what
 * breaks a naive correction, and they break a naive enumeration the same way.
 *
 * The depth bound still applies to whether the DETECTOR admits the query; this route does not
 * widen it. Relaxing the detector because this route is exact is a separate change with its own
 * correctness argument, and item 692 is what that mistake costs.
 */
const perSourceTrailCount = (
  src: readonly Vertex[],
  tables: PerSourceTables,
  spec: DegreeCountSpec,
  budget: number,
): number | undefined => {
  const { order, idx, off, nbr } = tables;
  const { min, max, passes } = spec;
  const weighed = spec.byLength === true;
  const holds = slotPasses(order, spec);
  // Item 3668: the trail's used edges as a MARK over the CSR slots, not a `Set<number>`. The walk adds and deletes a slot
  // per edge it steps over, and that churn made the Set rebuild its backing store again and again: census S8
  // `MATCH p = (a:Q WHERE a.k < 10)-[:E]->{1,3}(b) RETURN sum(path_length(p))` built ~688k stores over 5,891 sources.
  // A slot is an edge position in `nbr`, so the mark is the same membership test with nothing allocated per step.
  const used = new Uint8Array(nbr.length);
  let work = 0;
  let total = 0;
  let blown = false;

  const extend = (v: number, len: number): void => {
    if (blown) {
      return;
    }

    if (len >= 1 && len >= min && holds(v)) {
      total += weighed ? len : 1;
    }

    if (len === max) {
      return;
    }

    const end = off[v + 1];

    work += end - off[v];

    if (work > budget) {
      blown = true;

      return;
    }

    for (let k = off[v]; k < end; k += 1) {
      if (used[k] === 1) {
        continue;
      }

      used[k] = 1;
      extend(nbr[k], len + 1);
      used[k] = 0;

      if (blown) {
        return;
      }
    }
  };

  for (const s of src) {
    if (min === 0 && passes(s)) {
      total += 1;
    }

    extend(idx.get(s) ?? 0, 0);

    if (blown) {
      return undefined;
    }
  }

  return total;
};
/**
 * `u_0`: 1 per passing vertex, or its weight (item 3462). A helper for `walkLevelCount`'s complexity cap, with the
 * unweighted loop kept exactly as it was rather than calling a constant-1 weight per vertex.
 */
const seedLevel = (
  u: Float64Array,
  order: readonly Vertex[],
  passes: (v: Vertex) => boolean,
  weight: ((v: Vertex) => number) | undefined,
): void => {
  if (weight === undefined) {
    for (let i = 0; i < order.length; i += 1) {
      u[i] = passes(order[i]) ? 1 : 0;
    }

    return;
  }

  for (let i = 0; i < order.length; i += 1) {
    u[i] = passes(order[i]) ? weight(order[i]) : 0;
  }
};

export const walkLevelCount = (graph: Graph, spec: DegreeCountSpec): number => {
  const { types, min, max, isTrail, inward, startName, passes, seedPasses } = spec;
  // The flattened adjacency, from the cross-query cache — see {@link csrFor}. The tables are READ
  // ONLY from here down, which is the property that lets them be shared.
  const { order, idx, off, nbr } = csrFor(graph, inward, types);
  /*
   * SEEKED WHEN AN INDEX SERVES THE START PREDICATE (item 1979). This used to be the start
   * label's WHOLE EXTENT, copied, and then `seedPasses` ran on every vertex of it — so a selective
   * equality on an indexed key never consulted the index and the rung was O(|V|) for a one-source
   * query. Item 1906's sibling rung has seeded through `seedVertices` since it was built, and the
   * cost of the difference, measured on the identical pattern with the identical clause seed and
   * only the projection changed: `RETURN DISTINCT x.name` 2.9 us flat in |V| against
   * `RETURN count(*)` 85 / 348 / 734 / 3866 us at 5k / 20k / 40k / 160k vertices — **897x at 160k,
   * and the count does strictly LESS work than the projection it loses to.**
   */
  const seeked = spec.seeds?.();
  // A VACUOUS start label is every vertex (item 2814): use the CSR's own `order` rather than copying the label
  // bucket, which also lets `srcIdx` below be the identity instead of a `Map.get` per source.
  const everyVertex =
    startName === undefined || vacuousLabel(graph, { kind: 'label', name: startName });
  const unfiltered =
    seeked ?? (everyVertex ? order : [...(graph.verticesByLabel.get(startName) ?? [])]);
  // FILTERED ONCE, HERE, so every later reader — the depth-3 correction's `for (const s of src)`
  // and `srcIdx`, which `trailCorrectionAt` and `trailsAt4From` index by — sees the same set.
  const src = seedPasses === undefined ? unfiltered : unfiltered.filter((v) => seedPasses(v));

  /*
   * THE PER-SOURCE ROUTE (item 1978), and WHERE IT SITS IS HALF THE WIN — which is a
   * correction of my own first attempt, measured. `src` is resolved above it because the route
   * needs the seed applied; everything BELOW it is O(|V|) that a taken route never pays.
   *
   * Placed after the two `Float64Array(|V|)` vectors and the |V| `passes` init pass — one line
   * further down, which looked equivalent — the same route measured **1.25-1.28x** instead of the
   * **1.55-1.88x** it measures here, because the preamble it was skipping over was most of what
   * remained. [[frame-attribution-trap]]'s lesson in a new shape: the saving is bounded by what is
   * ABOVE the branch, not by what the branch replaces.
   *
   * It takes a SEEDED, SELECTIVE count off a route that is O(levels · (|V| + |E|)) however narrow
   * the seed is, which is item 1977's finding.
   *
   * IT CAN DECLINE, and the fall-through below is the recurrence running exactly the code it ran
   * before — nothing it reads has been allocated or mutated by a declined attempt.
   */
  if (perSourceAdmissible(seedPasses !== undefined, src.length, order.length)) {
    const budget = perSourceBudget(max, order.length, nbr.length);
    const tables = { order, idx, off, nbr };
    const quick = isTrail
      ? perSourceTrailCount(src, tables, spec, budget)
      : perSourceWalkCount(src, tables, spec, budget);

    if (quick !== undefined) {
      return quick;
    }
  }

  // f64 accumulators, which is what the Map held: a JS number IS an f64, so this stores the same
  // bits and sums in the same adjacency order. Not a semantic change, a layout one.
  let u = new Float64Array(order.length);
  let next = new Float64Array(order.length);

  seedLevel(u, order, passes, spec.weight);

  // The sources' indices, resolved ONCE. They are read at every level, and when the start label is
  // absent that is one map lookup per vertex per level — the same cost this route exists to remove.
  const srcIdx = new Int32Array(src.length);

  // `src` IS `order` when nothing seeked or filtered it, so slot `i` is vertex `i` (item 2814).
  if (src === order) {
    for (let i = 0; i < src.length; i += 1) {
      srcIdx[i] = i;
    }
  } else {
    for (let i = 0; i < src.length; i += 1) {
      srcIdx[i] = idx.get(src[i]) ?? 0;
    }
  }

  let total = 0;

  // THE TRAIL CORRECTION (item 601), for `max === 3` only. A trail forbids reusing an EDGE, which
  // the level recurrence cannot express — `u_j` would have to know which edges the walk already
  // used. But at depth 3 the walks to exclude are exactly those where two of `e0, e1, e2`
  // coincide, and each case collapses to a countable term:
  //
  //   e0 == e1  forces a == b == c, i.e. a SELF-LOOP at the source, then any third edge out of it
  //   e1 == e2  is its mirror: an edge out, then a self-loop at the landing taken twice
  //   e0 == e2  forces a == c and b == d — the 2-cycle `a -> b -> a` reusing the first edge
  //   all three equal is a self-loop used three times, subtracted by all three terms above, so it
  //   returns with coefficient 2
  //
  // Each endpoint test applies at the walk's LAST node, which is why the terms carry different
  // `pass` factors: `e0 == e1` ends at the third edge's target, `e1 == e2` and `e0 == e2` end at
  // the landing `b`, and the triple case ends back at the source.
  //
  // Verified against brute-force triple enumeration over 400 random graphs admitting SELF-LOOPS
  // and PARALLEL EDGES (item 600) — parallel edges are what break a naive version, because two
  // parallel `a -> b` edges make `e0, b -> a, e2` a VALID trail when `e0 !== e2`, and the
  // `e0 == e2` term must subtract only the one walk whose third edge is literally the first.
  //
  // `selfLoops` and the PASSING out-degree are O(V + E) off the CSR. The `e0 == e2` term is not:
  // it needs the multiplicity of an ordered pair and this adjacency is in edge-insertion order,
  // so it probes the landing's segment and costs the TWO-WALK count. That is still a factor of
  // the average degree below enumerating three-walks, which is the whole win (item 600b corrects
  // an earlier claim that it was O(V + E)).
  // DEPTH 2 joins the level recurrence at item 699. It used to take the `max <= 2` closed form,
  // which is the SAME arithmetic over the Map-based adjacency rather than the flat CSR — and
  // measured SLOWER than depth 3 while counting a third as many paths (15.4 ms against 9.2 at
  // 50,000 vertices / degree 3). Its correction is the one-self-loop term the old path already
  // applied, and it is already in `trailCorrectionAt`'s `len === 2` branch.
  //
  // Relaxing the dispatch bound WITHOUT this line answers the WALK count — 450,000 against the
  // trail's 449,998 — which is item 692's mistake exactly, caught here by printing the answers
  // beside the times (item 600's rule) rather than by any timing.
  // Item 3435: 1 weighs each level by its length (`sum(path_length(p))`), 0 counts it once.
  const lengthWeight = Number(spec.byLength === true);
  const trail2 = isTrail && max === 2;
  const trail3 = isTrail && max === 3;
  // DEPTH 4 (item 692) reuses every depth-3 table and adds three things of its own. It is gated on
  // `passesIsVacuous` because the depth-4 terms were derived for a TRIVIAL endpoint mask (items
  // 687-689) and nothing validates them against a filtered one; the detector refuses otherwise.
  const trail4 = isTrail && max === 4;
  const trailCorr = trail2 || trail3 || trail4;
  const trailMasks = trailCorr ? buildTrailMasks(u, { off, nbr }) : undefined;

  // DEPTH 4's extra state, built only when `trail4` so no shallower depth pays for it. See
  // `pairMultiplicities` for why a Map is the right trade here and the wrong one for native.
  const mult = trail4 ? pairMultiplicities(off, nbr) : undefined;
  // `u` is swapped per level, so without this the depth-4 terms would read a vector that has
  // already been overwritten.
  let walk2Snap: Float64Array | undefined;
  let tables4: Trail4Tables | undefined;

  // The ZERO-LENGTH path, whose endpoint is the SOURCE — one row per source row. `src` may hold a
  // vertex more than once, so this counts rows rather than summing `u_0` over distinct vertices.
  if (min === 0) {
    for (const s of src) {
      if (passes(s)) {
        total += 1;
      }
    }
  }

  for (let len = 1; len <= max; len += 1) {
    for (let v = 0; v < order.length; v += 1) {
      const end = off[v + 1];
      let acc = 0;

      for (let k = off[v]; k < end; k += 1) {
        acc += u[nbr[k]];
      }

      next[v] = acc;
    }

    const swap = u;

    u = next;
    next = swap;

    // OUTSIDE the `len >= min` gate on purpose: the recurrence runs at every level whatever `min`
    // is, and `{4,4}` needs the level-2 and level-3 vectors even though neither is emitted.
    if (trail4) {
      if (len === 2) {
        walk2Snap = Float64Array.from(u);
      } else if (len === 3) {
        tables4 = buildTrail4Tables(u, { off, nbr }, trailMasks!, walk2Snap!, mult!);
      }
    }

    if (len >= min) {
      let level = 0;

      // AN INDEX LOOP, against `prefer-for-of`, and the exemption is measured rather than
      // asserted. `for (const i of srcIdx)` goes through the iterator protocol once per source
      // per LEVEL, and cost 0.97x at `{1,3}` and 0.92x at `{1,6}` over three alternated rounds,
      // one case per process — the penalty scaling with depth is the tell. I had written "within
      // noise of the indexed form" in this comment BEFORE measuring it, which was wrong.
      // oxlint-disable-next-line typescript/prefer-for-of -- 8% at depth 6; see the numbers above
      for (let i = 0; i < srcIdx.length; i += 1) {
        level += u[srcIdx[i]];
      }

      if (trailCorr) {
        level -= trailCorrectionAt(len, srcIdx, u, { off, nbr }, trailMasks!, tables4);
      }

      total += level * (lengthWeight * len + 1 - lengthWeight);
    }
  }

  return total;
};
/**
 * Does this spec take the LEVEL RECURRENCE rather than the `max <= 2` closed form?
 *
 * A named predicate rather than an inline condition because it is the ROUTE CHOICE, and because
 * `varLengthDegreeCount` is at the lint complexity cap — an extra `||` in there is refused.
 *
 *   - a WALK at ANY depth: the recurrence is exact, nothing is forbidden (item 587/589).
 *   - a TRAIL at EXACTLY 3: the recurrence plus `reusedTrailsAt3`'s four-term correction
 *     (item 601). This is the DEFAULT spelling — `parsePathMode` returns `trail` with no keyword
 *     — so `-[:K]->{3}` lands here, and it is the shape that had no rung at all before.
 *   - a TRAIL at 4: admitted, via `trailsAt4From` and `buildTrail4Tables` (item 692's depth-4
 *     correction). **This paragraph said "a TRAIL at 4 or more: still refused" until item 2623
 *     measured it** — lowering the bound below to 3 moves a `{1,4}` trail count from 21 to 13.
 *   - a TRAIL at 5 or more: still refused. The correction grows a term per coinciding PAIR and the
 *     pairs start interacting; item 600 derived depth 3 and item 692 depth 4, and neither derived 5.
 *   - `max <= 2`: unchanged, runs the code it has always run.
 *
 * **THE TRAIL BOUND IS NOW `spec.max <= 4` AND IT IS LOAD-BEARING** — item 2623 forced it to 3 and
 * the `{1,4}` trail answered 13 against 21. The paragraph here used to describe a `spec.max === 3`
 * clause as "a SECOND LINE OF DEFENCE, not the active guard", on the reasoning that
 * `detectVarLengthCount` refused `max > 3` for anything but a walk so a depth-4 trail never arrived.
 * That detector bound has since moved with the depth-4 correction, and the clause became active.
 *
 * `!spec.isTrail` here is ALSO load-bearing: dropping it caps a WALK at depth 4, and a depth-5 walk
 * answers 14 against 46. **Do not read `varLengthDegreeCount`'s note about its own `!spec.isTrail`
 * being unreachable as applying to this one** — same condition, different function, opposite
 * coverage (item 2623 mutated each separately to find that out).
 *
 * Kept anyway, for the same reason the `!spec.isTrail` clause was kept before this item: whoever
 * derives the depth-4 correction will relax the detector first, and this is then the one line
 * standing between a depth-4 trail and a depth-3 correction that does not apply to it. A guard
 * against a future relaxation is not the same as a guard against nothing — but it should not be
 * mistaken for the one under test, which is what cost this item a mutation round.
 */
export const takesTheLevelRecurrence = (spec: DegreeCountSpec): boolean =>
  spec.max >= 2 && (!spec.isTrail || spec.max <= 4);
export const varLengthDegreeCount = (graph: Graph, spec: DegreeCountSpec): number => {
  // DEPTH 3+ IS A DIFFERENT ALGORITHM, and it is dispatched here rather than in the detector so
  // that both of the detector's closures keep exactly the captures they had (item 583's split, and
  // [[ts-closure-size-is-load-bearing]] behind it). `max <= 2` runs the code it has always run.
  //
  // `!spec.isTrail` is UNREACHABLE TODAY and kept deliberately — a mutant removing it SURVIVES,
  // because `detectVarLengthCount` already refuses `max > 2` for anything but a walk, and the two
  // closures there are this function's only callers. Item 583 deleted a guard in exactly that
  // position as dead code; this one stays because the condition it duplicates is a RECORDED OPEN
  // TARGET. A trail past two hops needs its own inclusion-exclusion over edge-reuse shapes, and
  // whoever lands that will relax the detector's bound — at which point this is the one line
  // standing between a trail and the walk's arithmetic, which would answer 32 where the trail
  // answers 28. A guard against a future relaxation is not the same as a guard against nothing.
  //
  // THAT HAPPENED, AT ITEM 692, EXACTLY AS WRITTEN. The depth-4 closed form relaxed the detector's
  // bound to 4 and left this bound at 3, so a depth-4 trail fell through to the `max <= 2`
  // arithmetic and answered the WALK count — 3 where the trail answers 0 on a triangle. The
  // brute-force oracle (item 690) caught it on its first run. The bound is now `max <= 4`, and the
  // same note applies again to whoever lands depth 5.
  if (takesTheLevelRecurrence(spec)) {
    return walkLevelCount(graph, spec);
  }

  const { types, min, max, isTrail, startName, passes, passesIsVacuous, seedPasses } = spec;
  // `edgesOfTypes`, NOT a sum of per-label `set.size`. A MULTI-LABEL edge sits in several of
  // this box's buckets, so summing their sizes counts it once per label it carries — which is
  // what `multi-label-edges.test.ts` ("a reachability walk visits each edge once") caught,
  // answering 8 where the walk answers 3. That helper already dedupes through a `Set` and keeps
  // the O(1) routes for a single wanted type and a single-bucket graph, so the degree stays a
  // set SIZE in the common case and becomes a deduped walk only when it has to.
  //
  // My own `[:T|U]` sweep cases did NOT catch this: their T and U edges were disjoint, so right
  // and wrong agreed. Seventh coinciding fixture in this run of ticks, and the first the repo's
  // existing suite caught rather than a probe.
  const edgesOf = (v: Vertex): Iterable<Edge> => {
    const box = v.adjFrom;

    return box === undefined ? [] : edgesOfTypes(box, types);
  };
  // THE SECOND HOP IS FORWARDS ONLY. Items 584/585 built a BACKWARDS accumulation here —
  // per passing vertex, walk its in-edges and add one to each source's count — because the
  // forward walk is flat in how selective the endpoint test is while inversion scales with
  // it. Item 1788 DELETED it as unreachable, and the reason is the early return above:
  // `takesTheLevelRecurrence` sends every `max >= 2` spec to `walkLevelCount`, and the
  // inversion's own gate required `max >= 2`. Below that return `max` can only be 1, so the
  // block could not be entered. Proven with a sentinel inside it: zero hits across 4,505 gql
  // tests, all 21 projects, the seven fuzzers' 20,000 random queries and a 17-shape corpus
  // spanning both path modes at depths 1-6 — while the same sentinel at this function's ENTRY
  // fired for 10 of those 17, so it was live.
  //
  // It was SUPERSEDED rather than lost. Item 584's signature was the selectivity asymmetry
  // (355.24ms rejecting everything against 446.49 accepting everything, 1.26x); measured
  // against `walkLevelCount` at 200,000 vertices and 400,000 edges that ratio is unchanged at
  // 1.26x (13.1ms against 16.5) — but in MILLISECONDS rather than hundreds of them. The route
  // that replaced it is roughly 27x faster, so the win inversion bought no longer exists to
  // buy. Rebuilding it belongs on `walkLevelCount` or nowhere.

  // The PASSING out-degree, memoized per vertex. Keyed on the vertex OBJECT: audit item 321
  // prices that at 30.5ns against 59.7 for the id string, and this is read once per edge.
  const deg = new Map<Vertex, number>();
  const degreeOf = (v: Vertex): number => {
    const hit = deg.get(v);

    if (hit !== undefined) {
      return hit;
    }

    const it = edgesOf(v);
    let n: number;

    if (passesIsVacuous && it instanceof Set) {
      n = it.size; // the O(1) route: one wanted type, or a graph of one edge label
    } else {
      n = 0;

      for (const e of it) {
        if (passes(e.to)) {
          n += 1;
        }
      }
    }

    deg.set(v, n);

    return n;
  };
  /*
   * SEEKED TOO (item 1979), and it has to be: this is the `max <= 1` arm and `walkLevelCount` is
   * the `max >= 2` one. Seeking only one of them would make a `{1,1}` count cost |V| where `{1,2}`
   * costs a seek — a cliff between adjacent bounds, which is the same mistake as a cliff between
   * two spellings.
   */
  const sources =
    spec.seeds?.() ??
    (startName === undefined
      ? graph.verticesById.values()
      : (graph.verticesByLabel.get(startName) ?? []));
  let total = 0;

  for (const s of sources) {
    // THE SEED GATE, before any term — a source that fails it contributes no path of any length.
    // Still required with a seeked `sources`: the seek is a SUPERSET (see `DegreeCountSpec.seeds`).
    if (seedPasses !== undefined && !seedPasses(s)) {
      continue;
    }

    // The zero-length path: its endpoint is the SOURCE.
    if (min === 0 && passes(s)) {
      total += 1;
    }

    if (max === 0) {
      continue;
    }

    for (const e of edgesOf(s)) {
      const y = e.to;

      if (min <= 1 && passes(y)) {
        total += 1; // the 1-hop path s -> y
      }

      if (max >= 2) {
        total += degreeOf(y);

        // A trail excludes the one path that reuses THIS edge, `s -> s -> s`, which
        // `degreeOf(s)` counted — and only when that endpoint passes.
        if (isTrail && y === s && passes(s)) {
          total -= 1;
        }
      }
    }
  }

  return total;
};
/**
 * `MATCH (a:A)-[:T]->{m,n}(b:B) RETURN count(*)` — answer it with {@link varLengthDegreeCount}.
 *
 * NARROW, and every condition earns its place:
 *
 * - **OUT only, `1 <= max <= 2`, WALK or TRAIL.** The arithmetic is the native engine's and
 *   carries its limits: an unbounded or deeper quantifier has no two-term closed form here, and
 *   SIMPLE / ACYCLIC forbid the node-repeating paths the degree product counts.
 * - **No `unit`.** The parenthesized GROUP spelling reaches this through item 569's
 *   `dropUnreadGroupBinds`, which turns a group whose bindings nothing reads into exactly this
 *   abbreviated form — so one implementation serves both spellings and they cannot diverge in
 *   cost. A group that still carries bindings keeps the walk, because a per-rep LIST is the
 *   answer rather than a filter. In the AST that is `hopFrom`; `unit` is the COMPILED shape.
 * - **No per-hop rel predicate** (`plainRel` minus its quantifier test) and **no clause WHERE**.
 *   A per-rep predicate folds into the native twin as a traversal mask (item 572); this is the
 *   TS side's first step and does not attempt it.
 * - **Endpoint LABEL is admitted**, as the `passes` test. A vacuous label is detected and
 *   `passesIsVacuous` keeps the degree a sum of set SIZES — item 566's note that a label which
 *   excludes nothing must not be allowed to turn a degree product into a per-edge scan.
 */
/**
 * The PATTERN half of {@link detectVarLengthCount}'s shape test — a lone bounded OUT var-length
 * hop between two bare nodes.
 *
 * Its own function because the detector sits on the complexity gate: inline, the chain read 38
 * against a maximum of 35. `tallyGroupShapes` and `genQuantifiedGroup` were split for the same
 * reason, and the gate has been right each time.
 *
 * `selector` DEFAULTS to the string 'walk' (all walks) rather than to undefined, so the guard is
 * `!== 'walk'`. Written as `!== undefined` it declines EVERY query — which is how this started,
 * and the measurement showed no change at all until it was found.
 *
 * The ENDPOINT node is no longer required to be plain (item 583): its constraint is carried as an
 * `InlinePred` and applied per reached endpoint. The detector decides whether it can be carried.
 */
/**
 * Is this mode's depth bounded by the TRAIL closed form's reach?
 *
 * A WALK takes the level recurrence at any depth, and `acyclic` takes a DFS that is exact at any
 * depth (its COST, not its correctness, is what its work budget guards) — so only a TRAIL is held at
 * four hops, which is where its correction's terms stop (item 2002).
 */
const boundedByTrailCorrection = (mode: PathPattern['mode']): boolean =>
  mode !== 'walk' && mode !== 'acyclic';

export const degreeCountShape = (pattern: PathPattern): boolean => {
  if (
    pattern.pathVar !== undefined ||
    pattern.segments.length !== 1 ||
    (pattern.selector !== undefined && pattern.selector !== 'walk') ||
    (pattern.mode !== undefined &&
      pattern.mode !== 'trail' &&
      pattern.mode !== 'walk' &&
      // `acyclic` IS ADMITTED BUT GOES NOWHERE NEAR THIS FILE'S ARITHMETIC (item 2002). It is
      // routed to `acyclic-count.ts`'s DFS by its own closure in `detectVarLengthCount`, BEFORE
      // `isTrail` is computed — because `isTrail` is `mode !== 'walk'`, so letting an acyclic
      // pattern reach the level recurrence would hand it the TRAIL correction and answer a trail
      // count. That is item 692's wrong answer with a different mode name.
      pattern.mode !== 'acyclic')
  ) {
    return false;
  }

  const [seg] = pattern.segments;
  // The ENDPOINT `node` is deliberately NOT read here (item 583) — its constraint is carried, not
  // refused, and `detectVarLengthCount` decides whether it can be.
  const { rel } = seg;

  return !(
    seg.hopFrom !== undefined ||
    seg.nested !== undefined ||
    rel.quantifier === undefined ||
    (rel.direction !== 'out' && rel.direction !== 'in') ||
    (rel.properties?.length ?? 0) > 0 ||
    rel.where !== undefined ||
    rel.variable !== undefined
  );
};
/**
 * Whether a depth-4 TRAIL may take the closed form (item 692) — true for every other shape.
 *
 * Depth 4 is admitted with no endpoint PREDICATE. Its terms were derived and validated for a
 * TRIVIAL endpoint mask (items 687-689) and nothing checks them against a filtered one — so a
 * carried predicate falls back to enumeration here, and a LABEL is admitted and decided at RUN TIME
 * by the closure, because a label every vertex carries is trivial and only the graph can say so
 * (item 1399). It used to refuse a label here too; that cost 11-13x and the measurements are below.
 *
 * THE MASK CONSTRAINT IS A CORRECTNESS CONSTRAINT, NOT CONSERVATISM — measured at item 1400.
 * Removing the closure's runtime decline, so a FILTERING label reaches the depth-4 terms, answers
 * **−3** on randomized multigraphs: with a non-trivial mask the correction subtracts more than the
 * walk count it corrects. Item 1399 had measured that same removal as "correct and 9.9x faster" on
 * two 100,000-vertex fixtures — out-degree 1, one long cycle, no self-loops, no parallel edges, i.e.
 * none of the structures the correction exists for. The guard in `trail-count-bruteforce.test.ts`
 * now covers this; do not relax it on the strength of a hand-built fixture.
 *
 * The test has to be STATIC. `passesIsVacuous` is the flag that actually matters, but it is a
 * QUERY-TIME value — it calls `vacuousLabel(graph, …)` — and `walkLevelCount` returns a number with
 * no way to decline once chosen. So this refuses on the SYNTAX, which is stricter than necessary: a
 * label every node happens to carry would be vacuous at runtime and is refused here anyway.
 *
 * THAT "STRICTER THAN NECESSARY" IS NOW PRICED AT 11-13x (item 1398), on a 100,000-vertex graph
 * where every vertex carries `P` so the label rejects nothing. Same answer, 400,000, every row:
 *
 *   MATCH ()-[:E]->{1,4}()           43.2 ms   closed form
 *   MATCH (a:P)-[:E]->{1,4}()        32.2 ms   closed form — a START label is fine
 *   MATCH ()-[:E]->{1,4}(b:P)       433.7 ms   DECLINED to the general matcher
 *   MATCH (a:P)-[:E]->{1,4}(b:P)    478.9 ms   DECLINED
 *   MATCH (a:P)-[:E]->{1,3}(b:P)     20.8 ms   depth 3 takes it WITH the far label
 *
 * A windowed profile of the declined row confirms the route, not just the cost: no
 * `walkLevelCount`, no `varLengthDegreeCount`, no `trailsAt4From` — it is `flatAdj` 36.6%,
 * `evalLabelExpr` 15.6%, `trailEnds` 14.6%, `walkSegments` 8.1%.
 *
 * AND `flatAdj` 36.6% IS ATTRIBUTION, NOT AN AVAILABLE WIN — do not read this list as a target
 * list. Item 1916 priced the one substitution that frame invites (its `Array.from(bucket)` replaced
 * by a `Set` iterator held in the DFS frame) at **2.099 ms of a 513.78 ms row, 0.4%**, and declined
 * it. Both forms pay the Set traversal; only the allocation is removed. The refutation and its
 * three arms are recorded above `FlatAdj` in `matching.ts`.
 *
 * THE GATE ITSELF IS CORRECT and must not be relaxed on its own: the depth-4 terms are derived for a
 * trivial mask, and item 692 already shipped that mistake once — the walk count, 450,000 against the
 * trail's 449,998, caught by printing answers beside times. Fixing this needs a way to DECLINE AFTER
 * CHOOSING, so the closure can test `vacuousLabel` with the graph in hand and fall back when the
 * label really does filter. That is an architecture change to how detectors hand back work, not a
 * predicate tweak, which is why it is priced here rather than taken.
 */
export const depth4Admissible = (
  max: number,
  mode: string | undefined,
  endPred: unknown,
): boolean =>
  // `acyclic` IS EXEMPT because none of this predicate's reasoning applies to it: the depth-4
  // rule guards the TRAIL closed form, whose terms are derived for a trivial endpoint mask. The
  // acyclic route is a DFS with no terms and applies the endpoint test per reached endpoint, so a
  // filtering label is not a hazard there (item 2002).
  max !== 4 || mode === 'walk' || mode === 'acyclic' || endPred === undefined;
/**
 * Whether the MIRROR spelling (`<-[:T]-{n,m}`) may take this route (item 744).
 *
 * `true` for every forward query. For a backward one it needs the LEVEL RECURRENCE, which is the
 * only route taught about direction: it builds a CSR from the named adjacency and hands `{off,
 * nbr}` on, so the trail correction inherits the direction. `takesTheLevelRecurrence` is
 * `max >= 2`, so a shallower or UNBOUNDED mirror would fall to the `max <= 2` arithmetic, whose
 * `degreeOf` reads the out-adjacency directly and would answer the FORWARD count for a backward
 * query.
 *
 * Its own function rather than three clauses inline, because `detectVarLengthCount` sits ON the
 * complexity gate — inline it read 36 against a maximum of 35, which is the same reason this file
 * already factors out `depth4Admissible`.
 *
 * BOTH CLAUSES ARE REDUNDANT TODAY, which is why a mutant replacing this whole body with `true`
 * SURVIVES (item 744 recorded that survivor as unexplained; item 745 explains it):
 *
 *   - `max === 1` cannot reach here. `dropVacuousQuantifier` removes a `{1,1}` quantifier outright
 *     (`vacuousQuantifier`: `min === 1 && max === 1` plus a plain rel), so `degreeCountShape` then
 *     sees `rel.quantifier === undefined` and refuses the segment before this is consulted.
 *   - `max === null` is refused nine lines below, for BOTH directions, by the depth bound
 *     `max === null || max < 1 || (max > 4 && mode !== 'walk')`.
 *
 * It stays for the reason this file keeps `!spec.isTrail`: the hazard is real and the guard is
 * against a RELAXATION of either condition above. Below `max >= 2`, `varLengthDegreeCount` falls to
 * arithmetic whose `edgesOf` reads `v.adjFrom` directly, and it cannot decline once chosen — it
 * returns a number. So the only place to refuse is here, upstream, and item 692 is the record of
 * exactly this guard-against-a-future-relaxation being needed when the future arrived.
 */
export const mirrorAdmissible = (inward: boolean, max: number | null): boolean =>
  !inward || (max !== null && max >= 2);
/** The compiled FAR node of a one-pattern, one-segment match, or `undefined` (item 2823). */
const compiledFarNode = (cm: CClause | undefined): CNode | undefined =>
  cm?.kind === 'match' && cm.patterns.length === 1 ? cm.patterns[0].segments[0]?.node : undefined;

/**
 * The quantified count read from its FAR end, or `undefined` when that does not apply (item 2823).
 *
 * The count of walks (or trails) from any start into a qualifying end is the count of walks from that end, read
 * backwards, to any start — the same path multiset reversed. So with no start predicate and a start label every
 * vertex carries, and an index that serves the end predicate, seed the seeked ends, flip the direction, move the
 * end predicate onto the seeds, and let every vertex pass at the far side. A far anchor (`(b WHERE b.uid = $k)`)
 * read 11.5 ms walking from all 200,000 starts.
 */
const farSeededCount = (
  graph: Graph,
  params: Params,
  a: {
    readonly types: string[] | undefined;
    readonly min: number;
    readonly max: number;
    readonly isTrail: boolean;
    readonly inward: boolean;
    readonly eff: string | undefined;
    readonly startLabel: LabelExpr | undefined;
    readonly startPred: InlinePred | undefined;
    readonly endPred: InlinePred | undefined;
    readonly farNode: CNode | undefined;
    readonly binding: Map<string, unknown>;
  },
): number | undefined => {
  const { endPred, farNode, eff, binding } = a;

  if (
    a.startPred !== undefined ||
    endPred === undefined ||
    farNode === undefined ||
    (a.startLabel !== undefined && !vacuousLabel(graph, a.startLabel))
  ) {
    return undefined;
  }

  const far = seekedSeeds(graph, farNode, new Map(), params);

  if (far === undefined) {
    return undefined;
  }

  // ONLY ONCE THE REVERSED TABLES ARE WARM OR ASKED FOR (item 2824). `walkLevelCount` reads the CSR for the
  // direction it walks, and the reversal walks the OTHER one: on a graph whose forward tables are warm, a one-off
  // far-anchored count would pay a cold O(|V| + |E|) build (~190 ms at 200,000 x 5) where the forward walk costs
  // ~15 ms. So the ask-history policy every CSR route uses (items 1889/2093) decides, keyed as `csrHopRoute` keys
  // these tables: a first ask walks forward as before, a repeated one reverses.
  const flipped = !a.inward;
  const key = `hop:${flipped ? '<' : '>'}${a.types === undefined ? '*' : a.types.join('\u0000')}`;

  if (!csrIsBuilt(graph, flipped, a.types) && !csrAskedBefore(graph, key)) {
    return undefined;
  }

  return varLengthDegreeCount(graph, {
    types: a.types,
    min: a.min,
    max: a.max,
    isTrail: a.isTrail,
    inward: flipped,
    startName: eff,
    passes: alwaysTrue,
    seedPasses: (v: Vertex): boolean =>
      (eff === undefined || v.labelSet.has(eff)) && inlineHolds(endPred, v, binding, params, graph),
    seeds: () => far,
    passesIsVacuous: true,
  });
};

export const detectVarLengthCount = (
  clauses: readonly Clause[],
  /*
   * THE COMPILED CLAUSES, for ONE purpose: the compiled start node carries a clause `WHERE` as
   * `pred`/`seedHints`, which is what lets `seedVertices` seek either spelling (item 1979). The raw
   * `clauses` above decide the SHAPE, exactly as before; this decides only where the sources come
   * from. `detectReachableShortcut` takes the same pair for the same reason.
   */
  compiled: readonly CClause[],
  // `Row[] | undefined`, uniquely among the detectors: a depth-4 trail's endpoint label may be
  // VACUOUS, which only the graph can say, so this rung is admitted at compile time and declines at
  // run time (item 1399). `undefined` means "the general clause loop must run", which is the
  // contract `fastPath` already documented for a rung that does not exist at all.
): ((graph: Graph, params: Params) => Row[] | undefined) | null => {
  /*
   * CONDITIONALLY REDUNDANT AND KEPT (item 2465). Relaxed to `< 2`, a three-clause shape such as
   * `[match, for, return]` is still refused — the destructure below takes the FIRST TWO clauses, so
   * `ret` becomes the `for` and the kind check rejects it. Measured, not reasoned: with only this
   * guard relaxed, `MATCH (a:P)-[:E]->{1,2}(x:P) FOR y IN [1] RETURN count(*)` still answers `null`.
   *
   * It stays because the two guards refuse for DIFFERENT reasons. This one means "the shape is not a
   * bare MATCH + RETURN"; the kind check means "these two clauses are not a match and a return". A
   * future linear form with a trailing clause after the `RETURN` would make the second check pass on
   * the first two clauses while this one correctly refuses.
   */
  if (clauses.length !== 2) {
    return null;
  }

  const [m, ret] = clauses;
  const [cm] = compiled;

  if (m?.kind !== 'match' || m.optional || m.patterns.length !== 1 || ret?.kind !== 'return') {
    return null;
  }

  const [pattern] = m.patterns;
  const { column, byLength, shape, weight, divisor } = countColumnOf(ret.projection, pattern);

  if (column === null || (ret.projection.orderBy ?? []).length > 0) {
    return null;
  }

  if (!degreeCountShape(shape)) {
    return null;
  }

  const [seg] = pattern.segments;
  const { rel, node } = seg;
  const { min, max } = rel.quantifier!;
  const inward = rel.direction === 'in';

  // Refusing here keeps a shallow or unbounded mirror on the route it has always taken, rather
  // than letting a relaxed bound meet arithmetic that was not relaxed with it — the mistake items
  // 692 and 699 both made one depth down.
  if (!mirrorAdmissible(inward, max)) {
    return null;
  }

  // DEPTH (item 588). `max > 2` was refused outright; a WALK now takes the level recurrence, so
  // only a TRAIL is still bounded at two. The bound is the trail CORRECTION: at two hops there is
  // exactly one way to reuse an edge and the closed form subtracts it, while at three there are
  // several interacting ways and no single term. Native drew the line in the same place at item
  // 587, which is what keeps the two engines on one answer.
  // ACYCLIC IS EXEMPT FROM THE DEPTH CEILING, and that is not a relaxation of the trail bound.
  // The ceiling exists because the TRAIL correction is a closed form whose terms are derived per
  // depth ("at two hops there is exactly one way to reuse an edge … at three there are several
  // interacting ways and no single term"). A DFS has no terms: it is exact at any depth, and the
  // only risk is COST, which its work budget catches by declining to the general clause loop —
  // the loop that runs this shape today, so a decline is a no-op rather than a regression.
  if (max === null || max < 1 || (max > 4 && boundedByTrailCorrection(pattern.mode))) {
    return null;
  }

  if (lengthWeightDeclines(byLength, min, max, pattern.mode, weight)) {
    return null;
  }

  const types = relTypeNames(rel.label);

  if (types === null) {
    return null;
  }

  const endLabel = node.label;

  if (endLabel !== undefined && endLabel.kind !== 'label') {
    return null;
  }

  // THE ENDPOINT PREDICATE, from EITHER spelling, and the two must be one route (item 583).
  //
  // `(y WHERE y.age > 50)` and `(y) WHERE y.age > 50` are the same question. Carrying only the
  // inline one would have CREATED a cliff — 270.82ms against 334.13 before this, and the inline
  // side alone would have gone to ~45. Items 303/304 are the precedent and the warning: an
  // inline `{k: 1}` reached `inlineOf` through the pattern node while the identical clause
  // `WHERE` cost 4708.2ms against 33.9, "139x, item 125's bug class at the far end of the
  // family". `chainGatesOf` + `gateWith` is the composition they built for exactly this, so both
  // spellings reach the same `InlinePred` here.
  //
  // The predicate is applied per REACHED endpoint, not per node in the store — which is why this
  // needs no fault fallback where native's `node_pass_mask` does (items 570, 572). The rung
  // evaluates it on exactly the set the walk would.
  const gates =
    m.where === undefined ? undefined : chainGatesOf(m.where, pattern.start, pattern.segments);

  if (gates === null) {
    return null;
  }

  /*
   * A GATE ON THE START IS NOW CARRIED, FROM EITHER SPELLING (item 1907), where item 583
   * refused it. Its reason was a capability rather than a correctness one — "a filter on the SEED,
   * which this rung does not carry" — plus the observation that native needed a separate mask
   * (`node_pass_mask`, item 575) to do it. [[check-the-blocker-still-holds]]: the mechanism now
   * exists, `gateWith` already composes both spellings for the ENDPOINT, and every arm of this rung
   * accumulates over the source list, so restricting the sources restricts exactly the outer sum.
   *
   * AND BOTH SPELLINGS MOVE TOGETHER, WHICH IS ITEM 583'S OWN REASONING APPLIED RATHER THAN
   * DROPPED. It declined to keep "both of ITS spellings on the walk together rather than making a
   * new cliff" — so carrying only the clause form would have created exactly the inline-vs-clause
   * cliff this repo names first. `degreeCountShape`'s `plainNode(pattern.start)` is lifted in the
   * same change, so an inline `{k: v}` start reaches here too and goes through this one `gateWith`.
   *
   * COST OF THE REFUSAL, at 200,000 vertices / 1,000,000 edges: the unseeded count takes this rung
   * at 14.32 ms while BOTH seeded spellings reached no rung at all — 1978.42 (clause) and 1850.34
   * (inline), i.e. **129-138x**, and the same "a filter that makes a query slower is a declined
   * fast path" shape as audit item 159.
   */
  const startPred = gateWith(
    pattern.start,
    pattern.start.variable === undefined ? undefined : gates?.get(pattern.start.variable),
  );

  if (startPred === null) {
    return null;
  }

  const endPred = gateWith(
    node,
    node.variable === undefined ? undefined : gates?.get(node.variable),
  );

  if (endPred === null) {
    return null;
  }

  if (!depth4Admissible(max, pattern.mode, endPred)) {
    return null;
  }

  const startLabel = pattern.start.label;

  if (startLabel !== undefined && startLabel.kind !== 'label') {
    return null;
  }

  /*
   * **THE ACYCLIC ROUTE RETURNS BEFORE `isTrail` EXISTS, and that ordering is the safety
   * property** (item 2002). `isTrail` is `mode !== 'walk'`, so every arm below treats an acyclic
   * pattern as a trail and would answer a TRAIL count — item 692's wrong answer (a depth-4 trail
   * taking the walk arithmetic, 3 where the trail answers 0) with a different mode name. Returning
   * here means nothing below is reachable for `acyclic`, so there is no bound to keep in step.
   *
   * THE CLOSURE IS BUILT IN `acyclic-count.ts`, NOT HERE, and that is a lint gate's doing worth
   * recording: written inline it pushed this function to a complexity of 38 against a cap of 35 —
   * the cap this file's own note warns about ("`varLengthDegreeCount` is at the lint complexity cap
   * — an extra `||` in there is refused"). Moving it out is what the design said anyway: nothing
   * about ACYCLIC belongs in the file that owns the walk/trail arithmetic.
   */
  if (pattern.mode === 'acyclic') {
    return acyclicCountRow({
      types,
      min,
      max,
      inward,
      column,
      endLabel,
      endPred,
      startPred,
      startLabel,
      compiled: cm,
    });
  }

  const isTrail = pattern.mode !== 'walk';

  // TWO closures, not one with a branch inside it. The predicate-free case — which is everything
  // item 573 already carried — keeps the closure it had, capturing exactly what it captured, and
  // the new one is reached only by a query that has a predicate. The reason is prophylactic, and
  // the honest version of the measurement is worth having here because the first reading looked
  // like more than it was. Written as ONE closure, the unfiltered control read 183.87 / 190.39 /
  // 182.44 against 210.01 / 184.26 / 219.62 over three alternated isolated rounds at 200,000
  // vertices: mins 1.01x apart, but the spread went 1.04x to 1.19x, which looked like
  // [[ts-closure-size-is-load-bearing]] — the slow mode this file has measured five times. Split,
  // the same harness read 178.84 / 190.05 / 171.92 against 193.15 / 181.37 / 190.49: mins 1.055x
  // apart with the PRISTINE side now the looser one. The two runs disagree about which side is
  // tighter, both gaps are under the ~10% noise floor, so the first reading was noise and the
  // split did not fix a measured regression. It is kept because an unfiltered query running
  // literally the code it ran before cannot produce an ambiguous reading like that again —
  // which is the cheap half of the lesson.
  // THE PREDICATE-FREE CLOSURE NOW REQUIRES BOTH TO BE ABSENT, which keeps item 583's split
  // doing what it was for: an unfiltered query runs literally the code it ran before, with exactly
  // the captures it had ([[ts-closure-size-is-load-bearing]]). A start predicate routes to the
  // carrying closure below, which is reached only by a query that has one.
  if (endPred === undefined && startPred === undefined) {
    return (graph) => {
      // A VACUOUS endpoint label costs a per-edge test that cannot fail, which is the difference
      // between a degree product and a per-edge scan wearing one (item 566 / `effectiveLabel`).
      const eff =
        endLabel === undefined || vacuousLabel(graph, endLabel) ? undefined : endLabel.name;

      // DEPTH 4 DECLINES HERE, not in the detector (item 1399). Its terms are derived for a TRIVIAL
      // endpoint mask, so a label that really filters must not reach them — but a label every
      // vertex carries IS trivial, and refusing it on syntax cost **11-13x**: `{1,4}(b:P)` measured
      // 433.7 ms against 43.2 for the identical 400,000 answer, on a graph where every vertex is
      // `P`. `vacuousLabel` is a graph property, so this is the earliest point the question can be
      // asked; returning `undefined` sends the query to the general clause loop, which is where it
      // went before this item.
      if (max === 4 && isTrail && eff !== undefined) {
        return undefined;
      }

      return rowUnlessNaN(column, [
        {
          [column]: weightedTotal(graph, divisor, {
            types,
            min,
            max,
            isTrail,
            inward,
            startName: startLabel?.name,
            passes: eff === undefined ? alwaysTrue : (v: Vertex): boolean => v.labelSet.has(eff),
            passesIsVacuous: eff === undefined,
            byLength,
            weight,
          }),
        },
      ]);
    };
  }

  // THE FAR END, as compiled — for `farSeededCount`'s reversal (item 2823).
  const farNode = compiledFarNode(cm);

  return (graph, params) => {
    const eff = endLabel === undefined || vacuousLabel(graph, endLabel) ? undefined : endLabel.name;
    // One binding map reused across endpoints — the idiom `buildNodeCount` already uses, since
    // `inlineHolds` overwrites the node's own variable per element.
    const binding = new Map<string, unknown>();

    // SEED THE FAR END WHEN AN INDEX SERVES IT AND THE START IS FREE (item 2823) — see `farSeededCount`.
    // The far-seeded reversal counts walks without their length: a weighted sum takes the forward walk.
    const reversed =
      byLength || weight !== undefined
        ? undefined
        : farSeededCount(graph, params, {
            types,
            min,
            max,
            isTrail,
            inward,
            eff,
            startLabel,
            startPred,
            endPred,
            farNode,
            binding,
          });

    if (reversed !== undefined) {
      return [{ [column]: reversed }];
    }

    const passes =
      eff === undefined
        ? (v: Vertex): boolean => inlineHolds(endPred, v, binding, params, graph)
        : (v: Vertex): boolean =>
            v.labelSet.has(eff) && inlineHolds(endPred, v, binding, params, graph);
    // ONE BINDING MAP FOR BOTH TESTS, and a mutant is why it is not two. `inlineHolds` writes the
    // node's OWN variable, and a pattern's start and endpoint are necessarily different variables —
    // so the two tests write different keys and cannot overwrite each other. A separate map for the
    // seed test survived mutation, which is what an unnecessary one looks like; the idiom here is
    // already "one binding map reused", for the same reason.
    const seedPasses =
      startPred === undefined
        ? undefined
        : (v: Vertex): boolean => inlineHolds(startPred, v, binding, params, graph);

    return rowUnlessNaN(column, [
      {
        [column]: weightedTotal(graph, divisor, {
          types,
          min,
          max,
          isTrail,
          inward,
          startName: startLabel?.name,
          passes,
          seedPasses,
          /*
           * THE NODE IS `pattern.start` AS COMPILED, which is what makes both spellings seek
           * (item 1979). `compileLinear` attaches a clause `WHERE` reading the start to that node
           * as `pred`/`seedHints`, so `seedVertices` finds the same candidate for
           * `WHERE a.n = $p`, `(a {n: $p})` and `(a WHERE a.n = $p)` alike — no predicate lift
           * here, and no risk of carrying one spelling and not another.
           *
           * Only when there IS a start predicate — this closure is also reached by a query with
           * an ENDPOINT predicate and no start one, and such a node has nothing to seek.
           *
           * A MUTANT REMOVING THIS GUARD SURVIVES, and that is recorded rather than papered
           * over. Without a start predicate `seekedSeeds` finds no candidate and returns
           * `undefined`, so the rung takes the same path and answers the same number — the guard
           * saves one `indexCandidates` enumeration per query and changes nothing observable. It is
           * a COST guard, not a correctness one, and the mutation round cannot distinguish it from
           * a no-op. Kept because the shape it protects (endpoint predicate, no seed) is common and
           * the call buys it nothing; NOT claimed as tested.
           */
          seeds:
            startPred === undefined
              ? undefined
              : (): readonly Vertex[] | undefined =>
                  cm?.kind === 'match' && cm.patterns.length === 1
                    ? seekedSeeds(graph, cm.patterns[0].start, new Map(), params)
                    : undefined,
          // A carried predicate is never vacuous — it is the whole reason this arm exists.
          passesIsVacuous: false,
          byLength,
          weight,
        }),
      },
    ]);
  };
};

/**
 * Item 3435: `RETURN sum(path_length(p)) [AS c]` alone, where `p` is the pattern's own path variable: the
 * length-weighted walk count. A `p` read anywhere else in the MATCH (a clause or node `WHERE`) needs no check here:
 * `chainGatesOf` / `gateWith` already refuse such a predicate, and a `mentionsName` guard placed here SURVIVED its
 * mutant for that reason, so it came out (item 1016's rule); `var-length-path-length-sum.test.ts` pins both declines. Census S8 read 751 ms on the general path against 60 for the
 * same walk's `count(*)`. `sum` over no rows is 0 here, as the weighted count of no walks is.
 */
const pathLengthSumColumn = (proj: Projection, pattern: PathPattern): string | null => {
  const p = pattern.pathVar;
  const [item] = proj.items;
  const e = item?.expr;
  const arg = e?.kind === 'func' ? e.args[0] : undefined;

  if (
    p === undefined ||
    proj.star ||
    proj.distinct ||
    proj.groupBy !== undefined ||
    proj.having !== undefined ||
    proj.skip !== undefined ||
    proj.limit !== undefined ||
    proj.items.length !== 1 ||
    e?.kind !== 'func' ||
    e.name !== 'sum' ||
    e.distinct ||
    e.args.length !== 1 ||
    arg?.kind !== 'func' ||
    arg.name !== 'path_length' ||
    arg.args.length !== 1 ||
    arg.args[0].kind !== 'var' ||
    arg.args[0].name !== p
  ) {
    return null;
  }

  return item.alias ?? columnName(e);
};

/** `count(*)`'s column, else item 3435's `sum(path_length(p))` column, with the pattern `degreeCountShape` should judge. */
const countColumnOf = (
  proj: Projection,
  pattern: PathPattern,
): {
  column: string | null;
  byLength: boolean;
  shape: PathPattern;
  // Item 3462: the far endpoint's value as each walk's weight (`sum(<far>.k)`).
  weight?: (v: Vertex) => number;
  // Item 3469: `avg`'s denominator, a second weighted count the first total is divided by.
  divisor?: (v: Vertex) => number;
} => {
  const star = countStarColumn(proj);

  if (star !== null) {
    return { column: star, byLength: false, shape: pattern };
  }

  const far = farSumColumn(proj, pattern);

  if (far !== null) {
    return {
      column: far.column,
      byLength: false,
      shape: pattern,
      weight: far.name === 'count' ? presentOf(far.key) : weightOf(far.key),
      divisor: far.name === 'avg' ? presentOf(far.key) : undefined,
    };
  }

  const length = pathLengthSumColumn(proj, pattern);

  return length === null
    ? { column: null, byLength: false, shape: pattern }
    : { column: length, byLength: true, shape: { ...pattern, pathVar: undefined } };
};

/**
 * Item 3462: `RETURN sum(<far>.k) [AS c]` alone, where `<far>` is the quantified hop's own endpoint variable: the walk
 * count weighted by each endpoint's value. Census bW10 `MATCH WALK (a:Q WHERE a.k < 5)-[:E]->{1,3}(b) RETURN sum(b.n)`
 * read 533 ms on the general path against 46 for the same walk's `count(*)`, and the ungated form 11.6 s.
 */
const farSumColumn = (
  proj: Projection,
  pattern: PathPattern,
): { column: string; key: string; name: string } | null => {
  const far = pattern.segments[0]?.node.variable;
  const [item] = proj.items;
  const e = item?.expr;
  const arg = e?.kind === 'func' ? e.args[0] : undefined;

  if (
    far === undefined ||
    far === pattern.start.variable ||
    pattern.pathVar !== undefined ||
    !plainAggregateProjection(proj) ||
    e?.kind !== 'func' ||
    !FAR_FOLDS.has(e.name) ||
    e.distinct ||
    e.args.length !== 1 ||
    arg?.kind !== 'prop' ||
    arg.variable !== far
  ) {
    return null;
  }

  return { column: item.alias ?? columnName(e), key: arg.key, name: e.name };
};

/**
 * Item 3469: `count(<far>.k)` and `avg(<far>.k)` beside item 3462's `sum`. `count(x)` is the walk count weighted by
 * "x is not null" (`presentOf`: a string counts, as `count` counts any non-null value); `avg` is the `sum` weight's
 * total over that count, null when it is 0. Census-style gated `avg` read 532 ms on the general path, `count(b.k)` 519.
 */
const FAR_FOLDS: ReadonlySet<string> = new Set(['sum', 'count', 'avg']);

/** One item, no DISTINCT / grouping / HAVING / page: the projection a single-number rung answers. */
const plainAggregateProjection = (proj: Projection): boolean =>
  !proj.star &&
  !proj.distinct &&
  proj.groupBy === undefined &&
  proj.having === undefined &&
  proj.skip === undefined &&
  proj.limit === undefined &&
  proj.items.length === 1;

/** Item 3462: a number weighs itself, null / absent weighs 0 (`sum` skips it), anything else NaN (the decline). */
const weightOf =
  (key: string) =>
  (v: Vertex): number => {
    const x = v.properties[key];

    if (x === undefined || x === null) {
      return 0;
    }

    return typeof x === 'number' ? x : Number.NaN;
  };

/** Item 3469: 1 for a non-null value of `key`, else 0 — `count(x)`'s weight, and `avg`'s denominator. */
const presentOf =
  (key: string) =>
  (v: Vertex): number => {
    const x = v.properties[key];

    return x === undefined || x === null ? 0 : 1;
  };

/**
 * Item 3469: the weighted total, or for `avg` that total over a second weighted count (`divisor`) of the SAME walks —
 * null when no walk has a value, as `avg` over no values is.
 */
const weightedTotal = (
  graph: Graph,
  divisor: ((v: Vertex) => number) | undefined,
  spec: DegreeCountSpec,
): number | null => {
  if (divisor === undefined) {
    return varLengthDegreeCount(graph, spec);
  }

  const held = { weight: divisor, total: 0, filled: false };
  const total = varLengthDegreeCount(graph, { ...spec, divisor: held });

  // Item 3470: the per-source frontier fills `held` beside the total in the SAME pass; the recurrence does not, and
  // then the count is a second pass.
  const count = held.filled
    ? held.total
    : varLengthDegreeCount(graph, { ...spec, weight: divisor });

  return count === 0 ? null : total / count;
};

/** The row, or `undefined` (the general clause loop runs) when a weighted total is NaN: a non-number was reached. */
const rowUnlessNaN = (column: string, rows: Row[]): Row[] | undefined =>
  Number.isNaN(rows[0][column]) ? undefined : rows;

/**
 * Item 3435: the length weight lives in the level-recurrence arms alone, so every other arm declines: the acyclic DFS,
 * the shallow closed form, and a zero-length row (`min === 0`'s own term is unweighted).
 */
const lengthWeightDeclines = (
  byLength: boolean,
  min: number,
  max: number,
  mode: PathPattern['mode'],
  // Item 3462: an endpoint-value weight takes the same arms, and is WALK-only besides: the trail corrections assume a
  // 0/1 endpoint mask.
  weight?: (v: Vertex) => number,
): boolean =>
  (byLength || weight !== undefined) &&
  (min < 1 ||
    (weight !== undefined && mode !== 'walk') ||
    mode === 'acyclic' ||
    !takesTheLevelRecurrence({ max, isTrail: mode !== 'walk' } as DegreeCountSpec));
