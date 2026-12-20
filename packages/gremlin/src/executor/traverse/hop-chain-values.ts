import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { matches, specializePredicate } from '../../predicates.js';
import { projectBysFusable, projectRow, valueMapRow } from '../element-rows.js';
import { type ChainCsr, chainCsrFor, collectVertexFilters } from '../routes/count-shortcut.js';
import { drainCursor, flattenWalk, mapWalk } from '../routes/walk-cursor.js';
import { labelOf } from '../runtime.js';
import { seedForStep, seekWorthTaking } from '../seek/index-seed.js';
import type { HopValues } from './hop-values.js';
import {
  type Gate,
  compileGates,
  isVertexFilterStep,
  survives,
} from './start-filtered-hop-values.js';

/**
 * `V().out(T).out(T).values(k)` — TWO hops answered by one nested walk instead of the traverser
 * pipeline (item 1614).
 *
 * A STRUCTURAL HOLE, not a known cost, and the reason it survived this long is worth stating:
 * EVERY two-hop shape in the profile corpus ends in `count()`, which `hopChainCount` answers from
 * degrees without walking at all (item 590). So the two-hop WALK had only ever been profiled in the
 * arm where it does not run. `hopValuesShortcut` takes `[V, hop, proj]` and declines at a second
 * hop, so one extra `out` dropped the whole query onto the pipeline:
 *
 * ```text
 *    V().out(E).values(k)              2.07 ms   79996 rows    25.9 ns/row   <- the fused walk
 *    V().out(E).out(E).values(k)      81.47     319972        254.6          <- the pipeline
 *    V().out(E).out(E).id()           76.01     319972        237.6
 *    the same nested walk BY HAND     12.25     319972         38.3          <- THE FLOOR
 *    ... id by hand                   11.23     319972         35.1
 * ```
 *
 * 6.65x of headroom, and the floor's per-row sits beside the ONE-hop fused walk's 25.9 — so the
 * fusion generalizes rather than merely applying twice. The profiles say the same thing: the one-hop
 * shape's frames are `drain` 15.9% and `pick` 8.9%, the two-hop shape's are `iterLabeled` 19.3%,
 * `otherEndpoint` 14.8%, `traverseToVertex` 11.3%, `unwrap` 3.1%, `extend` 1.6% — a different
 * machine entirely, not the same one doing twice the work.
 *
 * ORDER IS TINKERPOP'S OWN, by construction: `out` flatMaps per traverser, so the row sequence is
 * the depth-first nesting written literally below — per vertex, per out-edge in bucket order, per
 * out-edge of that far end. Gremlin streams are compared ORDERED by the differential fuzzer (unlike
 * GQL rows), so any cleverer structure — walking the edge index once, hoisting the far side — is a
 * cross-engine failure and not an optimization. That is the same limit items 167, 1431 and 1432 each
 * recorded; this walk removes DELEGATION only.
 *
 * NO DEDUPLICATION, and that is the contract rather than an omission. Two different paths reaching
 * the same far vertex are two rows, and a self-loop is a legitimate step. `dedupe()` would appear in
 * `rest` and run over the values, exactly as it does for the one-hop walk.
 *
 * NO MULTI-TYPE GUARD IS NEEDED because nothing is summed — each hop reads its own single bucket per
 * vertex, so a type appearing twice cannot double-count the way `degreeOfTypes` can (the guard
 * `hopChainShape` carries, for the COUNT rungs).
 *
 * AND A FILTER IN ANY OF THE THREE POSITIONS (item 1615), which this rung declined on its first
 * day and which left the only two shapes `gremlin-cliff-finder.ts` still read as `pipeline`. Both
 * profiles are the same delegation chain the walk above removes — `iterLabeled` + `iterByLabel` +
 * `outEdgesOf` + `otherEndpoint` + `traverseToVertex` is **53.7%** of the trailing shape and
 * **49.7%** of the mid one. The same instrument, PRE by reverting this file to its item-1614 state:
 *
 * ```text
 *    arm                              PRE      POST    verdict
 *    2 hop + TRAILING has, values   79.18    20.27     3.91x
 *    2 hop + MID has, values        45.44    16.93     2.68x
 *    2 hop + LEAD has, values       44.49    16.96     2.62x
 *    2 hop values  (no filter)      15.77    16.15     flat (control)
 *    2 hop id      (no filter)      11.69    11.70     flat (control)
 *    1 hop values                    2.23     2.47     flat (control)
 *    3 hop values  (declined)      385.60   361.18     flat (control)
 * ```
 *
 * The trailing shape cost **4.7x its own unfiltered neighbour for FIFTY TIMES FEWER ROWS** before
 * this, because it walked every traverser down the pipeline and filtered at the end. The three
 * unfiltered controls are flat because the `any*` booleans mean no call at all where a position has
 * no filter — item 1602's `anyStart` split.
 *
 * AND ANY DEPTH SINCE ITEM 1617 — three hops yielding went **3772.5 to 1047.6 ms on the
 * 1,000,000-edge bench (3.60x), from 3.3x behind native to PARITY (ts/nat 1.0)**, and 394.89 to
 * 103.79 on the isolated 20,000x4 probe (3.80x). Every other row in the sweep is flat. Depth 3 and
 * up take `stackedWalk` below; depth 2 keeps the literal nesting here because replacing it with the
 * stack measured a **1.29x regression** on the commonest shape in the family.
 *
 * ~~EXACTLY TWO HOPS~~ SINGLE-NAMED-TYPE, NON-`both` — a deliberate specialization, for `pairTypes`'
 * stated reason in `hop-values.ts`: a general N is a loop over a stack of iterators, which is the
 * per-vertex array that branch measured as the whole cost of the general form. Three hops are
 * ~~priced and left open~~ — **TAKEN AT ITEM 1617** (3.60x on the bench, 3.80x isolated). The hand
 * floor that priced it was 59.12 ms against the pipeline's 381.37 at 1,279,840 rows, 6.45x; the
 * shipped stacked walk reads 103.79, which is 1.36x its own floor and the same residual the depth-2
 * walk pays.
 */
