import { type Edge, HAS_SURROGATE, isElement, isTemporal, type Graph } from '@lenke/core';
import { ErrorCode, LenkeError } from '@lenke/errors';

import type { By, Predicate, Step } from '../ast.js';
import { compareTotal, matches, specializePredicate } from '../predicates.js';
import {
  allPlainStringKeys,
  reducedKeyComparator,
  reducedValueComparator,
} from './order/sort-key-specialize.js';
import { cursorBuffer, drainCursor } from './routes/walk-cursor.js';
import {
  evalBy,
  extend,
  gremlinTypeName,
  isSliceable,
  NO_VALUE,
  type RunContext,
  startTraverser,
  type Traverser,
  valueDedupeFilter,
} from './runtime.js';
import type { HopWalk } from './traverse/hop-values.js';

/** Coerce a numeric-aggregate element, throwing on a non-number (TinkerPop's
 * `sum`/`mean` require `Number`s and raise on anything else, rather than
 * silently coercing to `NaN`). `null` is filtered by the caller. */
const asNumber = (v: unknown): number => {
  if (typeof v === 'number') {
    return v;
  }

  throw new LenkeError(`numeric aggregation requires a number, got ${typeof v}`, {
    code: ErrorCode.InvalidValue,
  });
};

/**
 * What a `sum` / `mean` / `min` / `max` over no NUMBER answers (owner ruling Q1, item 3727, TinkerPop 3.7.3 probed): an
 * EMPTY stream emits NO ROW, and a stream that held only nulls emits `null` (`inject(null).sum()` is `[null]`).
 * `count` is not a reducer of this kind: it is `[0]` over nothing.
 */
export const nothingToReduce = (sawAny: boolean): unknown[] => (sawAny ? [null] : []);

export const aggregateNumber = function* (
  stream: Iterable<Traverser<unknown>>,
  kind: 'sum' | 'mean',
): Iterable<Traverser<unknown>> {
  let sum = 0;
  let count = 0;
  let sawAny = false;
  let sawNonNull = false;

  for (const t of stream) {
    sawAny = true;

    if (t.value == null) {
      continue;
    }

    sawNonNull = true;
    sum += asNumber(t.value);
    count++;
  }

  if (!sawNonNull) {
    if (sawAny) {
      yield startTraverser(null);
    }

    return;
  }

  yield startTraverser(kind === 'sum' ? sum : sum / count);
};

// min()/max() reduce over the engine's TOTAL ORDER (the same one `order()` and the native
// engine use — see the numeric/NaN comparison policy), so they work on ANY value, not just
// numbers: strings compare lexicographically (`min` of names → the first alphabetically),
// NaN sorts greatest, and a mixed stream is decided by the deterministic type rank. This
// matches the native engine AND TinkerPop (which orders any Comparable); an earlier
// numeric-only guard faulted on `values('name').min()`, diverging from both.
/** The class a `min()`/`max()` value is comparable WITHIN: numbers, strings, booleans, one temporal kind each. */
const comparableClass = (v: unknown): string => {
  const ty = typeof v;

  if (ty !== 'object') {
    return ty;
  }

  if (isTemporal(v)) {
    return `temporal:${v.kind}`;
  }

  // The same classes as native `comparable_class`: a list, an element, and a map / row object each its own.
  if (Array.isArray(v)) {
    return 'list';
  }

  return isElement(v) ? 'element' : 'object';
};

/**
 * `min()`/`max()` over values that are NOT mutually comparable RAISES (owner ruling 2026-12-13, Q2), as TinkerPop 3.7.3
 * does (`ClassCastException`: a number and a string, a string and a boolean, `min(local)` of `[1, 'a']`) and as the
 * native engine does (`exec/aggregation.rs`, the same classes). Homogeneous strings, booleans or one temporal kind
 * still fold by the total order. Called at every fold's comparison: `best` carries the group's class, since every
 * earlier value matched it, so comparing the two is the whole check. The `typeof` short-circuit keeps the number
 * path a single comparison.
 */
export const assertMutuallyComparable = (v: unknown, best: unknown): void => {
  if (typeof v === typeof best && typeof v !== 'object') {
    return;
  }

  if (comparableClass(v) !== comparableClass(best)) {
    // The two names in a FIXED (sorted) order: which one a fold met first is walk order, which is not contracted, so
    // a message naming them in visit order would differ between two routes over the same values.
    const [a, b] = [gremlinTypeName(best), gremlinTypeName(v)].sort();

    throw new LenkeError(`min()/max() cannot compare across types (got ${a} and ${b})`, {
      code: ErrorCode.InvalidValue,
    });
  }
};

export const aggregateComparable = function* (
  stream: Iterable<Traverser<unknown>>,
  kind: 'min' | 'max',
): Iterable<Traverser<unknown>> {
  let best: unknown;
  let sawAny = false;
  let sawNonNull = false;

  for (const t of stream) {
    sawAny = true;

    if (t.value == null) {
      continue;
    }

    if (!sawNonNull) {
      best = t.value;
      sawNonNull = true;
    } else {
      assertMutuallyComparable(t.value, best);
      const c = compareTotal(t.value, best);

      if (kind === 'min' ? c < 0 : c > 0) {
        best = t.value;
      }
    }
  }

  if (!sawNonNull) {
    // Empty: no row. Only nulls: `null` (see `nothingToReduce`).
    if (sawAny) {
      yield startTraverser(null);
    }

    return;
  }

  yield startTraverser(best);
};

/**
 * One group's `values(<v>).<reducer>()` folded directly, value by value (item 2941). THE SAME RULES AS
 * `aggregateNumber` / `aggregateComparable` ABOVE, which is why it lives beside them: `sum` / `mean` / `min` /
 * `max` skip a null (`== null`), `sum` / `mean` fold with `asNumber` (a non-number RAISES), `min` / `max` keep the
 * first and compare with `compareTotal`, and an all-null (or empty) group answers `null`. `count` counts every
 * emitted value, a stored null included, as `count()` counts traversers. Values arrive in the walk's order, the
 * order those generators would see, so a float `sum` is the same sum.
 */
export type GroupReducerKind = 'sum' | 'mean' | 'min' | 'max' | 'count';

export type GroupReducerAcc = { emitted: number; folded: number; sum: number; best: unknown };

export const newGroupReducerAcc = (): GroupReducerAcc => ({
  emitted: 0,
  folded: 0,
  sum: 0,
  best: undefined,
});

export const stepGroupReducer = (
  kind: GroupReducerKind,
  acc: GroupReducerAcc,
  x: unknown,
): void => {
  acc.emitted += 1;

  if (kind === 'count' || x == null) {
    return;
  }

  if (kind === 'sum' || kind === 'mean') {
    acc.sum += asNumber(x);
  } else if (acc.folded === 0) {
    acc.best = x;
  } else {
    assertMutuallyComparable(x, acc.best);
    const c = compareTotal(x, acc.best);

    if (kind === 'min' ? c < 0 : c > 0) {
      acc.best = x;
    }
  }

  acc.folded += 1;
};

/**
 * The ROWS a whole-stream reducer answers from its accumulator (owner ruling Q1, item 3727): none when no value was
 * emitted at all — `sum` / `mean` / `min` / `max` over nothing emit no row, as `nothingToReduce` — and otherwise the one
 * value `finishGroupReducer` gives (`null` when every emitted value was null). `count` always answers its one row.
 */
export const groupReducerRows = (kind: GroupReducerKind, acc: GroupReducerAcc): unknown[] =>
  kind !== 'count' && acc.emitted === 0 ? [] : [finishGroupReducer(kind, acc)];

export const finishGroupReducer = (kind: GroupReducerKind, acc: GroupReducerAcc): unknown => {
  if (kind === 'count') {
    return acc.emitted;
  }

  if (acc.folded === 0) {
    return null;
  }

  if (kind === 'sum') {
    return acc.sum;
  }

  return kind === 'mean' ? acc.sum / acc.folded : acc.best;
};

/**
 * `values(k)` FUSED WITH its terminal aggregate — one generator over the element stream instead of
 * two, and no intermediate traverser per element (item 1586).
 *
 * ### Why, with the ceiling measured first
 *
 * Item 1585 established that every Gremlin terminal costs what `values(k)` alone costs, and that
 * 75.8% of the profile is three generator frames. A ladder from a hand-written loop up to the real
 * traversal priced what a fusion could recover, over 50,000 vertices
 * (`gremlin-agg-ceiling-probe.mjs`):
 *
 * ```text
 *   rawloop    iterate, read props, reduce          ~1.0 ms   (bimodal 0.4-0.6 / 0.9-1.3)
 *   rawgetter  same, through the properties getter    0.96     the getter is FREE
 *   rawtyped   same, plus the isVertex/isEdge tests   0.98     the guards are FREE
 *   gentwo     the same work across TWO yields        ~1.5     the BOUNDARIES cost ~0.5
 *   gremlin    the real traversal                     ~2.18
 * ```
 *
 * So the guards and the property read are not the cost; the generator boundaries and the
 * per-element traverser are. That is what this removes, and the ladder is why it was worth doing
 * against `executor-edits-perturb`'s 16% — the alternative, a numeric fast path in
 * `aggregateComparable`, was priced at only ~1.18x and on `min`/`max` alone.
 *
 * ### What it must preserve, exactly
 *
 * Nothing here re-derives a semantic; each line mirrors the pair it replaces.
 *
 *   - `projectValues`: only a VERTEX or EDGE contributes, and only when the key is PRESENT. A
 *     missing key emits nothing, so it must not reach the reduce as a null.
 *   - `aggregateComparable`: the engine's TOTAL order via `compareTotal`, so strings, booleans and
 *     mixed streams work; nulls are skipped; NaN is greatest and equal to itself; an empty stream
 *     yields ONE null traverser rather than nothing.
 *   - `aggregateNumber`: `asNumber` THROWS on a non-number (TinkerPop raises rather than coercing),
 *     and `mean` divides by the count of non-null values.
 *
 * ONE KEY ONLY. `values(j, k)` emits one value PER KEY per element, so a single accumulator
 * would silently count differently — the same non-equivalence `fuseValuesIsCount` refuses.
 */
/**
 * Is this step pair `values(k)` + a global terminal aggregate — the shape {@link
 * fusedValuesAggregate} replaces? `undefined` means "not this shape", and the ordinary dispatch
 * runs unchanged.
 *
 * ONE KEY ONLY. `values(j, k)` emits one value PER KEY per element, so a single accumulator
 * would silently aggregate differently — the same non-equivalence `fuseValuesIsCount` refuses.
 */
export const fusableValuesAggregate = (
  step: Step,
  next: Step | undefined,
): { readonly key: string; readonly kind: 'min' | 'max' | 'sum' | 'mean' } | undefined => {
  if (step.kind !== 'values' || step.keys.length !== 1 || next === undefined) {
    return undefined;
  }

  const { kind } = next;

  if (kind !== 'min' && kind !== 'max' && kind !== 'sum' && kind !== 'mean') {
    return undefined;
  }

  // These carry a SCOPE in this surface; per-traverser (`local`) aggregation has its own helpers
  // below, and a non-global scope is a different question.
  if ('scope' in next && next.scope !== undefined && next.scope !== 'global') {
    return undefined;
  }

  return { key: step.keys[0], kind };
};

/**
 * A residual that is ONE global aggregate, for the already-projected values a fused hop walk
 * produced — item 1857 for `min`/`max`, item 2408 for `sum`/`mean`.
 *
 * **`sum`/`mean` WERE REFUSED HERE FOR FIVE HUNDRED ITEMS, AND THE REASON IS NOW RETIRED
 * RATHER THAN FORGOTTEN.** This gate used to read: "those two are ORDER-SENSITIVE in the last ulp
 * of an f64 addition, and byte-identity with the Rust engine is a hard invariant here — a different
 * summation order is a different answer." Both halves were true as stated, and the second one no
 * longer is:
 *
 *   - **item 2401's OWNER RULING** gave float aggregates a PRECISION contract instead of a
 *     bit-identity one — `sum`/`avg` are accurate to within `n·ε·Σ|xᵢ|` and are NOT bit-identical
 *     across engines, because a left fold over a different walk order re-associates. So a
 *     re-association is no longer a different answer; it is the contract.
 *   - **item 2400's OWNER RULING** had already freed the premise it rested on, that the fused
 *     walk's visit order must match the pipeline's: walk order is implementation-dependent.
 *
 * **AND THE INVARIANT HELD ANYWAY, WHICH IS WHY THIS COSTS NOTHING TO TAKE.** Item 1918 built
 * this exact fusion, measured it against the RUST engine over the FFI on a reciprocal ramp — 12
 * shapes, **12/12 bit-identical**, with a control proving the fixture can see summation order — and
 * reverted it, because overturning a refusal two prior items had made deliberately was the owner's
 * call rather than its own. Item 2401 made that call. Do NOT re-pin that bit-identity as a test
 * invariant: it is a measured fact about today's walks, not the contract, and pinning it would
 * rebuild the lock in a new place.
 *
 * IT IS A DIFFERENT ENTRY POINT FROM {@link fusableValuesAggregate}, NOT A WIDENING, because the
 * inputs differ: that one sees a `values` step still in the plan and reads the property off each
 * element; here the fused walk has already extracted the values, so the fold takes them raw.
 */
