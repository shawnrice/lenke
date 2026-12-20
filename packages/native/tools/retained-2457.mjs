/*
 * PEAK RETAINED during a lazy walk — the memory question `alloc:*` could not answer.
 *
 * The existing churn instruments measure TOTAL BYTES ALLOCATED, which is a throughput and
 * GC-pressure quantity. It is NOT what bounds how large a traversal can get before the process
 * dies. That bound is PEAK RETAINED: the live set at the walk's high-water mark. Churn is
 * collected as it goes and costs headroom nothing.
 *
 * Item 2455 nearly conflated the two, and item 2457 measured why they are not interchangeable:
 * sampling `heapUsed` WITHOUT a collection reports OCCUPANCY, which counts garbage still waiting
 * for a scavenge. On that reading the untyped hop measured 31.82 MiB against a calibration arm
 * that RETAINS all 200,000 rows at 13.43 MiB — a walk holding nothing appearing to outweigh one
 * holding everything. Forcing a full collection at each sample turns the same probe into a
 * retention measurement and the ordering corrects itself.
 *
 * THE CALIBRATION ARM IS NOT OPTIONAL. It holds every row, so it MUST read far above the
 * streaming arms; if it does not, the sampler is blind and the zeros below mean nothing. This is
 * the "calibrate a new instrument against a known quantity" rule, as an assertion rather than a
 * note — the probe fails loudly instead of printing a reassuring zero.
 *
 * ⚠️ THE OLD TEETH-CHECK NO LONGER BLINDS IT, and that is a correction rather than a regression
 * (item 2473). At item 2457 the check was "set `RET_STEP` so large that no sample is taken, and
 * every arm reads 0". Adding the unconditional RESULT reading defeats that: with no samples at all
 * the gate still measures 256.8x and passes, because the result reading is always taken. The
 * instrument is harder to blind than it was, and the documented check is simply stale — to verify
 * the gate still fires, make the CALIBRATION arm stop holding (`hold` -> false) and confirm the
 * ratio collapses below 10x.
 *
 *   RET_N=200000 RET_DEG=1 bun run alloc:retained
 *
 * `--expose-gc` is required; without it the probe cannot force a collection and exits rather
 * than silently reporting occupancy.
 */
import { Graph } from '@lenke/core';
import {
  V,
  aggregate,
  as_,
  cap,
  dedupe,
  fold,
  group,
  groupCount,
  order,
  out,
  path,
  repeat,
  run,
  select,
  simplePath,
  store,
  traversal,
  tree,
  values,
} from '@lenke/gremlin';

if (typeof global.gc !== 'function') {
  console.error('retained-2457: needs --expose-gc (node --expose-gc tools/retained-2457.mjs)');
  process.exit(1);
}

const N = Number(process.env.RET_N ?? 200000);
const DEG = Number(process.env.RET_DEG ?? 1);
const STEP = Number(process.env.RET_STEP ?? 16384);
const REPS = Number(process.env.RET_REPS ?? 3);
/*
 * CARDINALITY is a SECOND axis, and the one that separates the buffering shapes (item 2473).
 * `order` and `fold` must hold every ROW, so they scale with N. `dedupe` and `groupCount` hold a
 * key set / a map, so they scale with the number of DISTINCT values and should be flat in N. Vary
 * this, not RET_N, to tell the two apart.
 */
const CARD = Number(process.env.RET_CARD ?? 97);

console.log(`retained-2457: N=${N} DEG=${DEG} STEP=${STEP} REPS=${REPS} CARD=${CARD}`);

const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);

  return sorted[sorted.length >> 1];
};

const graph = new Graph();
const vs = [];

for (let i = 0; i < N; i += 1) {
  vs.push(graph.addVertex({ id: `v${i}`, labels: ['P'], properties: { k: i % CARD } }));
}

for (let d = 0; d < DEG; d += 1) {
  for (let e = 0; e < N; e += 1) {
    graph.addEdge({
      id: `e${d}_${e}`,
      from: vs[e],
      to: vs[(e * 7 + 3 + d * 104729) % N],
      labels: ['E'],
      properties: {},
    });
  }
}