export const hopChainValuesShortcut = (plan: Plan, graph: Graph): HopValues | undefined => {
  const { steps } = plan;

  // `V` + two hops at the very least.
  if (steps.length < 3) {
    return undefined;
  }

  const [source] = steps;

  // `V(id, …)` enumerates a given set, not the whole graph — `hopValuesShortcut`'s own refusal.
  if (source.kind !== 'V' || (source.ids?.length ?? 0) > 0) {
    return undefined;
  }

  /**
   * TWO OR MORE hops, anywhere in the plan, with a filter run between each neighbouring pair.
   *
   * A `both` declines outright (its contract is out-bucket then in-bucket per vertex, so nesting two
   * of them is four interleaved orders rather than one). The hop COUNT was capped at two until item
   * 1617 lifted it; see `stackedWalk` below for why depth 2 still gets its own loop.
   *
   * THE `both` CHECK IS REDUNDANT, and the mutant proves it rather than the reasoning doing so —
   * item 475's rule is that a survivor on a new guard means "redundant" as readily as "untested",
   * and the two have opposite fixes. `singleTypeHop` admits only `out`/`in`, so a `both` is never
   * pushed to `hops`; it then lands in a filter run, where `collectVertexFilters` refuses it. Kept
   * because it states the rung's shape where a reader looks for it, at one test per step per query.
   */
  const at: number[] = [];

  for (let i = 1; i < steps.length; i += 1) {
    const k = steps[i].kind;

    if (k === 'both') {
      return undefined;
    }

    if (k === 'out' || k === 'in') {
      at.push(i);
    }
  }

  // One hop is `hopValuesShortcut`'s and `startFilteredHopValues`' shape — EXCEPT a `coalesce` projection right after
  // it (items 2911 / 2971), which only this walk knows: item 3070 measured `out().coalesce(values(k), constant(0)).sum()`
  // at 672 ms on the generic stream against the two-hop form's 110 here. (A one-hop `choose` has its own rung,
  // `choose-hop-values.ts`, and is left to it.)
  const projectsHere = steps[at[0] + 1]?.kind === 'coalesce';

  if (at.length === 0 || (at.length < 2 && !projectsHere)) {
    return undefined;
  }

  const hops: (readonly [string, boolean])[] = [];

  for (const i of at) {
    const h = singleTypeHop(steps[i]);

    if (h === undefined) {
      return undefined;
    }

    hops.push(h);
  }

  /**
   * ONE FILTER RUN BETWEEN EACH NEIGHBOURING PAIR — `at.length + 1` of them: before the first hop,
   * between each two, and after the last.
   *
   * `refuseSeekable` IS TRUE FOR THE LEAD RUN ONLY, and the asymmetry is `collectVertexFilters`'
   * own, stated at item 1603: the refusal exists because a seek seeds the SOURCE and the values
   * shortcuts run before `seedFromIndex`, so a walk that scanned would preempt a better route.
   * Nothing seeds from the far side of a hop — `seedForStep` reads the source step — so refusing
   * there would decline the shape on every indexed graph and gain nothing. Every INTERIOR run is a
   * far side too, which is the same split `interleavedHopChainCount` makes for its interior run.
   */
  const last = at[at.length - 1];
  // The final run ends at the first step that is not a vertex filter — the projection, or the residual.
  let farEnd = last + 1;

  while (farEnd < steps.length && isVertexFilterStep(steps[farEnd])) {
    farEnd += 1;
  }

  const runs: Gate[][] = [];

  for (let h = 0; h <= at.length; h += 1) {
    const from = h === 0 ? 1 : at[h - 1] + 1;
    const to = h === at.length ? farEnd : at[h];
    // `h === 0` — the LEAD run refuses a seekable `has`, every interior and trailing run admits
    // one. I wrote this `h !== 0` and item 1615's index test caught it immediately, which is the
    // only reason that test exists.
    const f = collectVertexFilters(steps.slice(from, to), graph, h === 0);

    if (f === undefined) {
      return undefined;
    }

    runs.push(compileGates(f));
  }

  const tail = projectionOf(steps[farEnd]);

  if (tail === undefined) {
    return undefined;
  }

  const { pick, drops, consumed } = tail;
  const rest = steps.slice(farEnd + consumed);

  const walk =
    seededValues(steps.slice(last + 1, farEnd), graph, hops, runs, pick, drops) ??
    (walkKindFor(at.length) === 'pair'
      ? pairSlotWalk(graph, hops, runs, pick, drops)
      : stackedWalk(graph, hops, runs, pick, drops));

  if (tail.row !== undefined) {
    return { rest, values: mapWalk(walk, tail.row) };
  }

  return { rest, values: tail.fan === true ? flattenWalk(walk) : walk };
};

/**
 * WHICH SLOT WALK A GIVEN HOP COUNT GETS. Depth 2 has its own copy; 3 and up share the generic one.
 *
 * THE THRESHOLD MOVED AT ITEM 1681 AND SO DID WHAT IT DECIDES. It used to pick between a literal
 * nesting of `Set` loops and a stack of bucket iterators, where the literal form was worth 1.29x at
 * depth 2 and the stack cost a flat ~28% at both depths. Both of those are gone: every depth now
 * walks flat slot runs, and the choice is between TWO COPIES OF THE SAME WALK.
 *
 * It is still a choice that has to be made, and for a measured reason rather than tidiness — one
 * function serving depths 2, 3, 4 and 5 has worse inline caches for each than a function serving
 * one. On an interleaved A/B, sharing cost the depth-3 row **1.26x** (468.7/484.1 against
 * 615.8/591.8) while the duplicate recovered it to 445.1, better than before depth 2 moved at all.
 * Not the shape cap: `MAX_CHAIN_SHAPES` at 8 and at 32 both left the row at ~618.
 *
 * STILL A PURE FUNCTION WITH ITS OWN TEST, for the reason item 1617 recorded: a route choice is
 * ANSWER-EQUIVALENT, so no differential test can pin it — the mutant that sent depth 2 through the
 * generic walk SURVIVED the whole suite, exactly as `perf-gate-needs-its-own-test` says it would.
 * The threshold is the only thing here that is a PERFORMANCE claim rather than a correctness one, so
 * it is unit-tested directly in `hop-chain-values.test.ts`.
 *
 * AND INLINING IT BACK INTO THE CALLER WOULD SURVIVE A MUTANT, which is not an argument for doing
 * so: `at.length === 2` written out is the same predicate, equivalent in answer and in speed. What
 * dies instead is a changed THRESHOLD, and only because this function has a test of its own.
 */
export const walkKindFor = (hops: number): 'pair' | 'stacked' => (hops > 2 ? 'stacked' : 'pair');