export const fusableProjectedAggregate = (
  rest: readonly Step[],
): 'min' | 'max' | 'sum' | 'mean' | undefined => {
  if (rest.length !== 1) {
    return undefined;
  }

  const [step] = rest;
  const { kind } = step;

  if (kind !== 'min' && kind !== 'max' && kind !== 'sum' && kind !== 'mean') {
    return undefined;
  }

  // These carry a SCOPE in this surface; a non-global one is a different question, exactly as
  // `fusableValuesAggregate` records.
  if ('scope' in step && step.scope !== undefined && step.scope !== 'global') {
    return undefined;
  }

  return kind;
};

/**
 * Fold already-projected values to one `sum`/`mean` — item 2408, built and reverted at item 1918.
 *
 * THE SEMANTICS ARE `fusedValuesAggregate`'S NUMERIC ARM, deliberately mirrored line for line,
 * exactly as {@link foldProjectedMinMax} mirrors its non-numeric one: a `null` is SKIPPED (not
 * added as 0), `asNumber` THROWS on a non-number rather than coercing — TinkerPop raises — `mean`
 * divides by the count of NON-NULL values, and an input with no non-null value answers `null`
 * rather than nothing. Each of those five is a named mutant in `numfold-mutants-1918.mjs`.
 *
 * **IT TAKES ITEM 1919's EAGER DRAIN, AND I PREDICTED IT WOULD NOT — 1.58x on `sum`, 1.49x on
 * `mean`, measured only because the claim was written down and then checked.** The reasoning
 * against it was specific and wrong: item 1919 priced the drain at 2.09x on a STRING column but
 * only 1.15x on a numeric one, and a `sum` column is numeric BY CONSTRUCTION (`asNumber` throws
 * otherwise) — so a drain looked like an 800,000-slot allocation bought for ~15% on a reduce that
 * needs one accumulator.
 *
 * **WHAT REFUTED IT WAS THE TWIN'S OWN NUMBER IN THE SAME RUN.** After the fusion landed,
 * `values(k).min()` — which drains — sat at 65.51 ms against the bare walk's 62.18, while this
 * fold, iterating, sat at 97.77. Two folds over the same walk, one ON its floor and one 1.57x
 * above it, differing in exactly the drain. `numfold-drain-ab-2408.sh`, 3 order-alternated rounds:
 *
 * ```text
 *             ITER     DRAIN
 *   sum      99.48  ->  63.09    1.58x      <- and 1.03x over the 61.14 floor: ON it
 *   mean     94.07  ->  63.30    1.49x
 *   values   61.14      63.11    CONTROL, flat
 *   min      66.44      64.87    CONTROL, flat
 * ```
 *
 * AND THE ALLOCATION ARGUMENT WAS NOT WRONG, IT WAS OUTWEIGHED: the array is still built, and
 * the generator boundary it removes costs more than the 800,000 slots cost. That is item 1919's
 * finding — a value crossing a generator boundary is the per-element term, not the work done with
 * it — and the numeric column pays it too.
 *
 * THE DRAIN CANNOT CHANGE THE ANSWER even for an order-sensitive reduce: it yields the same
 * elements in the same order, so the left fold re-associates nothing. Order is why this fold needed
 * an owner ruling at all, and the drain is the one part of it that never did.
 */
export const foldProjectedNumeric = (values: HopWalk, kind: 'sum' | 'mean'): unknown[] => {
  let total = 0;
  let count = 0;
  let sawAny = false;
  let sawNonNull = false;

  // NAMED `drained` RATHER THAN `src`, which is the twin's name for the same thing, so that a
  // mutation anchor on this loop reaches ONE of the two folds. The first A/B here lost a run to a
  // line that occurred twice ([[ambiguous-anchor-strings]]).
  // A CURSOR FIRST (item 2900): the walk fills a reused buffer and this loop folds it, so the walk never
  // calls into this function (item 2899's warm-up window). Same values, same order.
  if (values.cursor !== undefined) {
    const next = values.cursor();
    const buf = cursorBuffer();

    for (let m = next(buf); m > 0; m = next(buf)) {
      sawAny = true;

      for (let i = 0; i < m; i += 1) {
        const v = buf[i];

        if (v == null) {
          continue;
        }

        sawNonNull = true;
        total += asNumber(v);
        count += 1;
      }
    }

    if (!sawNonNull) {
      return nothingToReduce(sawAny);
    }

    return [kind === 'sum' ? total : total / count];
  }

  const drained = values.drain === undefined ? values : values.drain();

  for (const v of drained) {
    sawAny = true;

    if (v == null) {
      continue;
    }

    sawNonNull = true;
    total += asNumber(v);
    count += 1;
  }

  if (!sawNonNull) {
    return nothingToReduce(sawAny);
  }

  return [kind === 'sum' ? total : total / count];
};

/**
 * Fold already-projected values to one `min`/`max`.
 *
 * THE SEMANTICS ARE `fusedValuesAggregate`'S NON-NUMERIC ARM, deliberately mirrored: a `null`
 * is skipped, the comparison is `compareTotal` (not `<`, so mixed types have a total order), an
 * input with only null values answers `null`, and an EMPTY input answers no row (owner ruling Q1, item 3727). The two are verified against
 * each other by test rather than by inspection — a near-twin that must stay identical is item
 * 1832's drift hazard, and here the tie-break is that BOTH are also checked against a plain
 * JavaScript reduce, which is outside the engine and cannot share a mistake with either.
 */
export const foldProjectedMinMax = (values: HopWalk, kind: 'min' | 'max'): unknown[] => {
  let best: unknown;
  let seen = false;
  // Any element at all, a null included: none is no row, only nulls `null` (owner ruling Q1, item 3727).
  let sawAny = false;

  /**
   * THE EAGER DRAIN WHEN THE WALK OFFERS ONE (item 1919) — **2.09x on a STRING key**, and the
   * reason it matters so much more there than for a number is worth keeping.
   *
   * `toArray` already prefers a walk's `drain` (item 1412) and `foldProjectedList` takes it for
   * `fold()` (item 1909); this fold iterated lazily, so every element crossed a GENERATOR boundary.
   * Item 1913 priced that frame at 1.6-2.0x on four shapes. Measured here at 200,000 vertices /
   * 1,000,000 edges:
   *
   * ```text
   *   values(s).min()   199.92 -> 95.50 ms   2.09x      <- its own floor, values(s), is 78.19
   *   values(k).min()    78.50 -> 68.50      1.15x      <- numeric, already near its 62 floor
   *   CONTROL values(s)  76.74 -> 78.19      flat
   * ```
   *
   * WHY THE STRING KEY PAYS 8x WHAT THE NUMERIC ONE DOES, which is the part that was not obvious:
   * it is NOT the comparison. `strcmp-ceiling-1919.mjs` priced all 800,000 string comparisons at
   * ~11 ms in a tight loop (and `compareCodePoints` at 13.5 ns a call), against a 123 ms gap. Both
   * profiles put >52% in the SAME frame — the CSR walk's lazy iterator — but it costs ~105 ns an
   * element for numbers and ~210 for strings. The fixture's `k` values are small integers, so they
   * yield as SMIs; a string yields a HEAP POINTER. Removing the generator removes that difference,
   * which is why the win tracks the VALUE TYPE rather than the comparator.
   *
   * AND THAT IS WHY THE COMPARATOR REDUCTION WAS **NOT** BUILT. `sort-key-specialize.ts`'s string
   * arm is real for `order()`, and the obvious move here was to reuse it — classifying as the fold
   * goes, which needs no O(n) pre-scan. Priced first: **4.98 ms** of the row on ASCII, and
   * **nothing at all** once 1 string in 1000 carries a surrogate. Do not re-attempt it for this
   * fold.
   *
   * ORDER WAS NEVER A QUESTION HERE, which is why this arm needed no decision while
   * `sum`/`mean` waited for one until item 2408: `min`/`max` over a total order are
   * order-INVARIANT, so draining cannot change the answer even in the last ulp. And item 2408
   * took the same drain for {@link foldProjectedNumeric}, where it is worth 1.58x/1.49x — the
   * drain is order-PRESERVING, so even an order-sensitive reduce can have it.
   */
  // A CURSOR FIRST (items 2893, 2900): the drain's eager loop without its array, at constant memory, and
  // the walk never calls into this fold. The same values in the same order, so ties resolve to the same
  // first-seen value. Nothing is built before the branch: item 2893 measured a closure built
  // unconditionally costing the sub-millisecond scan fallback ~25%.
  if (values.cursor !== undefined) {
    const next = values.cursor();
    const buf = cursorBuffer();

    for (let m = next(buf); m > 0; m = next(buf)) {
      sawAny = true;

      for (let i = 0; i < m; i += 1) {
        const v = buf[i];

        if (v == null) {
          continue;
        }

        if (!seen) {
          best = v;
          seen = true;
          continue;
        }

        assertMutuallyComparable(v, best);
        const c = compareTotal(v, best);

        if (kind === 'min' ? c < 0 : c > 0) {
          best = v;
        }
      }
    }

    return seen ? [best] : nothingToReduce(sawAny);
  }

  // THE FALLBACK KEEPS ITS INLINE BODY rather than calling `step`: the walks without a `cursor` (a scan,
  // one hop) are the sub-millisecond ones, where a call per element is a visible share.
  const src = values.drain === undefined ? values : values.drain();

  for (const v of src) {
    sawAny = true;

    if (v == null) {
      continue;
    }

    if (!seen) {
      best = v;
      seen = true;
      continue;
    }

    assertMutuallyComparable(v, best);
    const c = compareTotal(v, best);

    if (kind === 'min' ? c < 0 : c > 0) {
      best = v;
    }
  }

  return seen ? [best] : nothingToReduce(sawAny);
};

/**
 * Is the residual exactly a global `fold()`? (item 1909.)
 *
 * **A FOLD'S ELEMENT ORDER IS ITS ANSWER, which is why this needs an argument the `min`/`max`
 * arm does not.** Item 1857 folded those in place because they are ORDER-INVARIANT, and item 1630
 * sorted a residual `order()` in place because sorting DESTROYS the input order — neither cares what
 * the walk's visit order is. A `fold` preserves it, so fusing one is sound only if the fused walk's
 * order IS the pipeline's.
 *
 * IT IS, AND NOT BY ASSUMPTION: `toArray` already returns these walks' drained output directly,
 * and the differential fuzzer compares Gremlin results IN ORDER against the Rust engine. So any
 * walk whose order differed from the pipeline's would already be failing on the bare projection —
 * the order is the contract, not an accident of the fusion.
 *
 * `toList` IS NOT ADMITTED. It is a separate step kind in this AST and a terminal rather than a
 * barrier; widening to it would be a second question with its own emit semantics.
 */
export const fusableProjectedFold = (rest: readonly Step[]): boolean => {
  if (rest.length !== 1) {
    return false;
  }

  const [step] = rest;

  // NO SCOPE CHECK, AND A MUTANT IS WHY. `fusableProjectedAggregate` guards `min`/`max` against
  // a non-global scope because those steps carry one in this surface — `fold` does NOT: its AST
  // node is `{ kind: 'fold' }` with no scope field at all. A guard against it SURVIVED mutation,
  // which is what dead code looks like (item 1899 deleted one in the same position for the same
  // reason). If `fold` ever gains a scope, this is where it has to be refused.
  return step.kind === 'fold';
};

/**
 * Is the residual exactly `aggregate(k).cap(k)` or `store(k).cap(k)`? (item 1911.)
 *
 * **ITEM 1909 REFUSED THIS PAIR AND THE REASON IT GAVE DOES NOT HOLD AT THIS SCOPE.** That
 * entry said a side effect which "also PASSES THE STREAM THROUGH is a different emit contract from a
 * barrier that replaces it, and `aggregate` and `store` differ from each other on eagerness in
 * TinkerPop" — both true in general, and both UNOBSERVABLE here, which reading the two steps
 * settles:
 *
 *   - `aggregateStep` pushes every `t.value` into `ctx.sideEffects[key]` — an ARRAY, a bag, in walk
 *     order — and returns the stream. `capStep` then DRAINS the stream and yields one traverser
 *     holding that array. So the pair's answer IS `fold`'s list, element for element.
 *   - the PASS-THROUGH is unobservable because `cap` is the last step: there is nothing downstream
 *     to see the traversers it forwards.
 *   - EAGERNESS is unobservable for the same reason. `aggregate` buffers (`[...stream]`) so a
 *     downstream `limit(0)` cannot cancel the collection and `store` does not — but `cap` consumes
 *     the whole stream either way, so with `cap` terminal the two cannot be told apart. The
 *     distinction is real and is what the `rest.length === 2` bound preserves: anything AFTER `cap`
 *     declines, and so does anything between the side effect and it.
 *
 * THE KEYS MUST MATCH, and that is not a formality: `aggregate('a').cap('b')` yields side effect
 * `b`, which this plan never populated — an empty list, not the walk.
 *
 * AND NO OTHER STEP MAY REFERENCE A SIDE EFFECT, which the caller's `rest` bound gives for free
 * here: the fused rungs claim `V()` plus one hop, so a plan reaching this residual has exactly four
 * steps and the two in `rest` are the only ones that can touch `ctx`. A second `aggregate('x')`
 * earlier would make `cap` yield the CONCATENATION, and there is no room for one.
 */