/*
 * TWO QUANTITIES, because sampling by OUTPUT ROW has a hole that only a folding shape reveals
 * (item 2473). `fold()` and `groupCount()` emit ONE row and `dedupe()` emitted 97, all far below
 * `STEP`, so the in-loop sampler never fired once and reported 0.00 MiB for a `fold()` that must
 * hold every value. A zero from an instrument that never sampled is not a measurement.
 *
 *   peak    the maximum live set observed DURING the walk, sampled every STEP rows. Meaningful for
 *           a shape that emits many rows; blind to one that emits few.
 *   result  the live set while the LAST row is still referenced, read after the walk. For a folding
 *           shape that IS the peak — the fold's own accumulator — and for a streaming shape it is
 *           one row, so it stays near zero.
 *
 * `samples` is reported so a zero can be told apart from an unsampled arm.
 */
const peakRetained = (plan, hold) => {
  global.gc();

  const base = process.memoryUsage().heapUsed;
  const keep = hold ? [] : undefined;
  let peak = 0;
  let n = 0;
  let samples = 0;
  let lastRow;

  for (const row of run(plan, graph)) {
    n += 1;
    lastRow = row;

    if (hold) {
      keep.push(row);
    }

    if (n % STEP === 0) {
      // A full collection BEFORE the reading is what makes this retention, not occupancy.
      global.gc();

      samples += 1;

      const used = process.memoryUsage().heapUsed - base;

      if (used > peak) {
        peak = used;
      }
    }
  }

  // Always read once with the last row still reachable, so a one-row arm is measured at all.
  global.gc();

  const result = process.memoryUsage().heapUsed - base;

  if (hold && keep.length !== n) {
    throw new Error(`calibration arm lost rows: kept ${keep.length} of ${n}`);
  }

  if (lastRow === undefined && n > 0) {
    throw new Error('lastRow was dropped, so the result reading is meaningless');
  }

  return { peak, n, samples, result };
};

const CALIBRATION = 'CALIBRATION (holds every row)';
/*
 * THE BUFFERING ARMS (item 2473). This probe was built at item 2457 to ask "does shape X stream or
 * buffer?" and then only ever aimed at hop walks, which stream. These are the shapes it was for.
 *
 * The GQL side of the question is already covered — `alloc:peak`'s shape table carries `hop1collect`
 * and `hop1distinct`, and items 2419-2424 worked that ground. The GREMLIN buffering steps had no
 * memory row at all, and this probe is a Gremlin instrument (it drives `run(plan, graph)`).
 *
 * `dedupe` is the interesting prediction rather than the obvious one: its live set is a key SET, so
 * it should be bounded by the number of DISTINCT values (97 on this fixture) and therefore FLAT in N,
 * while `order` and `fold` must hold every row.
 */