/**
 * THE GENERIC WALK, ANY DEPTH — now over FLAT SLOT RUNS rather than a stack of bucket
 * iterators (item 1680, replacing item 1617's stack). Used at depth 3 and above; depth 2 keeps its
 * literal nesting, and the split is MEASURED rather than assumed.
 *
 * `hop-chain-depth-floor.ts` prices the two ITERATOR shapes by hand, outside the engine so neither
 * inherits the other's inlining (items 1413/1440 measured an in-file A/B moving unrelated branches
 * ~16% in an arbitrary direction, which is why the pricing happens there):
 *
 * ```text
 *    depth 2  LITERAL nesting      13.06 ms    319972 rows    40.8 ns/row
 *    depth 2  ITERATOR STACK       16.87                      52.7          1.29x the literal
 *    depth 2  the engine           15.86                      49.6
 *    depth 3  LITERAL nesting      64.36      1279840         50.3
 *    depth 3  ITERATOR STACK       82.29                      64.3          1.28x the literal
 *    depth 3  the engine          394.89                     308.5          <- the pipeline
 * ```
 *
 * So the iterator stack cost a flat ~28% over literal nesting at both depths, which is why replacing
 * the depth-2 specialization with it would be a 1.29x REGRESSION on the commonest shape in the
 * family, and why both still exist. **That 28% is also what made the iterator protocol the
 * obvious suspect for item 1679's 6x row, and it was the WRONG suspect** — see below.
 *
 * AND `hop-values.ts`' PRIOR AGAINST A GENERAL FORM DOES NOT APPLY HERE, which is worth
 * stating because it nearly stopped item 1617. `pairTypes`' note says "a loop over N hoisted locals
 * is the array again", measured at item 1441 — but that array was allocated PER VERTEX, over the
 * whole graph. These are allocated ONCE per plan and reused across every source vertex.
 *
 * Item 1679 profiled `V().out()x3.values(age)`, the largest absolute cost in the gremlin corpus at
 * 6813 ms against 1134 native, and priced the replacement at 31.8x with materialization. **The
 * iterator protocol was NOT the cost** — the same Sets walked with `for..of` instead of explicit
 * `.next()` are only 1.27x of a 42x gap. What costs is the per-row chain of indirections, and the
 * CSR removes all of it: a `Map.get(label)` per vertex per visit, an `Edge` dereference, a `Vertex`
 * dereference, the `properties` getter and a string-keyed object lookup, for two `Int32Array` reads.
 *
 * ROW ORDER IS A CONTRACT HERE, NOT A COURTESY — Gremlin streams are compared ORDERED by the
 * differential fuzzer, which is the one property that could not be compromised. It is preserved, and
 * checkably rather than hopefully: `graph.vertices` IS `verticesById.values()`, which is the order
 * every CSR numbers its slots in, and within a slot the run holds that vertex's wanted bucket in
 * iteration order. So slot 0..V-1 crossed with each run's order reproduces the nested-`Set` order
 * edge for edge, depth-first PREORDER, exactly what the nested loops produce. The tests assert that
 * against the pipeline element for element rather than resting on this paragraph.
 *
 * THREE THINGS ARE PER-CALL AND MUST NOT BE CACHED ON `topologyVersion`, which is the split
 * item 1679 recorded as a design constraint. The CSR is topology; the GATES read labels and
 * properties, and the PROJECTION reads properties, and a property write deliberately does not bump
 * that signal (items 1674/1675) so that a `SET` does not discard an adjacency cache. Both are
 * therefore rebuilt per call.
 *
 * AND BOTH ARE MEMOIZED **LAZILY**, FOR CORRECTNESS BEFORE SPEED. Computing `pick` or a gate
 * over every vertex up front would call them on vertices the nested walk never reaches, so a `pick`
 * or predicate that throws on some unreached vertex would start throwing. Lazily, each is evaluated
 * exactly when the old walk would have evaluated it.
 *
 * The speed follows anyway and the PROJECTION memo is most of the win, which was measured rather
 * than assumed because it decides a semantic question (below): at 200,000 vertices and 25,000,000
 * rows each far vertex is reached ~125 times, so a per-slot memo turns 25,000,000 projections into
 * at most 200,000. On the corpus's `V().out()x3.values(age)` row:
 *
 * ```text
 *    the old iterator stack                  6813.3 ms
 *    the slot walk, pick called per ROW      2669.8        2.55x
 *    the slot walk, pick memoized per SLOT    467.8       14.56x
 * ```
 *
 * **THIS ROUTE THEREFORE SNAPSHOTS, WHERE THE DEPTH-2 LITERAL NESTING IS LIVE, and that is a
 * real behavioural difference rather than an implementation detail.** A caller may hold the LAZY
 * iterator and mutate the graph between rows. The old walk read `far.adjFrom.get(t)` per vertex and
 * called `pick` per row, so such a mutation was partly observable; here the CSR fixes the topology
 * at first touch and the memo fixes each projected value at first touch, so it is not. Both of this
 * route's caches have the same shape, so the semantics are at least coherent: the whole traversal
 * reads one snapshot.
 *
 * The three `pick` forms are all pure functions of the vertex — `far.properties[k]`, `far.id` and
 * `far` itself — so nothing here is unsound for a caller that does not mutate mid-iteration, which
 * is every caller in the engine: `toArray` goes through `drain`, which runs to completion. The
 * snapshot is pinned by a test rather than left to this paragraph, and the asymmetry with depth 2 is
 * recorded in `docs/reviews/CLOSED.md` as an owner decision rather than settled here.
 */
/**
 * Does every hop in the chain name an edge label the graph actually HAS?
 *
 * **A chain with an empty label anywhere returns ZERO rows, and item 2506 measured what it costs to
 * discover that the slow way: 25.91 MiB and 7.9 ms at |V|=200,000, against 14.55 MiB / 12.4 ms for
 * the same chain doing real work** — 1.8x the productive cost to produce nothing. The GQL surface
 * answers the identical query in 0.35 MiB, which is what established the cost as a missing check
 * rather than something inherent (74x).
 *
 * The waste is structural, not incidental: `buildChainCsr` eagerly numbers every vertex into a
 * `slotOf` Map, a `vtx` array and the `off`/`len` arrays — four O(|V|) structures — and only THEN
 * does each per-vertex `byType.get(t)` miss. Worse, the cost is per DISTINCT hop shape, so
 * `out('E'),out('NOSUCH')` builds TWO CSRs (25.91 MiB) where `out('NOSUCH'),out('NOSUCH')` shares one
 * numbering and builds one (12.99) — the arithmetic item 2505 predicted and 2506 confirmed.
 *
 * ## WHY THIS IS A PURE FUNCTION WITH ITS OWN TEST
 *
 * The check is ANSWER-EQUIVALENT by construction: zero rows either way, so no differential test and
 * no fuzzer can see it, and **every mutation of an inline version would survive the entire suite**
 * (this repo's `perf-gate-needs-its-own-test` rule). Extracted, it can be mutated and caught —
 * `chain-labels-present.test.ts` is the gate, not the walks below.
 *
 * Takes the label index rather than the `Graph` so the test needs no graph: `edgesByLabel` is a
 * `Map<string, Set<Edge>>` and only `.size` is read. A label present with an EMPTY set counts as
 * absent, which is the same answer and the same saving.
 */