/**
 * `aggregate(k).count()` / `store(k).count()` over a fused walk (item 2069).
 *
 * **ITEM 1909 REFUSED THE PASS-THROUGH FORM ON A CONTRACT ARGUMENT, AND THAT ARGUMENT DOES NOT
 * BIND UNDER `count`.** Its reason, quoted from `index.ts`: "a side effect that also PASSES THE
 * STREAM THROUGH is a different emit contract from a barrier that replaces it, and `aggregate` and
 * `store` differ from each other on eagerness in TinkerPop."
 *
 * **BOTH HALVES OF THAT ARE TRUE AND NEITHER IS OBSERVABLE HERE, because `count()` is a
 * NON-CANCELLING FULL CONSUMER.** The eagerness difference becomes visible only when something
 * downstream stops the stream early — `projected-fold.test.ts` pins exactly that shape, where
 * `aggregate(x).limit(0).cap(x)` yields 6 and `store(y).limit(0).cap(y)` yields 1. A `count` never
 * rejects a traverser, so eager and lazy collection reach the same bag and the same number.
 *
 * **THE BAG IS STILL POPULATED, IDENTICALLY.** `ast.ts` exposes `sideEffects` to expression
 * evaluation, so a bag is observable in general; this fusion is NOT licensed to skip it just because
 * this shape's query never reads it. Same contents, same order, same eagerness — only the traverser
 * per element goes.
 *
 * `cap` IS NOT ADMITTED HERE and `count` is not admitted by {@link fusableProjectedBagCap}: the
 * two arms are disjoint by their second step, so neither can shadow the other.
 */
/**
 * A BARE TRAILING `aggregate(k)` over a fused walk — the barrier with nothing after it (item 2070).
 *
 * **`store` IS DELIBERATELY NOT ADMITTED, AND THAT IS THE WHOLE CONTRACT.** Item 2069 could take
 * BOTH bag steps because `count()` consumes the stream entirely, so eager and lazy collection were
 * indistinguishable. Here the residual is the LAST step and the stream passes through to the caller,
 * who may stop early — `hop-values.ts`'s rule is that "`run` stays as lazy as it was for a caller
 * that `break`s out", and [[eager-tail-cache]] records what breaking that costs elsewhere (473x and
 * 3680x). So:
 *
 *   - `aggregate(k)` is a COLLECTING BARRIER: `side-effects.ts` already materializes the entire
 *     upstream at that point, precisely so a later `limit(0)` cannot cancel the collection. A drain
 *     IS that behaviour, so fusing it changes nothing observable.
 *   - `store(k)` is lazy by contract. A drain would fill the bag with elements an early-exiting
 *     caller must never have caused to be collected. **It stays on the generic path, measured at
 *     170.92 ms, and that is correct rather than unfinished.**
 *
 * Item 2070 measured the gap on the eager form: **47.14 ms for the fused walk alone against 165.64
 * with the barrier appended — 3.51x**, same 600,000 rows either way.
 */
export const fusableProjectedBarrier = (rest: readonly Step[]): boolean =>
  rest.length === 1 && (rest[0].kind === 'aggregate' || rest[0].kind === 'store');

/**
 * A bare trailing `store(k)`: the walk banked into the bag, LAZY for the caller — item 2112.
 *
 * **WHY `store` COULD NOT USE {@link barrierProjectedBag}, AND STILL CANNOT.** That returns the
 * DRAINED ARRAY, so every consumer gets an eager result — and `run` is the public lazy API, so a caller
 * that `break`s out would have caused elements to be collected it never pulled. `aggregate` is
 * exempt because it already materializes its upstream by contract; `store` does not.
 *
 * **THIS RESULT IS LAZY AS AN ITERATOR AND EAGER VIA `drain`**, which is both halves of item 1412's
 * rule: the breaking caller takes the iterator and bags only what it pulled; `toArray` takes `drain` and
 * bags everything, which is its definition.
 *
 * **ONE GENERATOR, PULLED BY BOTH PATHS — AND THAT IS THE WHOLE CORRECTNESS ARGUMENT.** Item 2098
 * built this with the iterator walking the source while `drain()` called the source's OWN `drain`, which
 * is TWO independent paths both pushing to the bag: an element reached by both is pushed twice and the
 * bag SILENTLY DOUBLES (demonstrated there, at 10 where 5 is correct). That item concluded a single-use
 * latch was needed. It is not: a generator cannot yield the same element twice, so pulling ONE of them
 * from both paths makes "exactly once" the generator's own guarantee rather than new state this code has
 * to maintain. No latch, no flag, no consumed-bit.
 *
 * IT DELIBERATELY DOES NOT USE `values.drain`. The fused walks' drains are `[...walk()]` — they call
 * the walk factory AGAIN and re-walk from scratch, which would re-bag everything the iterator already
 * pulled. Driving the iterator here is what keeps this independent of every walk's drain, so no walk
 * needs a new contract. That costs the drain its fast path, and the cost is measured: item 2111 priced
 * this arm at **1.50x over the generic path** (16.0 ns/row against 24.0), where a slice-backed drain
 * would have been 2.11x — the 2.1x item 2098 advertised was measured against a `values.slice()` drain
 * this engine does not have.
 */
export const barrierProjectedStore = (
  values: HopWalk,
  key: string,
  ctx: { readonly sideEffects: Map<string, unknown[]> },
): Iterable<unknown> & { drain: () => unknown[] } => {
  if (!ctx.sideEffects.has(key)) {
    ctx.sideEffects.set(key, []);
  }

  const bucket = ctx.sideEffects.get(key)!;
  const gen = values[Symbol.iterator]();

  return {
    [Symbol.iterator]: function* (): Generator<unknown> {
      for (let step = gen.next(); step.done !== true; step = gen.next()) {
        bucket.push(step.value);

        yield step.value;
      }
    },
    drain: (): unknown[] => {
      const rows: unknown[] = [];

      for (let step = gen.next(); step.done !== true; step = gen.next()) {
        bucket.push(step.value);
        rows.push(step.value);
      }

      return rows;
    },
  };
};

/**
 * The drained walk pushed into the bag and PASSED THROUGH (item 2070).
 *
 * IT RETURNS THE DRAINED ARRAY, NOT A COUNT — the barrier passes its stream on, which is what
 * makes this different from {@link countProjectedBag}. The bag is filled FIRST, in walk order, so the
 * result is answer-identical to the generic path and not merely equal in length.
 */
export const barrierProjectedBag = (
  values: HopWalk,
  key: string,
  ctx: { readonly sideEffects: Map<string, unknown[]> },
): unknown[] => {
  const drained = values.drain === undefined ? [...values] : values.drain();

  if (!ctx.sideEffects.has(key)) {
    ctx.sideEffects.set(key, []);
  }

  const bucket = ctx.sideEffects.get(key)!;

  for (const value of drained) {
    bucket.push(value);
  }

  return drained;
};

export const fusableProjectedBagCount = (rest: readonly Step[]): boolean => {
  if (rest.length !== 2) {
    return false;
  }

  const [bag, counted] = rest;

  if (bag.kind !== 'aggregate' && bag.kind !== 'store') {
    return false;
  }

  /*
   * A GLOBAL `count()` ONLY. `count(local)` counts WITHIN each element rather than the stream, so
   * it is a different question and must not reach a drain of the whole walk.
   */
  return counted.kind === 'count' && !('scope' in counted && counted.scope === 'local');
};

/**
 * The drained walk pushed into the side-effect bag, answered as its LENGTH (item 2069).
 *
 * THE BAG IS FILLED BEFORE THE COUNT IS RETURNED, in walk order, which is what makes this
 * answer-identical to the generic path rather than merely equal in the number.
 */
export const countProjectedBag = (
  values: HopWalk,
  key: string,
  ctx: { readonly sideEffects: Map<string, unknown[]> },
): unknown[] => {
  // A CURSOR FIRST (items 2894, 2900): values go straight into the bag, so they are held once rather than
  // twice (the drained array AND the bag) — 56 -> ~22 MiB for 3.2M values. Same values, same order, so
  // the bag is identical. The count is THIS run's, not the bucket's length.
  if (values.cursor !== undefined) {
    if (!ctx.sideEffects.has(key)) {
      ctx.sideEffects.set(key, []);
    }

    const into = ctx.sideEffects.get(key)!;
    const next = values.cursor();
    const buf = cursorBuffer();
    let pushed = 0;

    for (let m = next(buf); m > 0; m = next(buf)) {
      for (let i = 0; i < m; i += 1) {
        into.push(buf[i]);
      }

      pushed += m;
    }

    return [pushed];
  }

  const drained = values.drain === undefined ? [...values] : values.drain();

  if (!ctx.sideEffects.has(key)) {
    ctx.sideEffects.set(key, []);
  }

  const bucket = ctx.sideEffects.get(key)!;

  for (const value of drained) {
    bucket.push(value);
  }

  return [drained.length];
};

export const fusableProjectedBagCap = (rest: readonly Step[]): boolean => {
  if (rest.length !== 2) {
    return false;
  }

  const [bag, capped] = rest;

  if (bag.kind !== 'aggregate' && bag.kind !== 'store') {
    return false;
  }

  // `subgraph` ALSO WRITES A KEY `capStep` READS FIRST (`ctx.subgraphs`), and it is deliberately
  // not admitted above: its value is a GRAPH, not a bag of the walk's elements.
  return capped.kind === 'cap' && capped.key === bag.key;
};

/**
 * The already-projected values as ONE list-shaped row.
 *
 * **THE DRAIN IS THE WHOLE POINT, not a micro-optimization.** The generic `foldStep` wraps every
 * element in a traverser and pulls them through the generator chain: at 200,000 vertices /
 * 1,000,000 edges `V().out(E)` materializes in **4.48 ms** via the walk's drain and **99.47** when a
 * `fold()` follows it, and `V().out(E).values(k)` goes **42.99 -> 137.77** the same way. Both deltas
 * are ~95 ms over 800,000 elements — the cost of ITERATING a walk that can be DRAINED (item 1412),
 * not of accumulating a list.
 */
/**
 * A RESIDUAL THAT IS ONLY A GLOBAL `count()` (item 2020).
 *
 * **COUNTING COST 2.1x MATERIALIZING, which is the wrong way round and is what nominated this.**
 * On the Gremlin screen at 50,000 vertices, one shape per process:
 *
 * ```text
 *     V().outE(E).has(w, gt 3).inV()           5.31 ms   <- builds 85,713 ROWS
 *     V().outE(E).has(w, gt 3).inV().count()  11.20      <- builds ONE number
 *     V().outE(E).has(w, gt 3).count()        11.05
 * ```
 *
 * **THE CAUSE IS THAT `count` LEFT THE RESIDUAL NON-EMPTY AND NO FUSED CASE CLAIMED IT.** A walk
 * whose `rest` is empty is returned whole and `toArray` reads its `drain` (item 1412); a walk with a
 * residual goes to the generic route, which wraps every element in a traverser for `countStep`. Item
 * 1956 made `count` RIDE this rung rather than decline the plan — "it is not consumed, deliberately"
 * — and that was the right call, but it left the reduce on the slow route. `min`/`max` (item 1908),
 * `fold` (1909), `aggregate().cap()` (1911) and `order()` (1630) each got a fused case; `count`,
 * the cheapest reduce of all, did not.
 *
 * Item 1909 priced that iteration directly: ~95 ms per 800,000 elements (~119 ns each) against a
 * drained 4.48 ms, with 73% of the profile in `generatorResume` and the adjacency generator.
 *
 * `count` CARRIES A SCOPE, UNLIKE `fold` — `{ kind: 'count'; scope?: 'global' | 'local' }`. A
 * LOCAL count counts each traverser's own iterable value rather than the stream, which is a
 * different question, so it is refused here exactly as `fusableProjectedAggregate` refuses it for
 * `min`/`max`. (`fusableProjectedFold` has no such guard and says why: `fold`'s node has no scope
 * field, and a guard against it SURVIVED mutation.)
 */
export const fusableProjectedCount = (rest: readonly Step[]): boolean => {
  if (rest.length !== 1) {
    return false;
  }

  const [step] = rest;

  if (step.kind !== 'count') {
    return false;
  }

  return !('scope' in step) || step.scope === undefined || step.scope === 'global';
};

/** A global `count()` after a plain `dedupe()` — no `labels`, no `by`, which change what it keys on. */
export const fusableProjectedDedupeCount = (rest: readonly Step[]): boolean => {
  if (rest.length !== 2) {
    return false;
  }

  const [dedupe, counted] = rest;

  if (
    dedupe.kind !== 'dedupe' ||
    (dedupe.labels?.length ?? 0) > 0 ||
    (dedupe.bys?.length ?? 0) > 0
  ) {
    return false;
  }

  return counted.kind === 'count' && !('scope' in counted && counted.scope === 'local');
};

/**
 * `… values(k).dedupe().count()` over a projected walk, without a traverser per value (item 2895).
 *
 * THE DISTINCTNESS TEST IS `valueDedupeFilter`, the one the generic `dedupe` step uses, over THE SAME
 * VALUES the generic path would wrap in traversers (`projected.values`), so composite, temporal and
 * null/undefined keys answer exactly as unfused. Item 2169 fused the scan form; a hop chain fell to the
 * generator pipeline: 3.2M values through `startTraverser`, `filterTraverser` and `countStep`. A `cursor`
 * (item 2900) when the walk offers it, so the walk never calls into this fold.
 */
