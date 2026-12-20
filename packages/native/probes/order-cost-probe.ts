/**
 * Item 878: where do the 507 ms of a TS `values(age).order()` go?
 *
 * `bun run bench:gremlin` has two rows with the largest ABSOLUTE numbers in the TS column, and
 * they are a pair:
 *
 *   V().out().values(age)          ts 166.8 ms   native 30.57   5.5x
 *   V().out().values(age).order()  ts 507.2      native 77.60   6.5x
 *
 * So `.order()` adds ~340 ms to produce 1,000,000 sorted numbers. A bare
 * `Array.prototype.sort` over a million numbers is the floor that has to be beaten or accepted,
 * and nothing here has measured it — so the 340 could be the sort itself, the comparator, or the
 * boxing around it, and those have very different fixes.
 *
 * The arms separate them, all on the same 1,000,000 values:
 *   rawSort        — a plain JS number array, default sort (lexicographic! the floor, not a peer)
 *   rawSortNum     — the same with a numeric comparator: the honest floor for "sort 1M numbers"
 *   rawSortTotal   — with the engine's own total-order comparator, so NaN handling is included
 *   engineValues   — the traversal WITHOUT order(), i.e. what the pipeline costs by itself
 *   engineOrdered  — the traversal WITH order(): the row being explained
 *
 * `engineOrdered - engineValues` is what `.order()` adds; `rawSortNum` is what it could cost at
 * best. If those two are close the row is at its floor and the target is the pipeline instead.
 */
import { Graph } from '@lenke/core';
import { count, id, order, out, toArray, traversal, V, values } from '@lenke/gremlin';

const N = Number(process.env.A_N ?? 200_000);
const DEG = Number(process.env.A_DEG ?? 5);
const REPS = 9;
const DROP = 2;

// ITEM 890 RESULT — a REFUTATION, kept so the rewrite is not re-attempted. Item 879 attributed
// the ~131 ms residual above the sort floor to this file's scaffolding (1M wrapper objects, four
// passes). Replacing it with an index permutation over a flat key array, min of three
// ORDER-ALTERNATED rounds at 200k vertices x degree 5:
//
//     arm                 pre     post    post2  post/pre
//     engineOrdered    387.30   373.30   370.67     1.04x   <- the target
//     engineValues     171.61   170.63   173.80     1.01x   <- control (no order())
//     rawSortNum        88.47    87.98    87.57     1.01x   <- the floor, unreachable
//     engineHop        144.80   139.82   144.00     1.04x   <- CONTROL, moved the SAME 1.04x
//
// `post2` drops the explicit arrival tiebreak (answer-equivalent: ES2019 requires a stable sort
// and the index array is built in arrival order) and is indistinguishable from `post`.
//
// The target's 1.04x equals an unreachable control's drift, so nothing was measured. What IS
// established: the wrapper objects and the extra passes are ~11% of the residual (14 ms of 127),
// so 879's attribution was wrong and the remaining ~89% is unpriced — `evalBy` + `project` as 2M
// calls, `[...stream]` materializing 1M traversers, and `compareTotal` over two `unknown` loads
// ~20M times.
// ITEM 891 — THE DECOMPOSITION THAT CLOSES THIS ROW. A stage-removal ladder (each ablated arm
// deletes one stage and is deliberately WRONG) over the 225.6 ms that `order()` adds, medians of
// three order-alternated rounds at 200k vertices x degree 5:
//
//     stage                                       ms    share
//     the sort itself                          98.02    43.5%
//     an INERT order() step (yield* only)      95.73    42.4%
//     keys + check + filter + wrapper objects  26.89    11.9%
//     [...stream] of 1M traversers              4.92     2.2%
//     (sums to 225.56 against a measured 225.6)
//
// Two of item 890's three named candidates die here. `[...stream]` is 2.2%. And the sort runs at
// 1.13x its own floor (rawSortTotal, 86.94 ms for 1M numbers), so there is nothing in it.
//
// THE FINDING: an `order()` that sorts NOTHING — `yield* stream`, no keys, no comparator — still
// costs 95.73 ms, ~96 ns an item, 42% of the total. That is the step boundary existing at all, not
// anything `sortByBys` does, and it is consistent with items 234/537 (~40-50 ns a vertex per step,
// a traverser allocated per vertex). So this row is AT its floor given the generator pipeline, and
// the only remaining tractable slice is the 26.89 ms of keying — which item 890 already showed
// yields ~14 ms and is lost in the noise. Do not open this row again without attacking the
// pipeline itself.
const g = new Graph();
const verts: unknown[] = [];

for (let i = 0; i < N; i += 1) {
  verts.push(g.addVertex({ id: `v${i}`, labels: ['Person'], properties: { age: i % 90 } }));
}