export const chainLabelsPresent = (
  edgesByLabel: ReadonlyMap<string, { readonly size: number }>,
  hops: readonly (readonly [string, boolean])[],
): boolean => hops.every(([t]) => (edgesByLabel.get(t)?.size ?? 0) > 0);

/**
 * The two per-chunk copiers for the slot-emitting walk (item 2908): IDENTICAL bodies, SEPARATE function
 * literals, so the engine keeps separate type feedback for each. A walk whose projected values are all
 * numbers uses `copyNumbers`; anything else uses `copyValues`. That keeps a numeric fold's copy site
 * numeric however many string or object projections the process has run.
 */
const copyNumbers = (
  buf: unknown[],
  slots: Int32Array,
  k: number,
  vals: readonly unknown[],
): void => {
  for (let i = 0; i < k; i += 1) {
    buf[i] = vals[slots[i]];
  }
};

const copyValues = (
  buf: unknown[],
  slots: Int32Array,
  k: number,
  vals: readonly unknown[],
): void => {
  for (let i = 0; i < k; i += 1) {
    buf[i] = vals[slots[i]];
  }
};

/**
 * The zero-row walk returned when {@link chainLabelsPresent} refuses. `drain` and `count` are
 * supplied, not left to the `Iterable` fallback, so a caller on either fast path also pays nothing.
 */
const EMPTY_CHAIN_WALK: HopValues['values'] = {
  *[Symbol.iterator]() {
    // Intentionally yields nothing.
  },
  drain: () => [],
  count: () => 0,
};

const stackedWalk = (
  graph: Graph,
  hops: readonly (readonly [string, boolean])[],
  runs: readonly Gate[][],
  pick: (far: Vertex) => unknown,
  drops: boolean,
): HopValues['values'] => {
  const depth = hops.length;
  const [leadGates] = runs;
  const anyLead = leadGates.length > 0;

  // An empty label anywhere means zero rows, and finding that out by building the CSRs costs
  // 1.8x a productive chain (item 2506). Checked BEFORE the build, not after.
  if (!chainLabelsPresent(graph.edgesByLabel, hops)) {
    return EMPTY_CHAIN_WALK;
  }

  // One CSR per hop shape. They share a slot numbering because every one numbers by
  // `verticesById` order — see the note above.
  const csrs = hops.map(([t, fwd]) => chainCsrFor(graph, fwd, [t]));
  const [{ vtx }] = csrs;
  const n = vtx.length;

  /** 0 = not yet evaluated, 1 = passed, 2 = failed. One array per filter run. */
  const gateMask = runs.map((g) => (g.length > 0 ? new Uint8Array(n) : undefined));
  const passes = (slot: number, run: number): boolean => {
    const mask = gateMask[run];

    if (mask === undefined) {
      return true;
    }

    const seen = mask[slot];

    if (seen !== 0) {
      return seen === 1;
    }

    const ok = survives(vtx[slot], runs[run]);
    mask[slot] = ok ? 1 : 2;

    return ok;
  };

  /**
   * The projection per slot, EAGER (item 1799) — one pass over the slots, then a plain array read
   * per emitted row.
   *
   * It was a lazy memo: `vals[slot]` guarded by a parallel `Uint8Array`, filled on first use. The
   * screen put that `valueAt` at **13.6% of `hop3valuesrows` with ZERO mentions anywhere**, which
   * is what an untouched frame looks like, and the memo's bookkeeping was the whole of it — `pick`
   * has its own frame at 4.3%. A slot is emitted once per PATH that reaches it, so on a 3-hop walk
   * the branch and the two array reads are paid per row while the pick itself is paid per slot.
   *
   * Measured, three alternated rounds of 20 reps per arm, medians, with `hoporder` as a control
   * the change cannot reach:
   *
   * ```text
   *   hop3valuesrows   817.0 -> 721.4   1.13x      hop2midhas       170.6 -> 148.4   1.15x
   *   hop2valuesrows   203.2 -> 169.8   1.20x      hop2trailinghas  196.5 -> 182.3   1.08x
   *   hopvaluesn       177.1 -> 169.8   1.04x      hopfarhasvalues   33.4 ->  33.3   1.00x
   *   hoporder (CONTROL)                           462.6 -> 462.5   1.00x
   * ```
   *
   * A SENTINEL-IN-`vals` ARM WAS MEASURED AND IS NULL — 0.98x/1.02x — so the saving is NOT the
   * second array read. It is the branch, and only removing it entirely pays.
   *
   * EAGER IS SAFE HERE BECAUSE `pick` IS PURE AND CANNOT FAULT: `projectionOf` returns either a
   * property read (`far.properties[key]`) or the identity for a bare hop. A `by()` sub-traversal
   * never reaches this path. If that ever changes, this must go back to lazy, because a prefill
   * would then evaluate a projection for slots the walk never emits.
   *
   * AND ITS COST IS O(slots) ON A HIGHLY SELECTIVE FILTER — picks for slots nothing reaches. The
   * filtered shapes above are the check on that and they all IMPROVED, because the walk still
   * visits most slots; a filter admitting a handful out of 200,000 is the shape that would lose,
   * and no probe covers it.
   */
  const vals: unknown[] = Array.from({ length: n });

  for (let s = 0; s < n; s += 1) {
    vals[s] = pick(vtx[s]);
  }

  const valueAt = (slot: number): unknown => vals[slot];

  // SLOT EMISSION (item 2908): the cursor's hot loop writes SLOT NUMBERS into an `Int32Array`, never a
  // value, so its sites see only integers whatever this projection's values are. `emits` decides drops
  // the same way, from a byte. The values are copied into the caller's buffer once per chunk by a
  // module-level copier CHOSEN BY TYPE, so a string projection does not de-specialize a numeric one.
  const emits = new Uint8Array(n);
  let allNumbers = true;

  for (let s = 0; s < n; s += 1) {
    const v = vals[s];

    emits[s] = !drops || v !== undefined ? 1 : 0;

    if (typeof v !== 'number' && v !== undefined) {
      allNumbers = false;
    }
  }

  const copy = allNumbers ? copyNumbers : copyValues;

  /**
   * STILL WRITTEN TWICE, LAZY AND EAGER, and the sink closure does not avoid it — a generator
   * cannot `yield` from inside a callback, so the lazy side has to be its own loop whatever the eager
   * side looks like. Item 1411 measured the generator protocol at 1.9-2.2x and item 1412 measured
   * `drain` at 53.8% of `V().out(E)`, so collapsing the pair trades a real cost for a cosmetic one.
   * What makes the duplication safe is item 1616's screen, which mutates BOTH halves of every such
   * loop in the executor: a drift between them is caught rather than reasoned about.
   *
   * The two cursors are a position per level: `cur[d]` is where level `d` has reached in its run,
   * `end[d]` where that run stops. That is the `Int32Array` equivalent of the old `its[d]` iterator.
   */
  /**
   * A RESUMABLE CURSOR, NOT A WALK THAT CALLS ITS CONSUMER (item 2900). `next(buf)` fills `buf` and
   * returns how many it wrote (0 = done), keeping its place in `s`, `d`, `cur` and `end`. The walk
   * never calls consumer code, so its optimized code sees no consumer at all — item 2899 measured a
   * per-consumer sink costing a ~9-call re-optimization window once three distinct folds had run.
   */
  const cursor = (): ((buf: unknown[]) => number) => {
    const cur = new Int32Array(depth);
    const end = new Int32Array(depth);
    let src = -1;
    let level = -1;

    let slots = new Int32Array(0);

    return (buf: unknown[]): number => {
      const cap = buf.length;

      if (slots.length < cap) {
        slots = new Int32Array(cap);
      }

      let k = 0;
      let s = src;
      let d = level;

      for (;;) {
        if (d < 0) {
          s += 1;

          if (s >= n) {
            src = s;
            level = d;
            copy(buf, slots, k, vals);

            return k;
          }

          if (anyLead && !passes(s, 0)) {
            continue;
          }

          const [c0] = csrs;
          cur[0] = c0.memo.off[s];
          end[0] = cur[0] + c0.memo.len[s];
          d = 0;
        }

        if (cur[d] >= end[d]) {
          d -= 1;
          continue;
        }

        const far = csrs[d].memo.flat[cur[d]];
        cur[d] += 1;

        if (!passes(far, d + 1)) {
          continue;
        }

        if (d === depth - 1) {
          if (emits[far] === 1) {
            slots[k] = far;
            k += 1;

            if (k === cap) {
              src = s;
              level = d;
              copy(buf, slots, k, vals);

              return k;
            }
          }

          continue;
        }

        const cn = csrs[d + 1];
        const len = cn.memo.len[far];

        if (len === 0) {
          continue;
        }

        d += 1;
        cur[d] = cn.memo.off[far];
        end[d] = cur[d] + len;
      }
    };
  };

  return {
    *[Symbol.iterator]() {
      const cur = new Int32Array(depth);
      const end = new Int32Array(depth);

      for (let s = 0; s < n; s += 1) {
        if (anyLead && !passes(s, 0)) {
          continue;
        }

        const [c0] = csrs;
        cur[0] = c0.memo.off[s];
        end[0] = cur[0] + c0.memo.len[s];

        let d = 0;

        while (d >= 0) {
          if (cur[d] >= end[d]) {
            d -= 1;
            continue;
          }

          const far = csrs[d].memo.flat[cur[d]];
          cur[d] += 1;

          if (!passes(far, d + 1)) {
            continue;
          }

          if (d === depth - 1) {
            const value = valueAt(far);

            if (!drops || value !== undefined) {
              yield value;
            }

            continue;
          }

          const cn = csrs[d + 1];
          const len = cn.memo.len[far];

          if (len === 0) {
            continue;
          }

          d += 1;
          cur[d] = cn.memo.off[far];
          end[d] = cur[d] + len;
        }
      }
    },
    drain() {
      return drainCursor(cursor());
    },
    cursor,
  };
};