export const dedupeCountProjectedWalk = (values: HopWalk): unknown[] => {
  const keep = valueDedupeFilter();
  let n = 0;

  if (values.cursor !== undefined) {
    const next = values.cursor();
    const buf = cursorBuffer();

    for (let m = next(buf); m > 0; m = next(buf)) {
      for (let i = 0; i < m; i += 1) {
        if (keep(buf[i])) {
          n += 1;
        }
      }
    }

    return [n];
  }

  for (const v of values) {
    if (keep(v)) {
      n += 1;
    }
  }

  return [n];
};

/** A lone plain `dedupe()` — no `labels`, no `by` — as the projected walk's whole residual. */
export const fusableProjectedDedupe = (rest: readonly Step[]): boolean => {
  if (rest.length !== 1) {
    return false;
  }

  const [dedupe] = rest;

  return (
    dedupe.kind === 'dedupe' &&
    (dedupe.labels?.length ?? 0) === 0 &&
    (dedupe.bys?.length ?? 0) === 0
  );
};

/**
 * `… values(k).dedupe()` over a projected walk: the distinct values in FIRST-SEEN order, which is the
 * order the generic `dedupe` step emits them in, keyed by the same `valueDedupeFilter` (item 2901; item
 * 2895 is its `count()` twin). Built in item 2899 and HELD there until item 2900's cursors, because as a
 * fifth per-value sink it lengthened the mixed-process warm-up that item found.
 */
export const dedupeProjectedWalk = (values: HopWalk): unknown[] => {
  const keep = valueDedupeFilter();
  const out: unknown[] = [];

  if (values.cursor !== undefined) {
    const next = values.cursor();
    const buf = cursorBuffer();

    for (let m = next(buf); m > 0; m = next(buf)) {
      for (let i = 0; i < m; i += 1) {
        const v = buf[i];

        if (keep(v)) {
          out.push(v);
        }
      }
    }

    return out;
  }

  for (const v of values) {
    if (keep(v)) {
      out.push(v);
    }
  }

  return out;
};

/** A lone GLOBAL `tail(n)` as the projected walk's whole residual (item 2903). */
export const fusableProjectedTail = (rest: readonly Step[]): number | undefined => {
  if (rest.length !== 1) {
    return undefined;
  }

  const [step] = rest;

  return step.kind === 'tail' && step.scope !== 'local' ? step.n : undefined;
};

/**
 * The last `n` values of a projected walk, in walk order — `tailTraversers`' ring buffer over the
 * walk's cursor instead of 3.2M traversers (item 2903). For `n < 1` the walk is still run to its end,
 * as the generic step drains its stream.
 */
export const tailProjectedWalk = (values: HopWalk, n: number): unknown[] => {
  const ring: unknown[] = Array.from({ length: Math.max(n, 0) });
  let seen = 0;

  if (values.cursor === undefined) {
    for (const v of values) {
      if (n >= 1) {
        ring[seen % n] = v;
      }

      seen += 1;
    }
  } else {
    const next = values.cursor();
    const buf = cursorBuffer();

    for (let m = next(buf); m > 0; m = next(buf)) {
      if (n >= 1) {
        for (let i = 0; i < m; i += 1) {
          ring[(seen + i) % n] = buf[i];
        }
      }

      seen += m;
    }
  }

  if (n < 1) {
    return [];
  }

  const kept = seen < n ? seen : n;
  const start = seen < n ? 0 : seen % n;
  const out: unknown[] = [];

  for (let i = 0; i < kept; i += 1) {
    out.push(ring[(start + i) % n]);
  }

  return out;
};

/**
 * A projected walk FILTERED by `is(pred)` (item 2905): the same values in the same order, minus those the
 * predicate rejects, so every fused residual can sit behind an `is`. The generic step is
 * `filterTraverser(stream, (t) => matches(step.pred, t.value))`, and `matches` cannot throw (item 930),
 * so filtering ahead of the fold changes no answer and no fault.
 *
 * The cursor pulls the inner walk's chunks into its own buffer and compacts survivors into the caller's,
 * so the inner walk still never calls consumer code (item 2900).
 */
export const filteredProjectedWalk = (values: HopWalk, pred: Predicate): HopWalk => {
  const keep = specializePredicate(pred) ?? ((v: unknown): boolean => matches(pred, v));
  const inner = values.cursor;
  const cursor =
    inner === undefined
      ? undefined
      : (): ((buf: unknown[]) => number) => {
          const next = inner();
          const tmp = cursorBuffer();
          let m = 0;
          let i = 0;

          return (buf: unknown[]): number => {
            const cap = buf.length;
            let k = 0;

            for (;;) {
              if (i >= m) {
                m = next(tmp);
                i = 0;

                if (m === 0) {
                  return k;
                }
              }

              while (i < m && k < cap) {
                const v = tmp[i];

                i += 1;

                if (keep(v)) {
                  buf[k] = v;
                  k += 1;
                }
              }

              if (k === cap) {
                return k;
              }
            }
          };
        };

  return {
    *[Symbol.iterator]() {
      for (const v of values) {
        if (keep(v)) {
          yield v;
        }
      }
    },
    // NOT a method using `this`: callers destructure `drain` off the walk (`const { drain } = values`),
    // which leaves `this` undefined. The first version did, and threw on the bare `is(pred)` rows.
    drain: (): unknown[] => {
      if (cursor !== undefined) {
        return drainCursor(cursor());
      }

      const out: unknown[] = [];

      for (const v of values) {
        if (keep(v)) {
          out.push(v);
        }
      }

      return out;
    },
    cursor,
  };
};

/** Count without a traverser: the drained array's length, or one counting pass. */
const countIterable = (it: Iterable<unknown>): number => {
  let n = 0;

  for (const _ of it) {
    void _;

    n += 1;
  }

  return n;
};

/**
 * THE DRAIN IS PREFERRED, and for this family that is two wins rather than one: it skips the
 * traverser wrapping AND it is where item 2016's flat edge array lives, so an edge-filtered count
 * now takes the same linear pass its projecting sibling does. A walk without a `drain` is counted in
 * one pass rather than materialized — `[...values].length` would allocate an array to throw away.
 *
 * RETURNS A ONE-ELEMENT ARRAY, which is Gremlin's contract for a reducing terminal and what
 * `foldProjectedList` returns for its own.
 */
export const countProjectedWalk = (values: HopWalk): unknown[] => {
  /*
   * **THREE ARMS, AND THE ORDER IS MEASURED, NOT STYLISTIC (item 2062).** An A/B over the only
   * three rows that reach this function — found by census, not assumed — split in OPPOSITE
   * directions: `countIterable` was 1.15x FASTER on the scan-where row and 2.99x/3.57x SLOWER on the
   * two edge rows. So neither of the original arms may be preferred globally, and `count` exists for
   * walks that can do better than both with a tight loop.
   */
  if (values.count !== undefined) {
    return [values.count()];
  }

  return [values.drain === undefined ? countIterable(values) : values.drain().length];
};

export const foldProjectedList = (values: HopWalk): unknown[] => [
  values.drain === undefined ? [...values] : values.drain(),
];

/** What `normalizeBys` supplies for a bare `order()`; shared so the fusion allocates none. */
const IDENTITY_BY: By = { kind: 'identity' };

export const fusedValuesAggregate = function* (
  stream: Iterable<Traverser<unknown>>,
  key: string,
  kind: 'min' | 'max' | 'sum' | 'mean',
): Iterable<Traverser<unknown>> {
  const numeric = kind === 'sum' || kind === 'mean';
  let best: unknown;
  let sum = 0;
  let count = 0;
  let sawAny = false;
  let sawNonNull = false;

  for (const t of stream) {
    const el = t.value;

    // `isElement` rather than two `isVertex`/`isEdge` calls: the pair's guard accepts either, and
    // the ceiling ladder measured the guard as free, so this is for brevity and not for speed.
    if (!isElement(el)) {
      continue;
    }

    const props = el.properties;

    // LOAD-BEARING SINCE ITEM 3726 (owner ruling Q1). `values(k)` emits NOTHING for a missing key and a NULL for a
    // present null, and these four terminals now tell the two apart: over no element they emit no row, over only
    // nulls they emit `null`. This guard was kept for eleven hundred items as "one relaxation away from a wrong
    // answer" (item 1483's standard), when it was redundant; it is what makes the answer right now.
    if (!(key in props)) {
      continue;
    }

    sawAny = true;
    const v = props[key];

    if (v == null) {
      continue;
    }

    if (numeric) {
      sawNonNull = true;
      sum += asNumber(v);
      count += 1;
      continue;
    }

    if (!sawNonNull) {
      best = v;
      sawNonNull = true;
      continue;
    }

    assertMutuallyComparable(v, best);
    const c = compareTotal(v, best);

    if (kind === 'min' ? c < 0 : c > 0) {
      best = v;
    }
  }

  if (!sawNonNull) {
    if (sawAny) {
      yield startTraverser(null);
    }

    return;
  }

  if (kind === 'sum') {
    yield startTraverser(sum);
  } else if (kind === 'mean') {
    yield startTraverser(sum / count);
  } else {
    yield startTraverser(best);
  }
};

/**
 * `values(k)` fused with a CAPPED `order()` — the top-k over a property stream, read straight off
 * the elements (item 1591).
 *
 * Item 1586 fused `values(k)` with the reducing terminals; `order()` was left out because its
 * terminal is not a reduce. But `fuseOrderTake` (item 1574) folds a following `take(n)` into the
 * order as a `cap`, so a capped order IS bounded and can be driven the same way.
 *
 * WHY, and it is the fast side that named the target (item 1590's method). GQL answers
 * `RETURN n.k ORDER BY k LIMIT 10` in 0.935 ms against Gremlin's 3.479 — the biggest ABSOLUTE
 * cross-surface gap left. Profiling the SLOW side then showed where its time goes, and it is not
 * the sort: `streamTopByBys` is 23.2% while the generator chain feeding it is **48.6%**
 * (`projectValues` 21.6%, `sourceFromIds` 12.8%, `extend` 4.8%, `get properties` 3.7%, `isElement`
 * 3.5%, `startTraverser` 2.7%). GQL's route reads properties in a scan with no traverser at all and
 * rejects most values in O(1) against its heap root (`boundedTopKeyed` / `beatsRoot`).
 *
 * So this removes one generator boundary and the per-element traverser, and reuses
 * `streamTopByBys` rather than re-deriving a heap — it is generic over its item type, so raw
 * VALUES go through it with an identity projection. Re-implementing the heap to shave the per-entry
 * key array would duplicate ~100 lines of tie-breaking and bounds logic, which is where a top-k
 * goes wrong silently.
 *
 * Semantics are the pair's, not a new set: `values(k)` contributes one value per element that HAS
 * the key (a missing key emits nothing, a present null emits a null), and the order is
 * `compareTotal`'s total order via the identity `by` that `normalizeBys` already supplies for a
 * bare `order()` — so nulls sort FIRST, as Gremlin's comparator documents.
 */
export const fusedValuesTopK = function* (
  stream: Iterable<Traverser<unknown>>,
  key: string,
  opts: { readonly desc: boolean; readonly cap: number },
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  /**
   * A generator, NOT an array: the whole point of a capped order is that the stream is never
   * materialised, which item 1576 established for this shape.
   *
   * **ITS 54% IS ATTRIBUTION, NOT COST — PROVED BY DELETING IT (item 1809).** This frame
   * profiles at **54.0% of `hopordercap`**, which reads as one generator resume per element for a
   * property read. Removing the layer entirely — hand `streamTopByBys` the TRAVERSER stream with
   * this read as its `project`, which it already applies per item — measured **1.014x on the
   * target**, with `hopvaluesn` 0.874x and the `hopcount3` CONTROL 1.099x in the change's favour.
   * A flat target while unrelated rows move 10-13% in both directions is noise, not a win.
   *
   * So the 54% is the heap ingest (`bys.map`, two `.some` closures and an `Entry` per item inside
   * `streamTopByBys`) charged to the enclosing generator frame — [[frame-attribution-trap]] again,
   * and this time the deletion test is on the record. The reachable target here is that per-item
   * allocation in `streamTopByBys`, NOT this generator.
   */
  const values = function* (): Iterable<unknown> {
    for (const t of stream) {
      const el = t.value;

      // THIS GUARD IS UNREACHABLE TODAY, and it stays. Mutation says so rather than reading:
      // removing it SURVIVED, because `assertFrontierTypes` rejects `values()` on a non-element
      // frontier at PLAN time — `inject(5).values('k')` raises "values() reads from a graph
      // element, but the frontier is a projected…" before any of this runs. So the guard defends
      // against a shape a static check already prevents.
      //
      // It is kept because the static check is a SEPARATE mechanism that could narrow, and without
      // the guard this reads `.properties` off a number and throws from deep in a generator rather
      // than at the surface. `fusedValuesAggregate` above has the same guard for the same reason.
      // The parse-time-vs-runtime confusion is worth naming explicitly: a test of this guard would
      // pass because of the frontier check and not because of the guard, which is exactly how item
      // 1576 shipped a test that covered nothing.
      if (!isElement(el)) {
        continue;
      }

      const props = el.properties;

      if (key in props) {
        yield props[key];
      }
    }
  };

  for (const v of streamTopByKey(values(), (x) => x, IDENTITY_BY, opts, graph, ctx)) {
    yield startTraverser(v, false);
  }
};

/**
 * Is this pair `values(k)` + a capped global `order()` — the shape {@link fusedValuesTopK}
 * replaces? `undefined` means "not this shape".
 *
 * A CAP IS REQUIRED. An uncapped `order()` sorts the whole stream, so there is nothing to bound
 * and the fusion would have to materialise — exactly what it is meant to avoid. The cap arrives
 * from `fuseOrderTake`, which runs earlier in `effectivePlan`, so this pass sees it already folded.
 */