/*
 * THE FRONTIER ARMS (item 2474). `alloc:peak` MECH=cap could not resolve this question at all — its
 * 8 MiB bisection step swallowed the signal at every size tried, and the LINEAR control said so
 * (`hop1` read 8 MiB at both fanout 1 and 3 while the graph-alone baseline moved 47 -> 71 MiB). This
 * probe resolves 0.01 MiB, so it can.
 *
 * `repeat(out).times(3)` walks a frontier; adding `simplePath()` forces per-path state, which is the
 * Gremlin analogue of the mechanism `probes/acyclic-reachset-2003.mjs` describes on the GQL side (a reached
 * SET is bounded by |V| whatever the branching; a path enumeration is not). Sweep RET_DEG — the
 * out-degree — because a frontier scales with BRANCHING, not with N (item 2473) or cardinality.
 *
 * This measures the GREMLIN surface. It is NOT a measurement of GQL's TRAIL/ACYCLIC modes, which
 * remain unresolved for want of a fine enough GQL-side instrument.
 *
 * ⚠️⚠️ **EVERY MULTI-HOP ARM AFTER THE FIRST ONE UNDER-REPORTS BY ~13 MiB, BECAUSE THIS SWEEP RUNS
 * IN ONE PROCESS (item 2504).** A walk of TWO OR MORE hops builds a ONE-TIME structure that is
 * O(|V|) — ~73 bytes per vertex, measured 3.43 / 7.02 / 14.56 MiB at N = 50k / 100k / 200k — and it
 * is **FLAT in hop count** (2, 3 and 4 hops all read 14.57 at 200k) and **identical for element and
 * scalar output** (`values('k')` matches to 1.00x). A ONE-hop walk never builds it: 0.08 MiB at
 * every N.
 *
 * Each arm's baseline is taken just before that arm runs, so whichever multi-hop arm goes FIRST pays
 * for the structure and every later one finds it already in its own baseline. That is visible in
 * this file's own output at N=200,000, where two 3-hop shapes disagree ninefold:
 *
 *     repeat(out).times(3)        14.21 MiB     <- runs 2nd, pays to build it
 *     3 hops, no path [control]    1.56 MiB     <- runs 9th, inherits it
 *
 * `probes/bare-hop-retain-2504.mjs` measures the same `out>out>out` at 14.57 MiB in a process of its own,
 * which is the honest figure. **Item 2503's position swap could not catch this** — it compared each
 * arm against itself in two positions with only the calibration arm for company, so the structure
 * was built consistently in both runs and the swing stayed at 1.00x. A shared one-time cost is
 * invisible to a swap and visible only to one-shape-per-process.
 *
 * ⚠️ AND IT EXPLAINS THE `path()` INVERSION that items 2502/2503 left open. `path()` sets
 * `readsPath = true` on the compiled plan and takes a DIFFERENT ROUTE — one that does not build the
 * structure (1 hop 0.05 MiB, 3 hops 0.14). So the bare arm was never "the same walk plus path
 * tracking": the 50-156x gap is one route building an O(|V|) index and the other not. Reading it as
 * "path tracking is free" had the mechanism exactly backwards.
 */