/**
 * DEPTH 2'S OWN COPY OF THE SLOT WALK, AND THE DUPLICATION IS THE WHOLE POINT (item 1681).
 *
 * Routing depth 2 through the generic walk is worth 7.2x to 9.5x on four rows — and costs the
 * depth-3 row 1.26x, measured on an interleaved A/B with both rounds agreeing (468.7/484.1 against
 * 615.8/591.8). That is not the shape cap: raising `MAX_CHAIN_SHAPES` from 8 to 32 left the row at
 * 618.1. It is POLYMORPHISM — one function serving depths 2, 3, 4 and 5 has worse inline caches for
 * each than a function serving one depth.
 *
 * SO A FACTORY, A WRAPPER OR A PARAMETERISED SHIM WOULD TEST NOTHING AND FIX NOTHING. V8's inline
 * caches live on the FUNCTION, not the call site, so two call sites of one function share them. Only
 * a second function object with its own body gives depth 2 its own caches. This is the same reason
 * the file carried a literal depth-2 nesting beside the generic iterator stack before item 1680, and
 * the same reason the lazy and eager halves are written twice rather than shared through a sink.
 *
 * The body is otherwise IDENTICAL to {@link stackedWalk} and must stay so. Item 1616's screen
 * mutates every duplicated loop in this executor, so a drift between them is caught rather than
 * reasoned about.
 */