export const fusableValuesTopK = (
  step: Step,
  next: Step | undefined,
): { readonly key: string; readonly desc: boolean; readonly cap: number } | undefined => {
  if (step.kind !== 'values' || step.keys.length !== 1 || next?.kind !== 'order') {
    return undefined;
  }

  // A `key` is the legacy single-key form, which projects a sort key off each item — a different
  // question. `local` sorts within each value rather than across the stream. And no cap means
  // nothing to bound.
  if (next.cap === undefined || next.scope === 'local' || next.key !== undefined) {
    return undefined;
  }

  // `bys` IS ADMITTED WHEN IT IS EXACTLY ONE IDENTITY BY, and finding that out is why this
  // reads the way it does. `order()` bare arrives with no `bys` at all, but the natural DESCENDING
  // spelling — `order().by(Order.desc)` — arrives as `bys: [{kind:'identity', direction:'desc'}]`.
  // The first version of this gate refused any `bys`, which made the `desc` parameter below DEAD
  // CODE: the descending form silently took the unfused path, and the tests covering it passed
  // through that path while appearing to exercise this one.
  //
  // An identity by with a direction still means "sort by the value itself", which is this shape. A
  // by of any other kind projects a different sort key and declines.
  const desc = identityOrderDesc(next);

  if (desc === undefined) {
    return undefined;
  }

  return { key: step.keys[0], desc, cap: next.cap };
};

/**
 * Does this `order` sort by the VALUE ITSELF, and in which direction? `undefined` means it does
 * not — a `by` of any other kind projects a different sort key, which is a different question.
 *
 * SHARED BY TWO GATES ON PURPOSE. Item 1591's first version of this logic refused any `bys` at
 * all, which made its own `desc` parameter DEAD CODE: `order().by(Order.desc)` arrives as
 * `bys: [{kind:'identity', direction:'desc'}]`, not as `desc: true`, so the descending spelling
 * silently took the unfused path while the tests covering it appeared to exercise the fused one.
 * One copy means item 1630's gate cannot repeat that independently.
 */
const identityOrderDesc = (next: Extract<Step, { kind: 'order' }>): boolean | undefined => {
  const { bys } = next;

  if (bys === undefined) {
    return next.desc ?? false;
  }

  if (bys.length !== 1 || bys[0].kind !== 'identity') {
    return undefined;
  }

  const dir = bys[0].direction;

  return dir === undefined ? (next.desc ?? false) : dir === 'desc';
};

/**
 * Is a FUSED hop walk's residual nothing but a global `order()` over the values it already
 * produced? `undefined` means "not this shape" (item 1630).
 *
 * WHY THIS EXISTS WHEN ITEM 1394 CLOSED THE ROW. That item priced the three candidates item 879
 * left open — `evalBy` plus `project` at 0.1% (refuted), the comparator at ~4.3%, `[...stream]` at
 * ~5% — and concluded nothing was open. The accounting was right and none of it is re-attempted
 * here. What changed is the MECHANISM: item 1586 built the values fusion and item 1591 extended it
 * to a CAPPED `order()`, leaving the uncapped one explicitly flat. `hopValuesShortcut` consumes
 * `[V, hop, values]` and hands back `rest = [order]`, so `run` wrapped a million raw values into
 * traversers one at a time, `orderStep` spread them back into an array, and `sortByBys` allocated a
 * `{item, key}` wrapper per element and ran three more passes over it — when the walk already
 * produces exactly the array the sort wants.
 *
 * Priced BEFORE building (`order-values-floor.ts`, 200,000 vertices / 1M edges, min of 7):
 *
 * ```text
 *    engine hop+values+ORDER        471.56 ms      <- the target
 *    HAND  walk + sort              146.27         <- the floor: 3.22x
 *    HAND  walk + WRAPPED sort      195.15         <- so the wrapper is 48.9 of the 325 ms gap
 *    engine hop+values (fused)       96.81         <- the same walk with rest EMPTY
 *    engine hop+values+order+LIMIT  272.00 for TEN ROWS  <- the capped spelling is in the same hole
 * ```
 *
 * THE WALK MUST BE IN VALUE MODE — and that gate is CONSERVATIVE, not load-bearing, which I
 * found out by writing a test that passed for the wrong reason. `hopValuesShortcut` also serves a
 * bare hop (`pick` = the far vertex) and `id()`, and `order()` over graph ELEMENTS throws by
 * contract. I expected `sortByBys`' element pass to be what raises, which would make this the one
 * correctness question in the change. It is not: `assertFrontierTypes` raises at PLAN-CHECK time,
 * before any route is chosen, so an element walk never reaches a sort by either path. `id()` mode
 * sorts strings, which a raw sort would also get right. So removing this check is ANSWER-EQUIVALENT
 * through the public API — and the mutant is still CAUGHT, by this gate's own unit test asserting it
 * declines an `id` last-consumed step. That is the remedy for the whole answer-equivalent route
 * class: test the gate as a pure function, because no differential test can fail on it.
 *
 * It stays, for the reason `fusedValuesTopK`'s unreachable guard above states: the static check is a
 * SEPARATE mechanism that could narrow, and the cost is one `kind` comparison per plan.
 *
 * Reading the last CONSUMED step rather than adding a field to the shortcut's return type keeps the
 * gate uniform across all three producers (`hopValuesShortcut`, `startFilteredHopValues`,
 * `hopChainValuesShortcut`) without widening three signatures.
 */
export const fusableProjectedOrder = (
  rest: readonly Step[],
  consumedLast: Step | undefined,
): { readonly desc: boolean } | undefined => {
  if (rest.length !== 1) {
    return undefined;
  }

  const [next] = rest;

  // `local` sorts within each value rather than across the stream, and a legacy `key` projects a
  // sort key off each item — both different shapes.
  if (next.kind !== 'order' || next.scope === 'local' || next.key !== undefined) {
    return undefined;
  }

  // A CAP DECLINES, AND THAT IS MEASURED RATHER THAN ASSUMED. `fuseOrderTake` folds a trailing
  // `take(n)` into the order as a `cap`, and `orderStep` already takes a streaming top-k for it.
  // The first version of this gate admitted the cap and drove `streamTopByBys` from here, which
  // measured **FLAT** — `hopordercap` 2988.4 / 3335.4 / 2942.1 ms PRE against 3035.2 / 2977.6 /
  // 2988.6 POST — because what this change removes is the MATERIALIZATION, and a capped order never
  // materialized. So the capped spelling keeps item 1591's path and this branch is gone rather than
  // kept as an unmeasured route.
  if (next.cap !== undefined) {
    return undefined;
  }

  // VALUE MODE ONLY. See the note above: the other two walk modes emit elements (or ids), and an
  // element stream must reach `sortByBys` so it can throw.
  if (consumedLast?.kind !== 'values' || consumedLast.keys.length !== 1) {
    return undefined;
  }

  const desc = identityOrderDesc(next);

  return desc === undefined ? undefined : { desc };
};

/**
 * Sort a fused walk's raw values, taking the walk's EAGER arm (item 1630).
 *
 * `order()` is a boundary step — nothing can be emitted before the whole stream is seen — so
 * draining eagerly is the same answer by a cheaper route rather than a change in behaviour, which
 * is item 1412's argument for `toArray`. Construction still does no work (`order-step-laziness`
 * pins that contract), because the iterator is a generator.
 *
 * A CAPPED order never reaches here — see the gate, where that declines on a measured flat result.
 */
/**
 * `… values(k).order().limit(n)` — the planner folds the `limit` into `order{cap}` — over a projected walk
 * (item 2902). `fusableProjectedOrder` refuses a capped order, so this shape fell to the generic step:
 * 3.2M traversers at three hops for five rows (102.5 ms).
 */
export const fusableProjectedTopK = (
  rest: readonly Step[],
  consumedLast: Step | undefined,
):
  | {
      readonly desc: boolean;
      readonly cap: number;
      readonly skip?: number;
      // Item 3682: one bare reducer after the page, folded by the generic step over the page alone.
      readonly tail?: Step;
    }
  | undefined => {
  // `[order{cap}]` or, as the planner actually emits it, `[order{cap}, take{n}]`: the `limit` is kept as
  // a global `take` after the cap is folded in. Item 2970: or `[order{cap}, range(a, b)]`, the top `b` less the
  // first `a`. A local take or range, or anything else, declines.
  const [next, after, reducer] = rest;
  // Item 3682: `….order().range(a, b)|limit(n).sum|mean|min|max|count()` (census BI12) pages first, then reduces. BARE
  // means no key but `kind` holds a value: a normalized step carries `scope: undefined`, which `Object.keys` counts.
  const tail =
    rest.length === 3 &&
    PAGE_REDUCERS.has(reducer.kind) &&
    Object.entries(reducer).every(([k, v]) => k === 'kind' || v === undefined)
      ? reducer
      : undefined;
  const isRange =
    after?.kind === 'range' &&
    after.scope !== 'local' &&
    after.start >= 0 &&
    after.end >= after.start;

  if (
    (rest.length > 2 && tail === undefined) ||
    (rest.length >= 2 && !isRange && (after.kind !== 'take' || after.scope === 'local'))
  ) {
    return undefined;
  }

  if (
    next?.kind !== 'order' ||
    next.scope === 'local' ||
    next.key !== undefined ||
    next.cap === undefined
  ) {
    return undefined;
  }

  if (consumedLast?.kind !== 'values' || consumedLast.keys.length !== 1) {
    return undefined;
  }

  const desc = identityOrderDesc(next);

  if (desc === undefined) {
    return undefined;
  }

  // The trailing `take` can only shorten the capped order's output, never lengthen it.
  if (after?.kind === 'range' && isRange) {
    return {
      desc,
      cap: Math.min(next.cap, after.end),
      skip: after.start,
      ...(tail === undefined ? {} : { tail }),
    };
  }

  const cap = after?.kind === 'take' ? Math.min(next.cap, after.n) : next.cap;

  return tail === undefined ? { desc, cap } : { desc, cap, tail };
};

const PAGE_REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max', 'count']);

/**
 * `… values(k).order().tail(n)` over a projected walk (item 2914): an UNCAPPED identity `order` then a global
 * `tail(n)`. The generic path sorts every value (stably) and keeps the last `n` — the `n` GREATEST under the
 * order, where among equal keys the LATER arrival sorts later and so is the one kept. Returned as the
 * flipped direction for `topKProjectedWalk` with `lateTies`, whose output is then reversed.
 */
export const fusableProjectedOrderTail = (
  rest: readonly Step[],
  consumedLast: Step | undefined,
): { readonly desc: boolean; readonly cap: number } | undefined => {
  if (rest.length !== 2) {
    return undefined;
  }

  const [ord, tl] = rest;

  if (
    ord.kind !== 'order' ||
    ord.scope === 'local' ||
    ord.key !== undefined ||
    ord.cap !== undefined ||
    tl.kind !== 'tail' ||
    tl.scope === 'local'
  ) {
    return undefined;
  }

  if (consumedLast?.kind !== 'values' || consumedLast.keys.length !== 1) {
    return undefined;
  }

  const desc = identityOrderDesc(ord);

  return desc === undefined ? undefined : { desc: !desc, cap: Math.max(tl.n, 0) };
};

/**
 * The top `cap` values of a projected walk under an IDENTITY order, read from its `cursor` (item 2900).
 *
 * THE SAME HEAP AS `streamTopByKey`, specialized to a key that IS the value: entries order by
 * `compareTotal` (negated for `desc`) and then by ARRIVAL, so ties keep walk order exactly as the
 * generic capped `order` does, and an element value raises the same error. An identity key reads no
 * graph, which is why this needs neither `graph` nor `ctx` and every residual call site can reach it.
 */
export const topKProjectedWalk = (
  values: HopWalk,
  opts: { readonly desc: boolean; readonly cap: number; readonly lateTies?: boolean },
): unknown[] => {
  const { desc, cap } = opts;
  // `lateTies` (item 2914): among EQUAL keys the LATER arrival ranks first — what `order().tail(n)` keeps.
  const late = opts.lateTies === true;
  const sign = desc ? -1 : 1;

  type Entry = { key: unknown; at: number };

  const heap: Entry[] = [];
  const cmp = (a: Entry, b: Entry): number => {
    const c = compareTotal(a.key, b.key) * sign;

    if (c !== 0) {
      return c;
    }

    return late ? b.at - a.at : a.at - b.at;
  };
  const up = (from: number): void => {
    let i = from;

    while (i > 0) {
      const parent = (i - 1) >> 1;

      if (cmp(heap[i], heap[parent]) <= 0) {
        break;
      }

      const t = heap[i];

      heap[i] = heap[parent];
      heap[parent] = t;
      i = parent;
    }
  };
  const down = (): void => {
    let i = 0;

    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let big = i;

      if (l < heap.length && cmp(heap[l], heap[big]) > 0) {
        big = l;
      }

      if (r < heap.length && cmp(heap[r], heap[big]) > 0) {
        big = r;
      }

      if (big === i) {
        break;
      }

      const t = heap[i];

      heap[i] = heap[big];
      heap[big] = t;
      i = big;
    }
  };

  let sawElement = false;
  let at = 0;
  const offer = (key: unknown): void => {
    at += 1;

    if (isElement(key)) {
      sawElement = true;

      return;
    }

    if (heap.length < cap) {
      heap.push({ key, at });
      up(heap.length - 1);

      return;
    }

    const vsRoot = cap > 0 ? compareTotal(heap[0].key, key) * sign : 0;

    // A later arrival beats an EQUAL root only when ties go to the latest.
    if (cap > 0 && (vsRoot > 0 || (late && vsRoot === 0))) {
      // Item 3534: the root is overwritten IN PLACE (nothing else holds an entry): a fresh object per replacement was
      // one per element on a page whose input runs against the order (a DESC page over ascending values).
      heap[0].key = key;
      heap[0].at = at;
      down();
    }
  };

  if (values.cursor === undefined) {
    for (const v of values) {
      offer(v);
    }
  } else {
    const next = values.cursor();
    const buf = cursorBuffer();

    for (let m = next(buf); m > 0; m = next(buf)) {
      for (let i = 0; i < m; i += 1) {
        offer(buf[i]);
      }
    }
  }

  if (sawElement) {
    throw new LenkeError(
      `order() over graph elements is not supported — elements have no natural order; ` +
        `use order().by('<key>')`,
      { code: ErrorCode.Syntax },
    );
  }

  heap.sort(cmp);

  return heap.map((e) => e.key);
};