for (let k = 0; k < N * DEG; k += 1) {
  g.addEdge({
    id: `e${k}`,
    labels: ['KNOWS'],
    from: verts[(k * 7919) % N] as never,
    to: verts[((k % N) * 104_729 + Math.floor(k / N) * 977) % N] as never,
    properties: {},
  });
}

// The value sequence the traversal produces, materialized once so the raw-sort arms measure
// sorting and nothing else.
const raw: number[] = [];

for (let k = 0; k < N * DEG; k += 1) {
  // Not a graph — the value sequence the sort arms consume. The plain form repeated 200,000
  // distinct values five times, which is a different sort from N * DEG draws (item 1633).
  raw.push((((k % N) * 104_729 + Math.floor(k / N) * 977) % N) % 90);
}

const cmpNum = (a: number, b: number): number => a - b;
// The engine's total order: NaN last and NaN == NaN, which is what byte-identity requires.
const cmpTotal = (a: number, b: number): number => {
  const an = Number.isNaN(a);
  const bn = Number.isNaN(b);

  if (an && bn) {
    return 0;
  }

  if (an) {
    return 1; // NaN last
  }

  if (bn) {
    return -1;
  }

  if (a < b) {
    return -1;
  }

  return a > b ? 1 : 0;
};

const ARMS: Record<string, () => number> = {
  // The DEFAULT sort, deliberately: it compares numbers as STRINGS, so it is a lower bound on
  // "what does V8 charge to move a million elements" rather than a peer of the arms below. The
  // lint rule asking for a comparator is right in general and wrong for this one arm.
  // eslint-disable-next-line typescript/require-array-sort-compare
  rawSort: () => [...raw].sort().length,
  rawSortNum: () => [...raw].sort(cmpNum).length,
  rawSortTotal: () => [...raw].sort(cmpTotal).length,
  copyOnly: () => [...raw].length,
  engineValues: () => toArray(traversal(V(), out('KNOWS'), values('age')), g).length,
  engineOrdered: () => toArray(traversal(V(), out('KNOWS'), values('age'), order()), g).length,
  engineCount: () => toArray(traversal(V(), out('KNOWS'), count()), g).length,
  // ITEM 880: these were added to split `engineValues` into "the hop" and "the values step", and
  // THAT SUBTRACTION IS INVALID — kept, with this comment, because removing the arms would let the
  // next reader re-derive the mistake.
  //
  // `engineHop` (325 ms) costs NEARLY TWICE `engineValues` (170): adding a step makes the query
  // 1.9x FASTER, because `executor/traverse/hop-values.ts` fuses `out(T).values(k)` into one walk and
  // nothing fuses the bare hop. So `engineHop` is a pipeline-prefix of `engineValues` and NOT a
  // cost floor for it — a subset in pipeline terms is not a subset in cost terms.
  //
  // `engineHopId` is the control that settles the cause: it also reduces each traverser to a
  // scalar and is just as slow as the bare hop (322), so the gap is the missing FUSION and not
  // vertex materialization. `engineScanOnly`/`engineScanValues` are the pair that IS valid —
  // same 200,000 inputs, one extra property read — and they give 77 ns a value, which is item
  // 234's known per-step traverser cost rather than a new finding.
  engineHop: () => toArray(traversal(V(), out('KNOWS')), g).length,
  engineScanOnly: () => toArray(traversal(V()), g).length,
  engineScanValues: () => toArray(traversal(V(), values('age')), g).length,
  // Same 1,000,000 landing vertices as `engineHop`, but each reduced to a scalar before it
  // leaves the pipeline. If these are far cheaper than `engineHop`, materializing traverser-
  // wrapped VERTICES is the outlier rather than the hop itself.
  engineHopId: () => toArray(traversal(V(), out('KNOWS'), id()), g).length,
  engineHopValues: () => toArray(traversal(V(), out('KNOWS'), values('age')), g).length,
};

const arm = process.env.A_ARM ?? 'rawSortNum';
const fn = ARMS[arm];

if (fn === undefined) {
  throw new Error(`unknown A_ARM ${arm}; have ${Object.keys(ARMS).join(',')}`);
}

const series: number[] = [];
let sink = 0;

for (let r = 0; r < REPS; r += 1) {
  const t0 = performance.now();

  sink += fn();
  series.push(performance.now() - t0);
}

const plateau = series.slice(DROP).sort(cmpNum);
const median = plateau[Math.floor(plateau.length / 2)];

console.log(`${arm.padEnd(14)} ${median.toFixed(2).padStart(9)} ms  n=${sink > 0 ? 'ok' : 'ZERO'}`);