const pairSlotWalk = (
  graph: Graph,
  hops: readonly (readonly [string, boolean])[],
  runs: readonly Gate[][],
  pick: (far: Vertex) => unknown,
  drops: boolean,
): HopValues['values'] => {
  const depth = hops.length;
  const [leadGates] = runs;
  const anyLead = leadGates.length > 0;

  // An empty label anywhere means zero rows, and finding that out by building the CSRs costs
  // 1.8x a productive chain (item 2506). Checked BEFORE the build, not after.
  if (!chainLabelsPresent(graph.edgesByLabel, hops)) {
    return EMPTY_CHAIN_WALK;
  }

  // One CSR per hop shape. They share a slot numbering because every one numbers by
  // `verticesById` order — see the note above.
  const csrs = hops.map(([t, fwd]) => chainCsrFor(graph, fwd, [t]));
  const [{ vtx }] = csrs;
  const n = vtx.length;

  /** 0 = not yet evaluated, 1 = passed, 2 = failed. One array per filter run. */
  const gateMask = runs.map((g) => (g.length > 0 ? new Uint8Array(n) : undefined));
  const passes = (slot: number, run: number): boolean => {
    const mask = gateMask[run];

    if (mask === undefined) {
      return true;
    }

    const seen = mask[slot];

    if (seen !== 0) {
      return seen === 1;
    }

    const ok = survives(vtx[slot], runs[run]);
    mask[slot] = ok ? 1 : 2;

    return ok;
  };

  /**
   * The projection per slot, EAGER — item 1799, and `stackedWalk`'s copy above carries the
   * measurement and the two conditions (a pure `pick`, and a walk that visits most slots).
   */
  const vals: unknown[] = Array.from({ length: n });

  for (let s = 0; s < n; s += 1) {
    vals[s] = pick(vtx[s]);
  }

  const valueAt = (slot: number): unknown => vals[slot];

  // SLOT EMISSION, as in `stackedWalk` (item 2908): integers in the hot loop, values copied per chunk by a
  // copier chosen by type.
  const emits = new Uint8Array(n);
  let allNumbers = true;

  for (let s = 0; s < n; s += 1) {
    const v = vals[s];

    emits[s] = !drops || v !== undefined ? 1 : 0;

    if (typeof v !== 'number' && v !== undefined) {
      allNumbers = false;
    }
  }

  const copy = allNumbers ? copyNumbers : copyValues;

  /**
   * STILL WRITTEN TWICE, LAZY AND EAGER, and the sink closure does not avoid it — a generator
   * cannot `yield` from inside a callback, so the lazy side has to be its own loop whatever the eager
   * side looks like. Item 1411 measured the generator protocol at 1.9-2.2x and item 1412 measured
   * `drain` at 53.8% of `V().out(E)`, so collapsing the pair trades a real cost for a cosmetic one.
   * What makes the duplication safe is item 1616's screen, which mutates BOTH halves of every such
   * loop in the executor: a drift between them is caught rather than reasoned about.
   *
   * The two cursors are a position per level: `cur[d]` is where level `d` has reached in its run,
   * `end[d]` where that run stops. That is the `Int32Array` equivalent of the old `its[d]` iterator.
   */
  /**
   * A RESUMABLE CURSOR, NOT A WALK THAT CALLS ITS CONSUMER (item 2900). `next(buf)` fills `buf` and
   * returns how many it wrote (0 = done), keeping its place in `s`, `d`, `cur` and `end`. The walk
   * never calls consumer code, so its optimized code sees no consumer at all — item 2899 measured a
   * per-consumer sink costing a ~9-call re-optimization window once three distinct folds had run.
   */
  const cursor = (): ((buf: unknown[]) => number) => {
    const cur = new Int32Array(depth);
    const end = new Int32Array(depth);
    let src = -1;
    let level = -1;

    let slots = new Int32Array(0);

    return (buf: unknown[]): number => {
      const cap = buf.length;

      if (slots.length < cap) {
        slots = new Int32Array(cap);
      }

      let k = 0;
      let s = src;
      let d = level;

      for (;;) {
        if (d < 0) {
          s += 1;

          if (s >= n) {
            src = s;
            level = d;
            copy(buf, slots, k, vals);

            return k;
          }

          if (anyLead && !passes(s, 0)) {
            continue;
          }

          const [c0] = csrs;
          cur[0] = c0.memo.off[s];
          end[0] = cur[0] + c0.memo.len[s];
          d = 0;
        }

        if (cur[d] >= end[d]) {
          d -= 1;
          continue;
        }

        const far = csrs[d].memo.flat[cur[d]];
        cur[d] += 1;

        if (!passes(far, d + 1)) {
          continue;
        }

        if (d === depth - 1) {
          if (emits[far] === 1) {
            slots[k] = far;
            k += 1;

            if (k === cap) {
              src = s;
              level = d;
              copy(buf, slots, k, vals);

              return k;
            }
          }

          continue;
        }

        const cn = csrs[d + 1];
        const len = cn.memo.len[far];

        if (len === 0) {
          continue;
        }

        d += 1;
        cur[d] = cn.memo.off[far];
        end[d] = cur[d] + len;
      }
    };
  };

  return {
    *[Symbol.iterator]() {
      const cur = new Int32Array(depth);
      const end = new Int32Array(depth);

      for (let s = 0; s < n; s += 1) {
        if (anyLead && !passes(s, 0)) {
          continue;
        }

        const [c0] = csrs;
        cur[0] = c0.memo.off[s];
        end[0] = cur[0] + c0.memo.len[s];

        let d = 0;

        while (d >= 0) {
          if (cur[d] >= end[d]) {
            d -= 1;
            continue;
          }

          const far = csrs[d].memo.flat[cur[d]];
          cur[d] += 1;

          if (!passes(far, d + 1)) {
            continue;
          }

          if (d === depth - 1) {
            const value = valueAt(far);

            if (!drops || value !== undefined) {
              yield value;
            }

            continue;
          }

          const cn = csrs[d + 1];
          const len = cn.memo.len[far];

          if (len === 0) {
            continue;
          }

          d += 1;
          cur[d] = cn.memo.off[far];
          end[d] = cur[d] + len;
        }
      }
    },
    drain() {
      return drainCursor(cursor());
    },
    cursor,
  };
};

/** One named edge type in one direction, as `[type, forward]`; `undefined` for anything else. */
const singleTypeHop = (step: Step | undefined): readonly [string, boolean] | undefined => {
  if (step === undefined || (step.kind !== 'out' && step.kind !== 'in')) {
    return undefined;
  }

  // `both` IS DECLINED, and by the `kind` test above rather than here: its contract is out-bucket
  // then in-bucket PER VERTEX (`iterBoth`, and `hop-values.ts`'s `bothOneType` walk), so nesting two
  // of them is four interleaved orders rather than one. A correct `both` chain is a different walk.
  return step.labels.length === 1 ? [step.labels[0], step.kind === 'out'] : undefined;
};