export const fusedProjectedOrder = (
  values: Iterable<unknown> & { readonly drain?: () => unknown[] },
  opts: { readonly desc: boolean },
): Iterable<unknown> & { drain: () => unknown[] } => {
  const general = opts.desc
    ? (a: unknown, b: unknown): number => -compareTotal(a, b)
    : (a: unknown, b: unknown): number => compareTotal(a, b);

  const sorted = (): unknown[] => {
    const { drain } = values;
    const acc = typeof drain === 'function' ? drain() : [...values];

    // THE ELEMENT PASS IS KEPT, and mutation will report it unreachable. `sortByBys` raises
    // before sorting when any key is a graph element, and it does so even for a stream of ONE where
    // no comparison happens — so a comparator-side check would not be equivalent. In value mode a
    // property value cannot be a Vertex or Edge, which makes this the same deliberately-unreachable
    // guard `fusedValuesTopK` documents above: the static shape is a SEPARATE mechanism that could
    // narrow, and without this the fault would surface from inside a sort rather than at the step.
    /**
     * THE CLASSIFICATION RIDES THIS PASS, WHICH IS WHY THE NUMERIC ARM IS FREE HERE (item 1807).
     *
     * Both specialization modules record a numeric arm as BUILT, MEASURED and DROPPED — six GQL
     * readings straddling 1.0 — and both name the same reason and the same open question: "a FLOOR
     * arm (reduced comparator, NO scan) measured 1.25x on the numeric row, so the comparator
     * reduction IS worth ~25% there — the O(n) scan eats it. THE OPEN QUESTION IS THEREFORE A
     * CHEAPER CLASSIFICATION, NOT THIS ARM."
     *
     * This pass ALREADY touches every value, because the element fault has to be raised before any
     * comparison. Folding the type test into it costs one `typeof` on a value already in hand and
     * REMOVES `allPlainStrings`'s separate scan, so the numeric arm arrives with no scan to eat it
     * and the string arm gets cheaper on the way past.
     *
     * ONE COMPARATOR SERVES BOTH, and that is exact rather than convenient: for two non-null
     * surrogate-free strings and for two non-null NaN-free numbers, `compareTotal` reduces to the
     * SAME expression — `x < y ? -1 : x > y ? 1 : 0` — which is `reducedValueComparator`'s body.
     * The casts inside it are erased at runtime.
     */
    let allStr = acc.length > 0;
    let allNum = acc.length > 0;

    for (const v of acc) {
      if (isElement(v)) {
        throw new LenkeError(
          `order() over graph elements is not supported — elements have no natural order; ` +
            `use order().by('<key>')`,
          { code: ErrorCode.Syntax },
        );
      }

      if (typeof v === 'string') {
        allNum = false;

        if (allStr && HAS_SURROGATE.test(v)) {
          allStr = false;
        }
      } else if (typeof v === 'number' && !Number.isNaN(v)) {
        // NaN is rejected: `compareTotal` orders it LAST by its own total order and the reduced
        // comparator has no arm for it.
        allStr = false;
      } else {
        allStr = false;
        allNum = false;
      }
    }

    // A COLUMN OF ONE TYPE WITH NO NULLS SORTS WITH THE DEAD BRANCHES GONE (item 1713), which is
    // what makes item 1712's correct code-point ordering affordable — that fix cost 1.55x-1.68x
    // here. The scan runs once; `compareTotal` still answers every column it declines.
    //
    // THIS IS THE SITE THE `values(k).order()` ROW ACTUALLY REACHES. The first attempt wired
    // only `sortByBys` and changed nothing at all: a counter on all six sort sites showed the row
    // entering HERE and the admit/decline counter never firing.
    acc.sort(allStr || allNum ? reducedValueComparator(opts.desc) : general);

    return acc;
  };

  return {
    *[Symbol.iterator]() {
      yield* sorted();
    },
    // `toArray` reads this (item 1412), which saves copying the sorted array a second time.
    drain: sorted,
  };
};

export const countStep = function* (
  stream: Iterable<Traverser<unknown>>,
): Iterable<Traverser<unknown>> {
  let n = 0;

  for (const _ of stream) {
    n++;
  }

  yield startTraverser(n);
};

// ---------- Scope.local aggregations (per-traverser) ----------
//
// Each `*Local` helper computes the aggregate of a single traverser's
// iterable VALUE (post-`fold()` array, list-cardinality projection, etc.).
// For non-iterable values, the traverser is treated as a one-element
// sequence — `count` returns 1, `sum`/`min`/`max`/`mean` return the value
// itself when numeric. They follow the global reducers on an empty input (owner
// ruling Q1, item 3727, TinkerPop 3.7.3 probed): an EMPTY list answers
// `LOCAL_NOTHING` — the traverser emits no row — and a list of only nulls `null`.

/** What a `sum` / `mean` / `min` / `max(local)` answers for an EMPTY list: the traverser is filtered (Q1). */
export const LOCAL_NOTHING: unique symbol = Symbol('local reducer over an empty list');

const elementsOf = (v: unknown): unknown[] => (isSliceable(v) ? [...v] : [v]);

export const countLocal = (v: unknown): number => elementsOf(v).length;

export const sumLocal = (v: unknown): number | null | typeof LOCAL_NOTHING => {
  const all = elementsOf(v);
  const items = all.filter((x) => x != null);

  if (items.length === 0) {
    return all.length === 0 ? LOCAL_NOTHING : null;
  }

  return items.reduce<number>((s, x) => s + asNumber(x), 0);
};

export const meanLocal = (v: unknown): number | null | typeof LOCAL_NOTHING => {
  const all = elementsOf(v);
  const items = all.filter((x) => x != null);

  if (items.length === 0) {
    return all.length === 0 ? LOCAL_NOTHING : null;
  }

  return items.reduce<number>((s, x) => s + asNumber(x), 0) / items.length;
};

export const minLocal = (v: unknown): unknown => {
  const items = elementsOf(v);

  return items.length === 0 ? LOCAL_NOTHING : reduceComparable(items, 'min');
};

export const maxLocal = (v: unknown): unknown => {
  const items = elementsOf(v);

  return items.length === 0 ? LOCAL_NOTHING : reduceComparable(items, 'max');
};

/** A local reducer over each traverser's value, emitting nothing where it answers `LOCAL_NOTHING` (Q1). */
export const reduceLocalStream = function* (
  stream: Iterable<Traverser<unknown>>,
  fn: (v: unknown) => unknown,
): Iterable<Traverser<unknown>> {
  for (const t of stream) {
    const r = fn(t.value);

    if (r !== LOCAL_NOTHING) {
      yield extend(t, r);
    }
  }
};

const reduceComparable = (items: readonly unknown[], kind: 'min' | 'max'): unknown => {
  let best: unknown;
  let saw = false;

  for (const x of items) {
    if (x == null) {
      continue;
    }

    if (!saw) {
      best = x;
      saw = true;
      continue;
    }

    assertMutuallyComparable(x, best);
    const c = compareTotal(x, best);

    if (kind === 'min' ? c < 0 : c > 0) {
      best = x;
    }
  }

  return saw ? best : null;
};

// Sort `items` IN PLACE by projecting each through the `bys` (first = primary
// key, rest = tie-breakers, in order). Per-by direction prefers the By's
// `direction`; falls back to the step-level `desc` (legacy `order({desc})` form).
// `boundedTop` LIVED HERE — a heap keeping the `cap` best entries, items 1064/1574, with the
// stable tie-break on arrival index that made it equal to a full sort's prefix. Item 1790 DELETED
// it as UNREACHABLE, and the reason is that `sortByBys` is only ever called WITHOUT a cap: item
// 1576 moved every capped `order()` to `streamTopByBys`, which keeps its own heap and never
// materialises the stream, leaving the array-based selection below with no caller that could
// enable it. The gate was instrumented before the deletion: 145 arrivals across the gremlin
// suite, every one `cap=undefined`.
//
// It was SUPERSEDED, not lost. `streamTopByBys` is the same algorithm on a stream, keeps the same
// arrival-index tie-break, and item 1574's answer properties are pinned by
// `order-take-topk.test.ts`, which goes through it. Rebuilding a capped ARRAY sort means first
// finding a caller that wants one.