const arms = [
  ['streaming values()  [control]', traversal(V(), values('k')), false],
  ['repeat(out).times(3)', traversal(V(), repeat(out('E')).times(3)), false],
  ['repeat(out,simplePath).x3', traversal(V(), repeat(out('E'), simplePath()).times(3)), false],
  ['order()', traversal(V(), values('k'), order()), false],
  ['dedupe()', traversal(V(), values('k'), dedupe()), false],
  ['fold()', traversal(V(), values('k'), fold()), false],
  ['groupCount()', traversal(V(), values('k'), groupCount()), false],
  /*
   * THE REMAINING BUFFERING SHAPES (item 2478). Item 2473 split `order()`/`fold()` (O(N)) from
   * `dedupe()`/`groupCount()` (O(DISTINCT)); these are the rest.
   *
   * `path()` IS PAIRED WITH A NO-PATH CONTROL AT THE SAME DEPTH, because depth changes the ROW
   * COUNT as well as the per-row state — at out-degree 2 a 3-hop walk emits 4x the rows of a 1-hop
   * one, so an unpaired depth comparison confounds the two and no reading from it could be
   * attributed. The quantity of interest is the RATIO of each `path()` arm to the control beside it.
   *
   * THE CONTROL ENDED IN `values('k')` AT FIRST, AND THAT WAS WRONG (item 2478). It made the pair
   * differ in OUTPUT TYPE as well as in path tracking — scalars against `Path` objects — so it
   * isolated nothing, and the `3 hops + path()` arm read 0.00 against the control's 0.18. **A
   * path-tracking walk cannot retain LESS than the same walk without paths**, which is what gave the
   * design away (a reading that is wrong for a case you already know indicts the instrument). The
   * control now emits the bare traversers, one object per row, exactly as the `path()` arm does.
   *
   * `tree()`, `group()`, `aggregate`/`store` all emit ONE row, so the row-interval sampler never
   * fires for them (item 2473's trap) — their number comes from the unconditional RESULT reading and
   * their `smpl` column is expected to read 0.
   */
  ['1 hop, no path   [control]', traversal(V(), out('E')), false],
  ['1 hop + path()', traversal(V(), out('E'), path()), false],
  ['3 hops, no path  [control]', traversal(V(), out('E'), out('E'), out('E')), false],
  ['3 hops + path()', traversal(V(), out('E'), out('E'), out('E'), path()), false],
  ['tree()', traversal(V(), out('E'), tree()), false],
  /*
   * DECOMPOSING `tree()`'s 11.28 MiB, NOT an A/B of equivalents (item 2479). `tree()` keys every
   * path position by `treeKey` = `JSON.stringify(node.toJSON())` — the byte-identity contract with
   * the Rust engine — and item 1922 measured that key as 73% of the shape's TIME (1013.61 ms against
   * `tree('k')`'s 269.67). Its MEMORY share has never been measured, and there are two places a
   * canonical key is retained: as the tree's own property NAMES, and in `treeStep`'s per-element
   * `memo` Map, which is a pure speed structure the RESULT does not need.
   *
   * `tree('k')` is the same walk with a short key instead of the canonical one. THE TWO OUTPUTS
   * DIFFER (different key functions, so different nested maps), so this is not a same-multiset
   * comparison and neither arm is a control for the other — it apportions the total between the key
   * and the structure. It cannot separate the memo from the key strings IN the tree, because
   * disabling the memo needs `ctx.keysStable === false`, which takes a mutation step in the plan and
   * would change the work.
   *
   * THE ARM WAS `tree('k')` AT FIRST AND THAT WAS A NULL ARM (item 2479): `tree` takes no positional
   * by, so the string was SILENTLY IGNORED and the arm was `tree()` again. It duly read 11.28 MiB
   * against `tree()`'s 11.28 — identical to the last digit, which is what gave it away, and which
   * would otherwise have been reported as "the canonical key costs no memory". The fluent
   * `tree().by('k')` is the real spelling (keys become `"0"` rather than the full JSON) and its
   * output genuinely differs. **Assert an A/B arm IS the code it claims before trusting its
   * reading** — here by comparing the two arms' OUTPUTS, which cost one command.
   */
  ["tree().by('k') [short key]", traversal(V(), out('E'), tree().by('k')), false],
  ['group()', traversal(V(), values('k'), group()), false],
  ['aggregate() + cap', traversal(V(), values('k'), aggregate('x'), cap('x')), false],
  ['store() + cap', traversal(V(), values('k'), store('x'), cap('x')), false],
  /*
   * LABEL RETENTION (item 2502) — the one operator class with no arm here. `as()`/`select()` did
   * not appear in this file at all, and it is the structural SIBLING of `path()`, which does:
   * `path()` retains the WHOLE path per traverser, `select` retains the NAMED positions. A live
   * label pins the labelled element, so a walk carrying labels cannot drop what the unlabelled
   * walk drops — which is exactly a "how much must it hold to do the walk" question.
   *
   * THE FIRST THREE ARMS ALL EMIT A `Vertex`, VERIFIED BEFORE ADDING THEM. That is the whole design
   * and it is item 2478's lesson applied in advance: the `path()` pair isolated nothing until its
   * control stopped differing in OUTPUT TYPE as well as in the thing under test. Here the control
   * and both `select('a')` arms return the same single far vertex at the same row count, so between
   * them the ONLY variable is HOW MANY LABELS ARE LIVE — zero, one, three.
   *
   * `select('a','b','c')` is listed last and apart, because it returns a record rather than a
   * vertex. It prices the OUTPUT of a multi-select, not label retention, and must not be read
   * against the three above.
   *
   * ⚠️⚠️ **DO NOT READ THESE FOUR NUMBERS AS LABEL RETENTION. THE SAMPLER CANNOT MEASURE THIS
   * PAIR, AND `probes/label-retain-swap-2502.mjs` IS THE POSITION SWAP THAT PROVES IT.** The design above
   * is careful and still insufficient; both halves failed, in different ways:
   *
   *   - **Label COUNT is an ORDER ARTIFACT.** One live label against three, both through the same
   *     `select` path, measured 0.23 vs 0.04 MiB — and swapping the order swapped the numbers
   *     (0.23 vs 0.04 again, the other way round). **Whichever arm runs FIRST pays**, so the
   *     1-vs-3 reading of 0.01 vs 0.01 here is two position-dependent values at the floor, not a
   *     finding that labels are free.
   *   - **The bare-walk control is INVALID**, and that part is stable rather than noise: `ctl`
   *     reads ~14.5 MiB in BOTH positions and the labelled arm ~0.2 in both. A walk carrying
   *     labels cannot retain 72x LESS than the same walk without them, so the two generator chains
   *     differ in something other than labels and the comparison isolates nothing.
   *
   * ⚠️ **THE SAME INVALID CONTROL SITS UNDER THE `3 hops ± path()` PAIR ABOVE**, which prints the
   * identical shape (control 1.56 MiB, `path()` 0.01). That pair's framing is as unusable as this
   * one's: `path()` cannot retain less than the same walk without paths, so "0.01" is not evidence
   * that path tracking is free. Item 2478 fixed the OUTPUT TYPE of that control and the inversion
   * survived; matching the output type was necessary and not sufficient.
   *
   * These arms are KEPT, with this warning, because they record a measured dead end — the next
   * reader would otherwise add them again. The question needs a cap-style mechanism for Gremlin,
   * the way `MECH=cap` answered the grouped aggregate for GQL at item 2501.
   */
  ['3h bare [INVALID ctl]', traversal(V(), out('E'), out('E'), out('E')), false],
  [
    '3h 1 label [unmeasurable]',
    traversal(V(), as_('a'), out('E'), out('E'), out('E'), select('a')),
    false,
  ],
  [
    '3h 3 labels [unmeasurable]',
    traversal(V(), as_('a'), out('E'), as_('b'), out('E'), as_('c'), out('E'), select('a')),
    false,
  ],
  [
    '3h select(a,b,c) [output]',
    traversal(
      V(),
      as_('a'),
      out('E'),
      as_('b'),
      out('E'),
      as_('c'),
      out('E'),
      select('a', 'b', 'c'),
    ),
    false,
  ],
  [CALIBRATION, traversal(V(), values('k')), true],
];
const measured = new Map();