/** What comes off the LAST far vertex, and how many steps that consumes — `hopValuesShortcut`'s set. */
const projectionOf = (
  proj: Step | undefined,
):
  | {
      pick: (far: Vertex) => unknown;
      drops: boolean;
      consumed: number;
      fan?: true;
      row?: (far: unknown) => unknown;
    }
  | undefined => {
  // ONE key. `values()` with no key emits every property value and `values(a, b)` fans out per key;
  // both are different shapes. A monomorphic closure chosen ONCE per plan, not a per-edge branch.
  if (proj?.kind === 'values' && proj.keys.length === 1) {
    const [key] = proj.keys;

    // `values(k)` DROPS a far vertex lacking `k`, which is why `drops` belongs to the VALUE mode and
    // not to the walk — a bare hop and `id()` drop nothing.
    return { pick: (far) => far.properties[key], drops: true, consumed: 1 };
  }

  /**
   * A bare two-hop, with nothing to project off the far end.
   *
   * `consumed` COUNTS PROJECTION STEPS ONLY (0 or 1) since item 1615, because `rest` is now
   * measured from the end of the far filter run rather than from the start of the plan. Item 1614's
   * version counted from the start, which was fine while the step positions were fixed and is wrong
   * the moment a filter can sit anywhere — and the off-by-one would have been SILENT on the
   * unfiltered shapes, which are exactly the ones item 1614's tests covered.
   */
  if (proj === undefined) {
    return { pick: (far) => far, drops: false, consumed: 0 };
  }

  if (proj.kind === 'id') {
    return { pick: (far) => far.id, drops: false, consumed: 1 };
  }

  // `valueMap(keys…)` / `valueMap(true, …)` (item 2909): the walk carries the far VERTEX and `mapWalk`
  // builds a FRESH map per row with `projectValueMap`'s rules (`valueMapRow`). Built in `pick`, it would be
  // one object per vertex shared by every row reaching it.
  if (proj.kind === 'valueMap') {
    const { keys } = proj;
    const tokens = proj.includeTokens === true;

    return {
      pick: (far) => far,
      drops: false,
      consumed: 1,
      row: (far) => valueMapRow(far as Vertex, keys, tokens),
    };
  }

  // `optional(values(key))` (item 2917): `optionalStep` yields the sub-plan's results, or the traverser
  // itself when there are none, and `values(key)` on a vertex yields exactly when `key in props`. So the
  // row is `props[key]` or the far VERTEX. `drops: false`: a STORED `undefined` is `in` the bag, so the
  // generic step emits it, and so must this (item 2916's open question is about `present`, not this).
  if (proj.kind === 'optional') {
    const [only] = proj.plan.steps;

    if (proj.plan.steps.length !== 1 || only.kind !== 'values' || only.keys.length !== 1) {
      return undefined;
    }

    const [key] = only.keys;

    return {
      pick: (far) => {
        const props = far.properties;

        return key in props ? props[key] : far;
      },
      drops: false,
      consumed: 1,
    };
  }

  // `choose(has(k, pred), constant(a), constant(b))` (item 2912): `chooseStep` runs `thenPlan` when the
  // test yields anything, and a one-`has` test yields exactly when `matches(pred, props[k])` (the generic
  // `has` step's own test, specialized the same way). Both branches must be a lone `constant` and the
  // `else` must exist: without it the traverser itself (the VERTEX) is emitted, which is not a scalar.
  // `drops: false`, because the generic step emits a constant even when it is `undefined`.
  if (proj.kind === 'choose') {
    const [test] = proj.test.steps;
    const [thenStep] = proj.thenPlan.steps;
    const elseStep = proj.elsePlan?.steps[0];

    if (
      proj.test.steps.length !== 1 ||
      test.kind !== 'has' ||
      proj.thenPlan.steps.length !== 1 ||
      thenStep.kind !== 'constant' ||
      proj.elsePlan?.steps.length !== 1 ||
      elseStep?.kind !== 'constant'
    ) {
      return undefined;
    }

    const { key, pred } = test;
    const yes = thenStep.value;
    const no = elseStep.value;
    const passes = specializePredicate(pred) ?? ((v: unknown): boolean => matches(pred, v));

    return { pick: (far) => (passes(far.properties[key]) ? yes : no), drops: false, consumed: 1 };
  }

  // `coalesce(values(a), values(b), …)` (item 2911), every option exactly ONE single-key `values`: the
  // generic `coalesceStep` takes the first option that yields, and `values(k)` on a vertex yields exactly
  // when `k in props` — so this is the first PRESENT key's value, or nothing. It drops like `values(k)`
  // above (a stored `undefined` drops), the same rule this walk already applies to a single key.
  //
  // ITEM 2971: an option may also be a `constant(c)`, which ALWAYS yields, so `coalesce` stops there with `c` — the
  // common `coalesce(values(k), constant(default))` default-value spelling, 383 ms under `sum()` at two hops. A
  // `constant(undefined)` declines: the generic path emits it as a row, while this walk drops an `undefined` pick.
  if (proj.kind === 'coalesce') {
    const options: ({ key: string } | { value: unknown })[] = [];

    for (const plan of proj.plans) {
      const [only] = plan.steps;

      if (plan.steps.length !== 1) {
        return undefined;
      }

      if (only.kind === 'values' && only.keys.length === 1) {
        options.push({ key: only.keys[0] });
      } else if (only.kind === 'constant' && only.value !== undefined) {
        options.push({ value: only.value });
      } else {
        return undefined;
      }
    }

    return {
      pick: (far) => {
        const props = far.properties;

        for (const option of options) {
          if (!('key' in option)) {
            return option.value;
          }

          if (option.key in props) {
            return props[option.key];
          }
        }

        return undefined;
      },
      drops: true,
      consumed: 1,
    };
  }

  // `elementMap(keys…)` (item 2913): for a VERTEX — which a far end always is — `projectElementMap` builds
  // `{id, label: firstLabel ?? null}` and then `copyProps`, which is exactly `valueMap(true, keys…)`'s row;
  // the `IN` / `OUT` submaps are an edge's only. Same fresh-row-per-visit construction.
  if (proj.kind === 'elementMap') {
    const { keys } = proj;

    return {
      pick: (far) => far,
      drops: false,
      consumed: 1,
      row: (far) => valueMapRow(far as Vertex, keys, true),
    };
  }

  // `project(keys…).by(…)` (item 2910), for bys needing no graph or context — identity or a property key;
  // the same fresh-row-per-visit construction as `valueMap`.
  if (proj.kind === 'project' && projectBysFusable(proj.keys, proj.bys)) {
    const { keys, bys } = proj;

    return {
      pick: (far) => far,
      drops: false,
      consumed: 1,
      row: (far) => projectRow(far as Vertex, keys, bys),
    };
  }

  // MULTI-KEY `values(a, b, …)` and bare `values()` (item 2907): `projectValues` emits, per element,
  // each listed key that is PRESENT (`key in props`, so a stored `undefined` still emits) in KEY order,
  // or every value in `Object.values` order. `pick` returns that array and `fan` tells the assembly to
  // flatten it (`flattenWalk`); an empty array contributes nothing.
  if (proj.kind === 'values') {
    const { keys } = proj;

    return {
      pick:
        keys.length === 0
          ? (far) => Object.values(far.properties)
          : (far) => {
              const props = far.properties;
              const out: unknown[] = [];

              for (const key of keys) {
                if (key in props) {
                  out.push(props[key]);
                }
              }

              return out;
            },
      drops: false,
      consumed: 1,
      fan: true,
    };
  }

  // `label()` (item 2906): the generic step's `labelOf(v) ?? null` for a vertex, which a far end always
  // is, so nothing drops. Without this arm the chain declined WHOLE, and `out()x3.label().groupCount()`
  // ran 3.2M element traversers (1137 ms) where `values(k).groupCount()` reads 44.
  if (proj.kind === 'label') {
    return { pick: (far) => labelOf(far) ?? null, drops: false, consumed: 1 };
  }

  // Any other step declines the whole shortcut, as `hopValuesShortcut` does: treating an
  // unrecognised step as a residual over a bare hop would re-route a family nothing has measured.
  return undefined;
};