const sortByBys = <T>(
  items: readonly T[],
  project: (item: T) => unknown,
  bys: readonly By[],
  /**
   * `desc` is the step-level direction. There is no `cap`: a capped `order()` goes to
   * `streamTopByBys` instead and never reaches here (item 1790 deleted the dead branch).
   *
   * ONE OBJECT RATHER THAN A SECOND PARAMETER because a seventh positional argument trips
   * `max-params`, and the rule is right: `(items, project, bys, desc, graph, ctx)` is three
   * trailing values nobody can read at a call site.
   *
   * THE KEYS ARE EVALUATED FOR EVERY ITEM, with the element check running over all of them,
   * before anything is ordered. Not incidental: `sortByBys` evaluates every key before the element
   * check precisely so a throwing `by` wins over the element fault, and skipping rejected items
   * would silently drop both faults. `streamTopByBys` carries the same rule for the capped shape.
   */
  opts: { readonly desc: boolean },
  graph: Graph,
  ctx: RunContext,
): T[] => {
  const { desc } = opts;

  // ONE `by` — the common case — gets a SCALAR key and a comparator with no loop (item 879).
  //
  // The general path below allocates a wrapper object AND a `keys` array per item, then compares
  // through a loop that indexes both arrays and re-tests `dirs[i] === 'desc'` — a STRING compare
  // — on every comparison. At 1,000,000 values that is ~20M comparisons, and item 878 measured
  // what it costs: `values(age).order()` 474.30 ms against 174.30 without the `order()`, where
  // sorting a million numbers with a plain numeric comparator is 88.36 and the engine's own
  // NaN-total order is 87.05 — so the ordering CONTRACT is free and ~212 ms was the scaffolding.
  //
  // Deliberately NOT a hoist of the multi-key loop as well: `sortRowsByColumns` in the GQL
  // executor records that exact attempt measuring 1.00-1.02x and being reverted, at the cost of
  // three array allocations per call. One key is the case worth specializing; the rest keeps the
  // general shape.
  //
  // Equivalence, point by point with the general path below:
  //   - every key is evaluated BEFORE the element check, so an `evalBy` that throws still wins
  //     over the element fault exactly as it did when `items.map` ran first;
  //   - `desc` negates the SAME comparison (`-compareTotal(a, b)`) rather than swapping the
  //     arguments, so nothing rests on `compareTotal` being antisymmetric;
  //   - the sort is still `Array.prototype.sort` over one object per item, so it is still STABLE
  //     and ties keep arrival order — which is observable and compared against native.
  // REJECTED, item 890: do NOT rewrite this to sort an INDEX PERMUTATION over a flat key array.
  //
  // Item 879 priced the residual above the sort floor at ~131 ms and attributed it to the
  // scaffolding here — one `{item, key}` object per item, an element-check pass, a `filter` pass
  // allocating a second array, and a `map` pass allocating a third. It was built: keys in one flat
  // array, the sort permuting indexes into it, two passes instead of four, no wrapper objects.
  //
  // It recovers ~14 ms of the ~127, and the 1.04x it measures on the target is EXACTLY what a
  // control the change cannot reach (a bare hop, no sort) drifted in the same rounds. An explicit
  // arrival tiebreak and the stability-inherited form measured identically (1.04x both), so that
  // design question is moot as well.
  //
  // So 879's ATTRIBUTION is refuted, which is the useful part: the wrapper objects and the extra
  // passes are ~11% of the residual, and the other ~89% is elsewhere — `evalBy` plus `project`
  // being 2M closure/switch calls, `[...stream]` materializing 1M traversers, and `compareTotal`
  // over two `unknown` loads ~20M times are the ~~unpriced candidates. Do not re-attempt this
  // rewrite; price those first~~ candidates. See packages/native/order-cost-probe.ts.
  //
  // ALL THREE ARE NOW PRICED AND ALL THREE ARE CLOSED (item 1394), off a WINDOWED profile of
  // `hoporder` — the Gremlin bench had no windowing until item 1392, which is why they stayed
  // unpriced this long:
  //
  //   `evalBy` plus `project`   0.1%  REFUTED — listed first, and it is not a cost at all
  //   the comparator          ~4.3%  ON A NUMERIC KEY ONLY — see below; the STRING comparator was
  //                                  never profiled and is worth far more
  //   `[...stream]`           ~5.0%  startTraverser 1.4 + unwrap 1.9 + toArray 1.8
  //
  // A share overstates a realizable change by ~2.5x here, so the latter two are ~2% each — under
  // what this row resolves even at 106 ms a rep. And the row's dominant term is not the sort:
  // **36% of what `values(k).order()` adds over a bare hop is FAR-VERTEX LOCALITY** (115.9 ms at
  // fan-in 1 against 73.5 at fan-in 100, with the bare-hop control flat at 75.9/77.6), which item
  // 1392 closed as having no per-row lever. ~~Nothing is open on this row.~~
  //
  // THE ~4.3% ABOVE IS THE NUMERIC COMPARATOR, AND THE STRING ONE IS A DIFFERENT QUESTION
  // (item 1713). `hoporder` — the row every figure above was measured on — sorts `k`, a NUMBER,
  // where UTF-16 order already equals code-point order and `compareTotal` falls through its cheapest
  // path. A STRING key pays the whole dispatch chain plus `compareCodePoints` plus a surrogate regex
  // over both strings, and at 1,000,000 rows that is not 4.3% of anything: `values('s').order()`
  // measured 637.5-725.3 ms against 431.6 specialized (**1.48x-1.68x**), and `order().by('s')`
  // 1255.5-1434.3 against ~1050 (**1.18x-1.37x**). Neither row existed in this harness until 1713
  // added them, which is why a correct closure of the NUMERIC row read as a closure of the row.
  if (bys.length === 1) {
    const [by] = bys;
    const descending = (by.direction ?? (desc ? 'desc' : 'asc')) === 'desc';
    const keyed1 = items.map((item) => ({ item, key: evalBy(by, project(item), graph, ctx) }));

    for (const k of keyed1) {
      if (isElement(k.key)) {
        throw new LenkeError(
          `order() over graph elements is not supported — elements have no natural order; ` +
            `use order().by('<key>')`,
          { code: ErrorCode.Syntax },
        );
      }
    }

    const live1 = keyed1.filter((k) => k.key !== NO_VALUE);
    // A KEY COLUMN OF ONE TYPE WITH NO NULLS SORTS WITH THE DEAD BRANCHES GONE (item 1713). This is
    // what makes item 1712's correct code-point ordering affordable: that fix cost 1.55x-1.68x on a
    // 1,000,000-row string sort, and the scan replaces ~20M dispatch chains with ~1M tests.
    // `compareTotal` is still the comparator for every column the scan declines, and the reduction
    // is exact rather than a second ordering — see the module's note.
    const reduced1 = allPlainStringKeys(live1) ? reducedKeyComparator(descending) : undefined;
    const cmp1 =
      reduced1 ??
      (descending
        ? (a: { key: unknown }, b: { key: unknown }): number => -compareTotal(a.key, b.key)
        : (a: { key: unknown }, b: { key: unknown }): number => compareTotal(a.key, b.key));

    live1.sort(cmp1);

    return live1.map((k) => k.item);
  }

  const dirs = bys.map((by) => by.direction ?? (desc ? 'desc' : 'asc'));
  const keyed = items.map((item) => ({
    item,
    keys: bys.map((by) => evalBy(by, project(item), graph, ctx)),
  }));

  // A raw graph element has no natural order. The parse-time check in `checkStep`
  // rejects a pure-element `order()`, but an element still reaches here in a MIXED
  // stream (`both(...).inject(1).order()`) whose frontier is no longer "element", or
  // via `by(<element-valued traversal>)`. Fault at runtime to match the native engine.
  if (keyed.some((k) => k.keys.some(isElement))) {
    throw new LenkeError(
      `order() over graph elements is not supported — elements have no natural order; ` +
        `use order().by('<key>')`,
      { code: ErrorCode.Syntax },
    );
  }

  // TinkerPop: a `by()` that yields no value FILTERS the item out of the ordering
  // (e.g. `order().by('age')` drops elements lacking `age`), so a NO_VALUE key never
  // reaches the comparator. A stored `null` is a value and orders normally.
  const live = keyed.filter((k) => !k.keys.some((key) => key === NO_VALUE));

  const cmpN = (a: { keys: unknown[] }, b: { keys: unknown[] }): number => {
    for (let i = 0; i < bys.length; i++) {
      const c = compareTotal(a.keys[i], b.keys[i]) * (dirs[i] === 'desc' ? -1 : 1);

      if (c !== 0) {
        return c;
      }
    }

    return 0;
  };

  live.sort(cmpN);

  return live.map((k) => k.item);
};

/**
 * The capped `order()` as ONE STREAMING PASS: a heap of at most `cap`, never an array of the whole
 * stream (item 1576).
 *
 * Item 1574 capped the sort but still did `[...stream]` first. Item 1575 priced what that costs, and
 * had to decompose it twice to get an honest number — the spread's time is upstream generator work
 * PLUS array growth, and streaming only removes the latter:
 *
 *     SPREAD  [...stream]       consume 102.4 ms   sort 51.2     (5 reps, 200,000 values)
 *     DRAIN   for-of, no array  consume  48.8      sort  0.0
 *     => accumulation ~= 53.6 ms of 153.6 total  ->  ~1.54x, NOT the 4.4x item 1574 implied
 *
 * ELEMENT FAULTS ARE DEFERRED TO THE END OF THE LOOP, and that is the whole correctness argument.
 * `sortByBys` evaluates every key before checking any of them for elements, so an `evalBy` that
 * throws wins over the element fault — item 890 recorded that phase order as guarded by construction
 * only, and item 1575 finally tested it (`by(pipe(fail(…)))` under a `choose`, so one item's key is
 * an ELEMENT and a later item's `by` THROWS). A per-item check here would surface the element error
 * where the engine surfaces the throw, which is a different exception from the same query and is
 * compared across engines. Setting a flag and throwing after the loop reproduces the old precedence
 * exactly.
 *
 * A `cap` OF 0 STILL DRAINS AND STILL FAULTS. `order().limit(0)` evaluates every key today, so an
 * early return would silently stop raising — the `cap > 0` guard sits on the heap ACCESS, not on the
 * loop.
 *
 * NO ONE-`by` SPECIALIZATION HERE, deliberately, unlike `sortByBys`. That fast path (item 879)
 * pays off over `n log n` comparisons; a bounded heap does ~`n` of them — one against the root per
 * item — so the multi-key loop is a constant on a term that is already linear.
 */
/**
 * The ONE-identity-`by` capped order, with NO per-item allocation (item 1810).
 *
 * `streamTopByBys`'s general ingest costs, for EVERY item of the stream: a `bys.map(...)` array for
 * a one-element `bys`, two `keys.some(...)` closure iterations, and an `Entry` object — on a
 * 400,000-item stream where `cap` is 10 and everything else is thrown away. Item 1809 proved by
 * deletion that this, and not the generator above it, is where `hopordercap`'s time goes: removing
 * the generator measured 1.014x on the target while the control moved 10% in the change's favour.
 *
 * Here an item costs one `evalBy`, two scalar tests, and an object ONLY IF IT ENTERS THE HEAP.
 * That is the shape GQL's `boundedTopKeyed` already uses — item 1474's note describes it as
 * rejecting "most values in O(1) against its heap root (`beatsRoot`)" — so this is the Gremlin side
 * adopting a measured idea rather than a new one.
 *
 * FOUR BEHAVIOURS ARE COPIED EXACTLY, NOT RE-DERIVED, because each is observable:
 *
 *   1. `at` increments for EVERY item, including the ones skipped, because ties break on ARRIVAL
 *      and the general path increments before any skip can happen.
 *   2. The key is evaluated FIRST and unconditionally — "a throwing `by` must win over the element
 *      fault" — so `evalBy` runs before the element test.
 *   3. An element KEY sets a flag and the fault is raised AFTER the loop, not at the item.
 *   4. A `NO_VALUE` key filters the item out of the ordering entirely (TinkerPop).
 */
const streamTopByKey = <T>(
  stream: Iterable<T>,
  project: (item: T) => unknown,
  by: By,
  opts: { readonly desc: boolean; readonly cap: number; readonly lateTies?: boolean },
  graph: Graph,
  ctx: RunContext,
): T[] => {
  const { desc, cap } = opts;
  const sign = desc ? -1 : 1;
  // Item 3131: among EQUAL keys the LATER arrival ranks first, which is what `order().by(k).tail(n)` keeps (the
  // flipped order, reversed after). The same switch as `topKProjectedWalk`'s (item 2914).
  const tie = opts.lateTies === true ? -1 : 1;

  type Entry = { item: T; key: unknown; at: number };

  const cmp = (a: Entry, b: Entry): number => {
    const c = compareTotal(a.key, b.key) * sign;

    return c !== 0 ? c : (a.at - b.at) * tie;
  };
  /** Does `(key, at)` belong above the root — i.e. is the root the worse entry? */
  const beatsRoot = (root: Entry, key: unknown, at: number): boolean => {
    const c = compareTotal(root.key, key) * sign;

    return c !== 0 ? c > 0 : (root.at - at) * tie > 0;
  };
  const heap: Entry[] = [];
  const swap = (x: number, y: number): void => {
    const t = heap[x];

    heap[x] = heap[y];
    heap[y] = t;
  };
  const up = (from: number): void => {
    let i = from;

    while (i > 0) {
      const parent = (i - 1) >> 1;

      if (cmp(heap[i], heap[parent]) <= 0) {
        break;
      }

      swap(i, parent);
      i = parent;
    }
  };
  const down = (): void => {
    let i = 0;

    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let big = i;

      if (l < heap.length && cmp(heap[l], heap[big]) > 0) {
        big = l;
      }

      if (r < heap.length && cmp(heap[r], heap[big]) > 0) {
        big = r;
      }

      if (big === i) {
        break;
      }

      swap(i, big);
      i = big;
    }
  };
  let sawElement = false;
  let at = 0;

  for (const item of stream) {
    const key = evalBy(by, project(item), graph, ctx);

    at += 1;

    if (isElement(key)) {
      sawElement = true;
      continue;
    }

    if (key === NO_VALUE) {
      continue;
    }

    if (heap.length < cap) {
      heap.push({ item, key, at });
      up(heap.length - 1);
      continue;
    }

    if (cap > 0 && beatsRoot(heap[0], key, at)) {
      // Item 3534: in place, as `topKProjectedWalk`'s root.
      heap[0].item = item;
      heap[0].key = key;
      heap[0].at = at;
      down();
    }
  }

  if (sawElement) {
    throw new LenkeError(
      `order() over graph elements is not supported — elements have no natural order; ` +
        `use order().by('<key>')`,
      { code: ErrorCode.Syntax },
    );
  }

  heap.sort(cmp);

  return heap.map((e) => e.item);
};

/**
 * Item 3632: `streamTopByBys`' heap as a COLLECTOR — `offer(item, value)` per element in arrival order, then
 * `finish()` — so a caller that walks its source with `forEach` (no iterator result per element) feeds the same heap,
 * with the same arrival tie-break, the same NO_VALUE drop and the same element fault (raised at `finish`, after every
 * key was evaluated, as the stream loop raises after its last element).
 */
export const topByBysCollector = <T>(
  bys: readonly By[],
  opts: { readonly desc: boolean; readonly cap: number },
  graph: Graph,
  ctx: RunContext,
): { offer: (item: T, value: unknown) => void; finish: () => T[] } => {
  const { desc, cap } = opts;
  const dirs = bys.map((by) => by.direction ?? (desc ? 'desc' : 'asc'));

  type Entry = { item: T; keys: unknown[]; at: number };

  const signs = dirs.map((d) => (d === 'desc' ? -1 : 1));
  // Ties break on ARRIVAL, so this comparator is a total order and the final sort is deterministic.
  // Item 3345: it takes the candidate's keys and arrival apart, so a candidate that loses to the root allocates no
  // Entry.
  const cmpKeys = (a: Entry, keys: readonly unknown[], at: number): number => {
    for (let i = 0; i < signs.length; i += 1) {
      const c = compareTotal(a.keys[i], keys[i]) * signs[i];

      if (c !== 0) {
        return c;
      }
    }

    return a.at - at;
  };
  const cmp = (a: Entry, b: Entry): number => cmpKeys(a, b.keys, b.at);
  // A max-heap under `cmp`: the root is the WORST entry kept, so it is the one a better candidate
  // displaces.
  const heap: Entry[] = [];
  const swap = (x: number, y: number): void => {
    const t = heap[x];

    heap[x] = heap[y];
    heap[y] = t;
  };
  const up = (from: number): void => {
    let i = from;

    while (i > 0) {
      const parent = (i - 1) >> 1;

      if (cmp(heap[i], heap[parent]) <= 0) {
        break;
      }

      swap(i, parent);
      i = parent;
    }
  };
  const down = (): void => {
    let i = 0;

    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let big = i;

      if (l < heap.length && cmp(heap[l], heap[big]) > 0) {
        big = l;
      }

      if (r < heap.length && cmp(heap[r], heap[big]) > 0) {
        big = r;
      }

      if (big === i) {
        break;
      }

      swap(i, big);
      i = big;
    }
  };
  let sawElement = false;
  let at = 0;

  const n = bys.length;
  // Item 3345: one scratch key array, copied only when the candidate enters the heap.
  const keys: unknown[] = new Array(n);

  const offer = (item: T, value: unknown): void => {
    // Evaluated FIRST and unconditionally: a throwing `by` must win over the element fault.
    let element = false;
    let missing = false;

    for (let i = 0; i < n; i += 1) {
      const key = evalBy(bys[i], value, graph, ctx);

      keys[i] = key;
      element ||= isElement(key);
      missing ||= key === NO_VALUE;
    }

    at += 1;

    if (element) {
      sawElement = true;

      return;
    }

    // TinkerPop: a `by()` yielding no value filters the item out of the ordering entirely.
    if (missing) {
      return;
    }

    if (heap.length < cap) {
      heap.push({ item, keys: keys.slice(), at });
      up(heap.length - 1);

      return;
    }

    if (cap > 0 && cmpKeys(heap[0], keys, at) > 0) {
      // Item 3534: in place, the keys copied into the root's own array (the same length: one per `by`).
      const [root] = heap;

      root.item = item;
      root.at = at;

      for (let j = 0; j < keys.length; j += 1) {
        root.keys[j] = keys[j];
      }

      down();
    }
  };

  const finish = (): T[] => {
    if (sawElement) {
      throw new LenkeError(
        `order() over graph elements is not supported — elements have no natural order; ` +
          `use order().by('<key>')`,
        { code: ErrorCode.Syntax },
      );
    }

    heap.sort(cmp);

    return heap.map((e) => e.item);
  };

  return { offer, finish };
};