console.log('  arm                              rows  smpl   during    result    WORST');

for (const [name, plan, hold] of arms) {
  for (let i = 0; i < 2; i += 1) {
    let c = 0;

    for (const _row of run(plan, graph)) {
      c += 1;
    }
  }

  const runs = [...Array(REPS)].map(() => peakRetained(plan, hold));
  const peak = median(runs.map((r) => r.peak));
  const result = median(runs.map((r) => r.result));
  const [{ n: rows, samples }] = runs;
  const worst = Math.max(peak, result);

  measured.set(name, worst / Math.max(rows, 1));

  console.log(
    `  ${name.padEnd(31)}${String(rows).padStart(8)} ${String(samples).padStart(4)}  ${(peak / 1024 / 1024).toFixed(2).padStart(8)}  ${(result / 1024 / 1024).toFixed(2).padStart(8)}  ${(worst / 1024 / 1024).toFixed(2).padStart(7)} MiB`,
  );
}

/*
 * THE GATE. The calibration arm retains every row, so it must dominate the streaming arms by a
 * wide margin. If it does not, the sampler is not seeing live data and every zero above is
 * meaningless — fail rather than report it.
 */
const calibration = measured.get(CALIBRATION);
const streaming = measured.get('streaming values()  [control]');
const ratio = calibration / Math.max(streaming, 0.001);

console.log(`\n  calibration / streaming = ${ratio.toFixed(1)}x  (must exceed 10x)`);

if (!(ratio > 10)) {
  console.error(
    '  INSTRUMENT BLIND: the arm that retains every row did not outweigh the streaming arms.',
  );
  process.exit(1);
}

console.log(
  '  instrument OK: a retaining walk is visible, so the streaming arms really do stream.',
);