/**
 * The far run's index candidates (item 2836): the cheapest worthwhile seek among its `has` steps, or `undefined`.
 * The far gates still run on every arrival, so a superset is exact.
 */
const chainFarSeeds = (farRun: readonly Step[], graph: Graph): ReadonlySet<Vertex> | undefined => {
  const { vertexPropertyIndex: index, verticesById } = graph;
  let best: { count: number; build: () => ReadonlySet<Vertex> } | null = null;

  for (const step of farRun) {
    if (step.kind !== 'has' || !seekWorthTaking(step, index, verticesById.size)) {
      continue;
    }

    const c = seedForStep(step, index);

    if (c !== null && (best === null || c.count < best.count)) {
      best = c;
    }
  }

  return best?.build();
};

/**
 * One mask per level of a slot walk: `masks[depth]` marks the seeds, `masks[d]` the slots with a level-`d` edge into
 * a live level-`d + 1` slot — found backwards through the vertex's own type buckets (`out` arrives via `adjTo`).
 * `undefined` when a level keeps more than a quarter of the graph: the prune would not pay for itself. `starts` is
 * the level-0 live slots, ascending (item 2842), so a walk can visit them without scanning every slot.
 */
const seedMasks = (
  csrs: readonly ChainCsr[],
  hops: readonly (readonly [string, boolean])[],
  seeds: ReadonlySet<Vertex>,
  n: number,
): { masks: Set<number>[]; starts: Int32Array } | undefined => {
  const [{ slotOf }] = csrs;
  // SETS, NOT `Uint8Array(n)` (item 2844): a typed array per level zero-filled |V| bytes per query (seedMasks was
  // 26% of a seeded two-hop walk at 80,000 vertices); a set is sized by the live slots alone.
  const masks: Set<number>[] = hops.map(() => new Set<number>());
  const top = new Set<number>();
  let level: Vertex[] = [];

  for (const v of seeds) {
    const slot = slotOf.get(v);

    if (slot !== undefined && !top.has(slot)) {
      top.add(slot);
      level.push(v);
    }
  }

  masks.push(top);

  for (let d = hops.length - 1; d >= 0; d -= 1) {
    const [type, fwd] = hops[d];
    const mask = masks[d];
    const next: Vertex[] = [];

    for (const w of level) {
      for (const e of (fwd ? w.adjTo : w.adjFrom)?.get(type) ?? []) {
        const u = fwd ? e.from : e.to;
        const slot = slotOf.get(u);

        if (slot !== undefined && !mask.has(slot)) {
          mask.add(slot);
          next.push(u);
        }
      }
    }

    if (next.length > n / 4) {
      return undefined;
    }

    level = next;
  }

  const starts = Int32Array.from(level, (v) => slotOf.get(v) ?? 0).sort();

  return { masks, starts };
};

/**
 * The SEEDED slot walk (items 2836/2839/2842/2844, split out at item 2845): an indexed far filter gives one live set
 * per level (`seedMasks`), the walk visits only the live starts (ascending) and skips any branch into a dead slot,
 * values are computed at emission, and gates are tested directly (a seeded walk revisits few slots, so no |V|-sized
 * memo). `undefined` when no seek is worth taking or the masks decline, and the caller takes the UNSEEDED walks —
 * kept exactly as they were before item 2836: the seeded checks inside their loops cost an unseeded two-hop `id()`
 * 1.14-1.19x cumulatively (item 2845).
 */
const seededValues = (
  farRun: readonly Step[],
  graph: Graph,
  hops: readonly (readonly [string, boolean])[],
  runs: readonly Gate[][],
  pick: (far: Vertex) => unknown,
  drops: boolean,
): HopValues['values'] | undefined => {
  const seeds = chainFarSeeds(farRun, graph);

  if (seeds === undefined || !chainLabelsPresent(graph.edgesByLabel, hops)) {
    return undefined;
  }

  const csrs = hops.map(([t, fwd]) => chainCsrFor(graph, fwd, [t]));
  const [{ vtx }] = csrs;
  const seeded = seedMasks(csrs, hops, seeds, vtx.length);

  if (seeded === undefined) {
    return undefined;
  }

  const { masks: live, starts } = seeded;
  const depth = hops.length;
  const [lead] = runs;
  const passes = (slot: number, run: number): boolean =>
    runs[run].length === 0 || survives(vtx[slot], runs[run]);
  /** The same resumable cursor as the unseeded walks (item 2900), stepping through the live `starts`. */
  const cursor = (): ((buf: unknown[]) => number) => {
    const cur = new Int32Array(depth);
    const end = new Int32Array(depth);
    let at = -1;
    let level = -1;

    return (buf: unknown[]): number => {
      const cap = buf.length;
      let k = 0;
      let si = at;
      let d = level;

      for (;;) {
        if (d < 0) {
          si += 1;

          if (si >= starts.length) {
            at = si;
            level = d;

            return k;
          }

          const s = starts[si];

          if (lead.length > 0 && !passes(s, 0)) {
            continue;
          }

          cur[0] = csrs[0].memo.off[s];
          end[0] = cur[0] + csrs[0].memo.len[s];
          d = 0;
        }

        if (cur[d] >= end[d]) {
          d -= 1;
          continue;
        }

        const far = csrs[d].memo.flat[cur[d]];

        cur[d] += 1;

        if (!live[d + 1].has(far) || !passes(far, d + 1)) {
          continue;
        }

        if (d === depth - 1) {
          const value = pick(vtx[far]);

          if (!drops || value !== undefined) {
            buf[k] = value;
            k += 1;

            if (k === cap) {
              at = si;
              level = d;

              return k;
            }
          }

          continue;
        }

        const cn = csrs[d + 1];
        const len = cn.memo.len[far];

        if (len === 0) {
          continue;
        }

        d += 1;
        cur[d] = cn.memo.off[far];
        end[d] = cur[d] + len;
      }
    };
  };

  return {
    *[Symbol.iterator]() {
      yield* drainCursor(cursor());
    },
    drain() {
      return drainCursor(cursor());
    },
    cursor,
  };
};