const streamTopByBys = <T>(
  stream: Iterable<T>,
  project: (item: T) => unknown,
  bys: readonly By[],
  opts: { readonly desc: boolean; readonly cap: number },
  graph: Graph,
  ctx: RunContext,
): T[] => {
  const collector = topByBysCollector<T>(bys, opts, graph, ctx);

  for (const item of stream) {
    collector.offer(item, project(item));
  }

  return collector.finish();
};

// `order` (global scope) materializes the stream, sorts the traversers by their
// value, then re-yields. Boundary step.
// REJECTED, item 892: making this a lazy `Iterable` that hands back an ARRAY ITERATOR instead of
// a generator does NOT recover item 891's inert-step cost. Measured 1.05x on min and **1.01x on
// medians** with the `engineValues` control moving 1.04x — inside the noise, three alternated
// rounds. Reverted.
//
// The attribution was the error. Item 891 measured "an inert `order()` step" at 95.73 ms over 1M
// items (42% of what the step costs) by comparing a plan WITH an order step against a plan
// WITHOUT one — so that figure is the cost of the pipeline having one more STEP, including
// dispatch and the consumer's own iteration machinery, not the cost of this function's `yield*`.
// Removing this generator layer leaves the rest of it in place, which is why it measures nothing.
// Consistent with items 234/537: it is the per-step pipeline, and no single step can fix it.
//
// The laziness tests that came with the attempt were KEPT (`order-step-laziness.test.ts`): the
// contract they pin — constructing does no work — holds for the generator too, and only an eager
// `return sortByBys(...)` breaks it, which is the simplest thing a future change would reach for.
export const orderStep = function* (
  stream: Iterable<Traverser<unknown>>,
  bys: readonly By[],
  desc: boolean,
  graph: Graph,
  ctx: RunContext,
  /**
   * `cap`: the fused `take(n)` bound, if `fuseOrderTake` set one (item 1574). `tailCap`: the fused `tail(n)` bound
   * (item 3131). One object because the step is at the parameter budget.
   */
  bound: { readonly cap?: number; readonly tailCap?: number } = {},
): Iterable<Traverser<unknown>> {
  const { cap, tailCap } = bound;

  // Item 3131: the LAST `n` of a stable sort are the first `n` of the FLIPPED order with later arrivals winning
  // ties, reversed. One `by` only; anything else sorts in full. A `by`'s OWN direction overrides the step's, as
  // `sortByBys`' `dirs` does, so with one `by` it is simply the direction (`order().by(k, desc).tail(n)`).
  if (cap === undefined && tailCap !== undefined && bys.length === 1) {
    const own = bys[0].direction;
    const down = own === undefined ? desc : own === 'desc';

    yield* streamTopByKey(
      stream,
      (t) => t.value,
      bys[0],
      { desc: !down, cap: tailCap, lateTies: true },
      graph,
      ctx,
    ).toReversed();

    return;
  }

  if (cap === undefined) {
    yield* sortByBys([...stream], (t) => t.value, bys, { desc }, graph, ctx);

    return;
  }

  /**
   * ONE `by` WITH NO DIRECTION OF ITS OWN takes the allocation-free ingest (item 1810). A
   * per-`by` direction is refused because `streamTopByKey` folds the step-level `desc` into one
   * `sign`; a `by` that overrides it would need the general path's `dirs` array.
   */
  if (bys.length === 1 && bys[0].direction === undefined) {
    yield* streamTopByKey(stream, (t) => t.value, bys[0], { desc, cap }, graph, ctx);

    return;
  }

  yield* streamTopByBys(stream, (t) => t.value, bys, { desc, cap }, graph, ctx);
};

// `order(Scope.local)` sorts WITHIN each traverser's value instead of across the
// stream: a Map's entries — by their VALUE by default, or by their KEY when a
// `by(keys)` Column selector is given (the `groupCount().order(local)` top-N idiom;
// `by(values)` is the explicit default) — or a list's elements. A non-column
// by-modulator projects the sort key off each entry-value / element (identity → the
// value itself). A scalar value has nothing to sort → passes through unchanged.
export const orderLocalStep = function* (
  stream: Iterable<Traverser<unknown>>,
  bys: readonly By[],
  desc: boolean,
  graph: Graph,
  ctx: RunContext,
): Iterable<Traverser<unknown>> {
  // A Map entry's sort key for one `by`: `by(keys)` → the entry key, `by(values)` →
  // the entry value, any other by → projected off the value (matches native).
  const entryKey = (by: By, entry: [unknown, unknown]): unknown => {
    if (by.kind === 'column') {
      return by.column === 'keys' ? entry[0] : entry[1];
    }

    return evalBy(by, entry[1], graph, ctx);
  };

  for (const t of stream) {
    const v = t.value;

    if (v instanceof Map) {
      const dirs = bys.map((by) => by.direction ?? (desc ? 'desc' : 'asc'));
      const keyed = [...v.entries()]
        .map((entry) => ({
          entry,
          keys: bys.map((by) => entryKey(by, entry)),
        }))
        // A by() yielding no value on an entry filters that entry out (as in global order()).
        .filter((k) => !k.keys.some((key) => key === NO_VALUE));

      keyed.sort((a, b) => {
        for (let i = 0; i < bys.length; i++) {
          const c = compareTotal(a.keys[i], b.keys[i]) * (dirs[i] === 'desc' ? -1 : 1);

          if (c !== 0) {
            return c;
          }
        }

        return 0;
      });

      yield extend(t, new Map(keyed.map((k) => k.entry)));
    } else if (isSliceable(v)) {
      yield extend(
        t,
        sortByBys([...v], (x) => x, bys, { desc }, graph, ctx),
      );
    } else {
      yield t;
    }
  }
};

/**
 * Item 3568: `[order{by(k), cap}, take?(n), id() | values(j)?]` over a walk's ELEMENT stream — the walk admits an
 * unconsumed `order` (`edgeFilteredHopValues`), and this keeps the page off the traverser pipeline, where every element
 * was wrapped for `orderStep`: census BD7 `V().inE(E).order().by(w).limit(5).id()` 413 ms and 3.68M objects at 1.6M
 * edges. ONE `by(k)`, global, capped; the heap is `orderStep`'s own capped single-`by` path (`streamTopByKey`), so ties
 * break on arrival, a missing key drops the element, and an element-valued key raises exactly as the step does. A
 * `by`'s own direction overrides the step's, as `sortByBys`' `dirs` does.
 */
export type ElementTopK = {
  readonly by: By;
  readonly desc: boolean;
  readonly cap: number;
  /** What the page projects off each kept element: itself, its id, or one property (dropped when absent). */
  readonly tail:
    | { readonly kind: 'none' }
    | { readonly kind: 'id' }
    | { readonly kind: 'values'; readonly key: string }
    /**
     * Item 3622: the kept EDGE's far end (`inV()` / `outV()`), optionally one of its properties (dropped when absent).
     * A move on a vertex frontier is refused statically (`assertFrontierTypes`), so the kept elements are edges here.
     */
    | { readonly kind: 'far'; readonly move: 'inV' | 'outV'; readonly key: string | undefined };
};

export const fusableProjectedElementTopK = (rest: readonly Step[]): ElementTopK | undefined => {
  const [next, ...more] = rest;

  if (
    next?.kind !== 'order' ||
    next.scope === 'local' ||
    next.key !== undefined ||
    next.cap === undefined ||
    next.tailCap !== undefined ||
    next.bys?.length !== 1 ||
    next.bys[0].kind !== 'key'
  ) {
    return undefined;
  }

  // The bound is the order's folded `cap` (`fuseOrderTake`, which keeps the global `take(n)` after it); the take can
  // only shorten it, and is consumed here.
  let { cap } = next;
  let tailSteps = more;
  const [take] = more;

  if (take?.kind === 'take' && take.scope !== 'local') {
    cap = Math.min(cap, take.n);
    tailSteps = more.slice(1);
  }

  const [proj, ...extra] = tailSteps;

  // Item 3622: `inV()` / `outV()`, then optionally one `values(j)`. Census AQ12
  // `hasLabel(Q).outE().order().by(w, desc).limit(5).inV().values(n)` ran the traverser pipeline (147 ms, 1.7M objects)
  // where the same page ending `values(w)` read 58 ms on this arm's sibling.
  if ((proj?.kind === 'inV' || proj?.kind === 'outV') && Object.keys(proj).length === 1) {
    const [read, ...beyond] = extra;

    if (beyond.length > 0) {
      return undefined;
    }

    const [by] = next.bys;
    const desc = by.direction === undefined ? next.desc === true : by.direction === 'desc';

    if (read === undefined) {
      return { by, desc, cap, tail: { kind: 'far', move: proj.kind, key: undefined } };
    }

    return read.kind === 'values' && read.keys.length === 1 && Object.keys(read).length === 2
      ? { by, desc, cap, tail: { kind: 'far', move: proj.kind, key: read.keys[0] } }
      : undefined;
  }

  if (extra.length > 0) {
    return undefined;
  }

  const [by] = next.bys;
  const desc = by.direction === undefined ? next.desc === true : by.direction === 'desc';

  if (proj === undefined) {
    return { by, desc, cap, tail: { kind: 'none' } };
  }

  if (proj.kind === 'id' && Object.keys(proj).length === 1) {
    return { by, desc, cap, tail: { kind: 'id' } };
  }

  if (proj.kind === 'values' && proj.keys.length === 1 && Object.keys(proj).length === 2) {
    return { by, desc, cap, tail: { kind: 'values', key: proj.keys[0] } };
  }

  return undefined;
};

/**
 * The page's heap fed WITHOUT the walk's lazy iterator, whose `{ value, done }` result materialized once per element
 * under `streamTopByKey`'s calling body (1.6M objects on BD7). From the walk's CURSOR, a chunk at a time: each round
 * re-ranks the previous winners (in sorted order) followed by the chunk. Every kept element arrived before the chunk,
 * and equal keys among them are already in arrival order, so the arrival tie-break — and the result — is one pass's.
 * Without a cursor the walk's eager `drain` is one array; a plain iterable is read as before.
 */
const topElementsByKey = (
  values: HopWalk | Iterable<unknown>,
  spec: ElementTopK,
  graph: Graph,
  ctx: RunContext,
): unknown[] => {
  const opts = { desc: spec.desc, cap: spec.cap };
  const walk = values as HopWalk;

  if (walk.cursor === undefined) {
    return streamTopByKey(walk.drain?.() ?? values, (x) => x, spec.by, opts, graph, ctx);
  }

  const next = walk.cursor();
  const buf = cursorBuffer();
  let kept: unknown[] = [];

  for (let m = next(buf); m > 0; m = next(buf)) {
    const round = kept.slice();

    for (let i = 0; i < m; i += 1) {
      round.push(buf[i]);
    }

    kept = streamTopByKey(round, (x) => x, spec.by, opts, graph, ctx);
  }

  return kept;
};

let elementTopKRuns = 0;

/** How many pages the element top-k residual answered: a test's evidence of the route (item 3568). */
export const elementTopKRunsForTest = (): number => elementTopKRuns;

export const elementTopKProjectedWalk = (
  values: Iterable<unknown>,
  spec: ElementTopK,
  graph: Graph,
  ctx: RunContext,
): unknown[] => {
  elementTopKRuns += 1;
  const top = topElementsByKey(values, spec, graph, ctx);
  const { tail } = spec;

  if (tail.kind === 'none') {
    return top;
  }

  const out: unknown[] = [];

  for (const el of top) {
    const element = el as {
      readonly id: unknown;
      readonly properties: Readonly<Record<string, unknown>>;
    };

    if (tail.kind === 'id') {
      out.push(element.id);
    } else if (tail.kind === 'far') {
      const edge = el as Edge;
      const far = tail.move === 'inV' ? edge.to : edge.from;

      if (tail.key === undefined) {
        out.push(far);
      } else if (tail.key in far.properties) {
        out.push(far.properties[tail.key]);
      }
    } else {
      const props = element.properties;

      if (tail.key in props) {
        out.push(props[tail.key]);
      }
    }
  }

  return out;
};
