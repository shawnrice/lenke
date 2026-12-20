/**
 * Sorting ROWS that a fast path has already produced, by the names of its own output columns.
 *
 * A home of its own because two modules need it and neither can own it: `shortcuts.ts` imports
 * from `hop-projection.ts`, so anything the hop detector needs cannot live in `shortcuts.ts`
 * without a cycle. Item 606 is the reason the alternative is not a second copy — "two copies of
 * this list is how one of them falls behind the other" (`plainRowProjection`).
 *
 * THE SHARED RULE THESE EXIST FOR. A rung that materializes its rows can take an `ORDER BY` the
 * general path would have taken, as long as sorting evaluates nothing the query would not:
 *
 *   - EVERY key must name an OUTPUT COLUMN. Its value is already computed by the projection, so a
 *     key cannot fault beyond producing the row — `sortsOnOutputNames` is that test, shared with
 *     the aggregate rungs at items 544/545.
 *   - There must be NO WINDOW. With `SKIP`/`LIMIT` the general path keeps top-k INPUT bindings and
 *     projects only survivors (item 145), so an item that faults on a discarded row never raises
 *     there — measured on BOTH engines at item 604, where
 *     `RETURN CAST(a.s AS INTEGER) AS x, a.n AS k ORDER BY k LIMIT 1` returns a row while the same
 *     query without the window raises. Projecting everything and slicing after would raise where
 *     the query does not. `LIMIT 0` is the same rule again: `applyProjection` returns `[]` BEFORE
 *     projecting anything.
 *   - A window with NO sort also declines, and that one is about SPEED rather than raises: the
 *     general path is LAZY there and a `LIMIT 5` short-circuits where a materializing rung scans
 *     everything. `sortOf` records it as a ~280x regression for the DISTINCT walk.
 */
import type { Graph } from '@lenke/core';

import type { Clause, CountValue, Expr, SortItem } from '../ast.js';
import type { CClause, Params, Row } from './core.js';
import { freePredicateVars } from './expr-analysis.js';
import { reducedRowComparator, sortColumnKind } from './paging/sort-column-specialize.js';
import { columnName, resolveCount } from './rows.js';
import { compareSort, propOf } from './values.js';

/**
 * Can evaluating this expression FAULT, beyond producing its own value?
 *
 * Conservative by construction: four kinds are total and everything else declines, including
 * shapes that probably cannot fault. A false "cannot fault" is a wrong answer; a false "might
 * fault" is only the general path.
 *
 *   - `var` / `prop` are total. A missing property reads NULL (`propOf` returns null for an
 *     absent key and for a null element), which is a value, not a fault.
 *   - `lit` is a constant.
 *   - `param` is substituted before evaluation, so it is a literal by the time a row is
 *     projected. An UNBOUND one raises — but it raises on the first row either path projects, and
 *     a window greater than zero always projects at least one, so the outcome is a raise either
 *     way.
 *
 * Everything else can genuinely throw and is refused: `arith` divides, `compare` throws on a
 * cross-type `<=` ([[cross-type-comparison-no-error]]), `index`/`field` can miss, a scalar call
 * can reject its argument, and a subquery is a whole evaluation. `list`/`record` could recurse
 * into their elements and deliberately do not — the win is not in them and an extra branch here
 * is an extra thing to be wrong about.
 *
 * WHY THIS EXISTS (item 610). It is the "conservative cannot-fault check on the projection" item
 * 426 deferred, and it is what licenses a WINDOW to ride a sorted shortcut: the general path keeps
 * top-k INPUT bindings and projects only survivors, so an item that faults on a DISCARDED row
 * never raises there. If no item can fault, projecting every row cannot differ.
 */
const cannotFault = (e: Expr): boolean =>
  e.kind === 'var' || e.kind === 'prop' || e.kind === 'lit' || e.kind === 'param';

/**
 * THE UNSORTED-WINDOW RULE, as a pure function: `null` declines the rung, a number is the literal
 * `SKIP` the rung must slice off its own rows, and `0` means "no unsorted window here" (either
 * there is no window at all, or there is an `ORDER BY` and `outputColumnSorts` owns the decision).
 *
 * THE TWO HALVES OF THE RULE PULL OPPOSITE WAYS, which is why it is one function rather than a
 * condition inline (item 1776).
 *
 *   - A `LIMIT`, with or without a skip, DECLINES — and the decline is a statement about
 *     LAZINESS, not about windows. The general path stops after `skip + limit` rows where a
 *     materializing rung scans everything: item 1775 measured `RETURN n.k LIMIT 10` at 0.035 ms
 *     on the general path against 12.565 for the rung on the `ORDER BY … LIMIT` spelling, 360x in
 *     the general path's favour. `sortOf` records the same trade as ~280x for the DISTINCT walk.
 *   - A SKIP ALONE IS ADMITTED, because that brake does not exist for it. The engine must emit
 *     `N - skip` rows either way, so there is no laziness to collect and the decline was pure
 *     loss: **7.9x** over 200,000 vertices, for TEN FEWER ROWS than the unpaged spelling that took
 *     the rung (item 1775, five interleaved processes, p25 per process; 5.4x at 20,000, so it
 *     grows with N).
 *
 * A LITERAL skip only. A parameterized one resolves against `params`, which the plan cache is
 * shared across, so the route would be chosen for one page and reused for another — `deferredRoute`
 * declines a parameterized window for exactly this reason.
 *
 * `skip === 0` is left to the general path rather than admitted as a no-op page: `dropVacuousPage`
 * already owns vacuous windows, and a second opinion about them here is a second thing to be wrong
 * about.
 *
 * `typeof proj.skip === 'number'` IS REDUNDANT AT RUNTIME and is kept because the TYPECHECKER
 * is what enforces it — mutation established that rather than my reading it. Replacing it with
 * `true` leaves all 23 tests in `skip-only-page.test.ts` green, because `{ param: 's' } > 0` is
 * already false, so the `> 0` test declines a parameterized skip on its own. It is not a survivor
 * to delete: `tsc` rejects that mutant with three errors (`'proj.skip' is possibly 'undefined'`,
 * `Operator '>' cannot be applied`, and the return type), so the guard has teeth in the gate that
 * actually runs on it. Item 475's rule — a surviving mutant means "redundant" as readily as
 * "untested", and the two have opposite fixes.
 *
 * A PURE FUNCTION WITH ITS OWN TEST because this is a route CHOICE, and a route choice is
 * answer-equivalent — so every mutant of it survives the differential tests
 * ([[perf-gate-needs-its-own-test]]). It is also what kept `detectNodeProjection` under the
 * complexity cap, which objected at 41 against 35 with the rule written inline.
 */
export const unsortedPageRoute = (proj: {
  // `unknown[]` because the AST's `SortItem` and the compiled `CSortItem` are different types and
  // both callers pass their own: only the LENGTH is read here, so narrowing further would buy a
  // cast at each call site and no safety.
  readonly orderBy?: readonly unknown[];
  readonly skip?: CountValue;
  readonly limit?: CountValue;
}): CountValue | null => {
  if ((proj.orderBy?.length ?? 0) > 0) {
    return 0;
  }

  if (proj.skip === undefined && proj.limit === undefined) {
    return 0;
  }

  return proj.limit === undefined && proj.skip !== undefined && proj.skip !== 0 ? proj.skip : null;
};
/**
 * The rows a rung produced, with item 1776's skip-only page applied — `0` being the no-page case.
 *
 * THE BOUND IS RESOLVED PER CALL, which is what lets a PARAMETERIZED page take a rung at all
 * (item 1778). `deferredRoute` and `outputColumnSorts` both decline a parameterized window, and
 * that is right for THEM: a `LIMIT $n` decides between a heap and a sort-and-slice, so the ROUTE
 * depends on the value while the plan cache is shared across params. A skip-only page has no such
 * dependence — every non-negative skip takes the same route and differs only in where the slice
 * lands — so the only thing that must wait for `params` is the number, and that waits here.
 *
 * AND THE VALUE IS ALREADY VALIDATED BY THE TIME THIS RUNS, which is the other half of why this
 * is safe rather than merely faster. `noteCountParam` registers a bound's `$param` at compile time
 * and `compile.ts` checks it eagerly before a row is produced — non-negative integer, bound at all
 * — so a negative or fractional bound raises `E_INVALID_VALUE` on EITHER route, and `rows.slice()`
 * here can never see the negative index that would silently return the LAST k rows. That check is
 * route-independent, so it protects a rung it was not written for; the tests pin it anyway.
 */
export const pageSlice = (rows: Row[], skip: CountValue, params: Params): Row[] => {
  const n = typeof skip === 'number' ? skip : (resolveCount(skip, params) ?? 0);

  return n > 0 ? rows.slice(n) : rows;
};
/** One `ORDER BY` key, resolved to the output column it names. */
export type ColSort = {
  col: string;
  descending: boolean;
  nullsFirst: boolean | undefined;
  /**
   * Item 3006: a HIDDEN sort column `sortGroupRows` fills as `propOf(row[from.col], from.prop)` before sorting and
   * deletes after — a key that is a property of the group's ELEMENT key. The comparators never read this field.
   */
  from?: { col: string; prop: string };
};

/**
 * A resolved sort, plus the window to apply AFTER it (item 610).
 *
 * `page` CARRIES AN UNRESOLVED, PARAMETERIZED WINDOW and is absent for a literal one (item
 * 1867). `skip`/`limit` stay NUMBERS so `sortRowsByColumns` and every other caller are untouched —
 * `reachability.ts` and `node-scan.ts`'s top-k arms build their own plans and never set this — and
 * `sortedRows` resolves it per call into exactly those two fields. Keeping the numeric pair as the
 * only thing the sort reads is what makes this additive rather than a signature change through
 * central code, which `executor-edits-perturb` prices in unrelated regressions.
 */
export type SortPlan = {
  sorts: readonly ColSort[];
  skip: number;
  limit: number | undefined;
  page?: { skip: CountValue; limit: CountValue | undefined };
};

/**
 * The column a rung's rows key item `i` by, as `outputColumnSorts` must see it (item 2921): the COMPILED name,
 * `alias ?? columnName(expr)` — the row key every rung writes, and the name the general path resolves an
 * `ORDER BY` name against (`core.ts`). Three rungs passed a `__col<i>` placeholder for an unaliased item
 * instead, which no row carries: harmless while no sort could name one, but item 2921's first cut resolved
 * `ORDER BY z.n` to `__col0`, read `undefined` from every row and returned UNSORTED pages.
 *
 * A COMPUTED unaliased item is named the generic `expr` (item 2919's open naming question), so `ORDER BY expr`
 * sorts by that item here exactly as it does on the general path: a variable named `expr` is shadowed by the
 * output column in both, and an earlier draft that kept the placeholder for computed items only made the rungs
 * decline what the general path answers the same way.
 */
export const sortableColumn = (item: { alias?: string; expr: Expr }): string =>
  item.alias ?? columnName(item.expr);

/**
 * The projection's `ORDER BY` as column sorts, or `null` to decline.
 *
 * `undefined` means there is no sort and the caller's streaming path applies unchanged — the three
 * outcomes are deliberately distinct, because "no sort" and "cannot take this sort" send the query
 * to different places.
 */
export const outputColumnSorts = (
  ret: Extract<Clause, { kind: 'return' }>,
  cols: readonly string[],
  /**
   * The caller's rows already evaluated EVERY item for EVERY row before any sort or window (item 2932): a GROUPED
   * projection, which computes each group's aggregates before it can rank them. Item 610's fault rule below is
   * about a projection that evaluates only the window's survivors, so it does not apply there: measured, the
   * general path RAISES for an aggregate that faults only in a group the window discards.
   */
  everyRowEvaluated = false,
): SortPlan | null | undefined => {
  const keys = ret.projection.orderBy;

  if (keys === undefined || keys.length === 0) {
    return undefined;
  }

  const { skip, limit } = ret.projection;
  const windowed = skip !== undefined || limit !== undefined;
  /**
   * A PARAMETERIZED WINDOW IS NOW ADMITTED, AND THIS USED TO DECLINE IT (item 1867). The
   * reason it gave was that *"resolving it would make the route depend on a binding the plan is
   * cached across"* — and the plan cache really is shared that way (`planCache` is a
   * `WeakMap<Query, Plan>` keyed on the AST, which `parseCache` keys by TEXT), so that concern is
   * about the right thing. **It just does not apply here.**
   *
   * The route this function picks is "rung, then sort, then slice". Whether the SORT uses a heap or
   * a full sort is decided inside `sortRowsByColumns` **at run time**, against the actual
   * `rows.length` — so no compile-time choice depends on the bound, and the only thing that has to
   * wait for `params` is the number. `sortedRows` waits for it, exactly as `pageSlice` does for
   * item 1778's skip-only page.
   *
   * AND THE DISTINCTION FROM THE TOP-K RUNGS IS LOAD-BEARING, because they share this one's
   * stated reason and do NOT share its verdict. `deferredRoute` and `deferredSortedNodeWalk` pick
   * the HEAP at compile time and size it from the bound, so for them the route genuinely does
   * depend on the value and `typeof limit !== 'number'` must stay. Two gates, one reason between
   * them, one of which was overstated.
   *
   * THE COST OF THE REFUSAL, measured at item 1866: a literal page took the rung and a
   * parameterized one took NONE — `projection` family 31.6 ms against 3.0 with `ORDER BY`
   * deleted, **10.5x** — and `OFFSET $skip LIMIT $n` is what every paginated endpoint sends, while
   * the literal spelling it admitted is one no application writes.
   */
  const paramWindow =
    (skip !== undefined && typeof skip !== 'number') ||
    (limit !== undefined && typeof limit !== 'number');

  // A WINDOW RIDES A SORT only when no projected item can fault (item 610). With a window the
  // general path projects only the survivors, so an item that faults on a discarded row never
  // raises there — item 604 measured both engines returning a row for
  // `RETURN CAST(a.s AS INTEGER) AS x, a.n AS k ORDER BY k LIMIT 1` while the same query without
  // the window raises on both. If nothing can fault, projecting every row cannot differ.
  //
  // `LIMIT 0` is refused for SPEED, not correctness, and mutation says so: a mutant admitting it
  // SURVIVES. The correctness worry does not apply here — `applyProjection` returns `[]` before
  // projecting, but so does the slice below, and no admitted item can fault anyway, so both paths
  // answer `[]`. What the clause avoids is doing the work: sorting every row to return none.
  // Keeping a guard whose removal is answer-equivalent is the same call item 601 made, and it is
  // labelled as the perf guard it is rather than borrowing the raise-parity argument above.
  /**
   * `limit === 0` is still refused for SPEED, and it is only ASKABLE of a literal — a `$n` that
   * happens to be 0 reaches the slice and answers `[]` there, which the comment below says is the
   * same answer by a slower road. The fault rule applies to BOTH window kinds and is unchanged.
   */
  if (
    windowed &&
    (limit === 0 ||
      (!everyRowEvaluated && !ret.projection.items.every((it) => cannotFault(it.expr))))
  ) {
    return null;
  }

  // `ORDER BY <the expression a projected item already computes>` IS `ORDER BY <its alias>`,
  // and the two spellings were costing different amounts (item 642). `sortsOnOutputNames`
  // admits only a `var` naming a projected column, so `RETURN n.k AS c ORDER BY n.k` fell to
  // the general path while `… ORDER BY c` took this one — measured at 1,000,000 rows, min of 9,
  // four alternated rounds, against a null control reading 0.99x:
  //
  //   ORDER BY c      84.85 ms
  //   ORDER BY n.k   164.71      1.94x
  //
  // Item 144 recorded this pair as FLAT and added it as the spelling "that already works", to
  // localise its COMPUTED sibling's 1.72x to the substitution. That sibling has since converged
  // (1.01x) and this one opened up, so the fast path reached the alias and never reached the
  // expression — this repo's named bug class.
  //
  // RESTRICTED TO `prop`, for two reasons rather than caution. Its shape is flat
  // (`{kind, variable, key}`), so "the same expression" is an exact comparison and not a
  // general AST deep-equal that would silently go stale as `Expr` grows. And a property read
  // CANNOT FAULT — it yields null for an absent key — so substituting it cannot disturb the
  // windowed-sort fault rule above (item 610), which a computed key could.
  const aliasOf = (e: Expr): string | undefined => {
    if (e.kind !== 'prop') {
      return undefined;
    }

    const { variable, key } = e;
    const i = ret.projection.items.findIndex(
      (it) => it.expr.kind === 'prop' && it.expr.variable === variable && it.expr.key === key,
    );

    // AN UNALIASED ITEM TOO, by its column (item 2921): `RETURN z.n ORDER BY z.n` matched no ALIASED item,
    // the key stayed an expression, the check below declined, and `compileLinear` built NO rung (1.77 s at
    // three hops) while `RETURN z.n AS n ORDER BY n` took `chainOrderedProjection`. `cols[i]` is item `i`'s
    // ROW KEY in every caller (`sortableColumn` above for the three that used a `__col<i>` placeholder).
    return i < 0 ? undefined : (ret.projection.items[i].alias ?? cols[i]);
  };

  const resolved: SortItem[] = keys.map((k) => {
    const alias = aliasOf(k.expr);

    return alias === undefined ? k : { ...k, expr: { kind: 'var', name: alias } };
  });

  if (!resolved.every((k) => k.expr.kind === 'var' && cols.includes(k.expr.name))) {
    return null;
  }

  const out: ColSort[] = [];

  for (const k of resolved) {
    // The check above has already established that every key is a `var` naming one of `cols`;
    // this re-test is the TYPE NARROWING, not a second check of the rule. An `Expr` union has no
    // `name` until narrowed, and asserting past that would be indistinguishable to a reader from
    // a missing test.
    if (k.expr.kind === 'var') {
      out.push({ col: k.expr.name, descending: k.descending, nullsFirst: k.nullsFirst });
    }
  }

  return {
    sorts: out,
    // A PARAMETERIZED window leaves these two at their no-window values and travels in `page`,
    // which `sortedRows` resolves per call. A literal one is narrowed here and carries no `page`,
    // so every other caller of `sortRowsByColumns` sees exactly what it saw before.
    skip: typeof skip === 'number' ? skip : 0,
    limit: typeof limit === 'number' ? limit : undefined,
    ...(paramWindow ? { page: { skip: skip ?? 0, limit } } : {}),
  };
};

/**
 * THE FIRST `cap` ROWS of the sorted order, without sorting the rest.
 *
 * `sortRowsByColumns` full-sorted every row and sliced, so `ORDER BY a LIMIT 5` over 200,000 rows
 * paid an O(n log n) sort to emit five (item 701). The general path has had a bounded heap since
 * item 425 — but these queries never reach it: `detectNodeProjection` takes them first, which is
 * why instrumenting `applyProjection` at item 700 found its top-k firing zero times.
 *
 * THE ANSWER MUST BE THE FULL SORT'S, ROW FOR ROW. `Array.prototype.sort` is stable, so the sliced
 * full sort breaks ties by ARRIVAL ORDER, and tie order is observable between the engines (item
 * 605). `rows` is in arrival order here, so the row's INDEX is its arrival index — unlike the
 * `applyProjection` heap, which has to carry one alongside, because it evicts from a permuted
 * array. Adding `x < y` as the final tiebreak makes the heap's order the full sort's total order,
 * and selecting the least `cap` under a total order yields exactly the sort's first `cap`.
 *
 * `compareSort` stays the one comparator, for the reason `sortRowsByColumns` gives.
 */
const boundedTopRows = (rows: Row[], sorts: readonly ColSort[], cap: number): Row[] => {
  const one = sorts.length === 1 ? sorts[0] : undefined;
  const cmpRows = (a: Row, b: Row): number => {
    if (one !== undefined) {
      return compareSort(a[one.col], b[one.col], one.descending, one.nullsFirst);
    }

    for (const s of sorts) {
      const c = compareSort(a[s.col], b[s.col], s.descending, s.nullsFirst);

      if (c !== 0) {
        return c;
      }
    }

    return 0;
  };
  // A MAX-heap of row indices: the root is the worst row kept, which is the one a candidate has
  // to beat. Indices rather than rows because the index is also the tiebreak.
  const h: number[] = [];
  const less = (x: number, y: number): boolean => {
    const c = cmpRows(rows[x], rows[y]);

    return c !== 0 ? c < 0 : x < y;
  };
  const siftUp = (from: number) => {
    let i = from;

    while (i > 0) {
      const parent = (i - 1) >> 1;

      if (!less(h[parent], h[i])) {
        break;
      }

      const t = h[parent];
      h[parent] = h[i];
      h[i] = t;
      i = parent;
    }
  };
  const siftDown = () => {
    let i = 0;

    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;

      if (l < h.length && less(h[m], h[l])) {
        m = l;
      }

      if (r < h.length && less(h[m], h[r])) {
        m = r;
      }

      if (m === i) {
        break;
      }

      const t = h[m];
      h[m] = h[i];
      h[i] = t;
      i = m;
    }
  };

  for (let i = 0; i < rows.length; i += 1) {
    if (h.length < cap) {
      h.push(i);
      siftUp(h.length - 1);
    } else if (less(i, h[0])) {
      h[0] = i;
      siftDown();
    }
  }

  h.sort((x, y) => {
    if (less(x, y)) {
      return -1;
    }

    return less(y, x) ? 1 : 0;
  });

  return h.map((i) => rows[i]);
};

/**
 * THE FIRST `cap` ITEMS of the sorted order for a KEYED sequence, without sorting the rest.
 *
 * The twin of `boundedTopRows`, for callers that hold opaque items plus a key FUNCTION rather than
 * rows with resolved columns — specifically the statement-position `<order by and page statement>`,
 * which sorts the working BINDING table. That clause full-sorted every binding and sliced, so
 * `MATCH (n:P) ORDER BY n.k LIMIT 10` over 200,000 rows measured **62.4 ms against 9.5** for the
 * clause-position spelling of the same query (item 868) — a 6.6x gap between two ways of writing
 * one thing, which the TS spelling probe flagged the moment the group was added.
 *
 * Two costs go, not one: the O(n log n) sort becomes O(n log cap), and a loser is discarded as soon
 * as it is compared, so only `cap` key arrays are retained instead of one per row. Keys are still
 * evaluated for every item — nothing here knows which will win — so that part is unavoidable.
 *
 * THE ANSWER MUST BE THE FULL SORT'S, ITEM FOR ITEM, including ties: `Array.prototype.sort` is
 * stable, so the sliced full sort breaks ties by ARRIVAL ORDER, and tie order under `ORDER BY` is
 * OBSERVABLE between the engines (item 605). The arrival index is therefore carried as the final
 * tiebreak, which makes the heap's order total and selecting the least `cap` under a total order
 * yield exactly the sort's first `cap`. `compareSort` stays the one comparator, so DESC and NULLS
 * placement cannot drift from native.
 */
export const boundedTopKeyed = <T>(
  items: readonly T[],
  keyAt: (item: T, i: number) => unknown,
  sorts: readonly { readonly descending: boolean; readonly nullsFirst?: boolean | undefined }[],
  cap: number,
): T[] => {
  type Kept = { item: T; keys: unknown[]; at: number };
  // ONE KEY AT A TIME rather than an array per item (item 1064). The signature used to be
  // `keysOf: (item) => readonly unknown[]`, so EVERY candidate allocated an array — and the loop
  // boxed every candidate into a `Kept` as well, for `n` items to keep `cap`. Over 200,000
  // vertices that was ~5 ms of pure allocation: a top-10 through this helper measured 11.97 ms
  // against 6.65 for a hand-rolled heap over a flat key array, and the gap was the boxing, not
  // the heap. Now a LOSER is compared without being boxed and only a winner is materialized.
  const keysOf = (item: T): unknown[] => sorts.map((_, i) => keyAt(item, i));
  const cmp = (a: Kept, b: Kept): number => {
    // An index loop (item 3535): `sorts.entries()` built an `[i, spec]` array per COMPARISON, several per sift.
    for (let i = 0; i < sorts.length; i += 1) {
      const spec = sorts[i];
      const c = compareSort(a.keys[i], b.keys[i], spec.descending, spec.nullsFirst);

      if (c !== 0) {
        return c;
      }
    }

    // Arrival order, so the heap's order is the stable sort's total order.
    return a.at - b.at;
  };
  // A MAX-heap: the root is the worst item kept, the one a candidate has to beat.
  const h: Kept[] = [];
  const siftUp = (from: number) => {
    let i = from;

    while (i > 0) {
      const parent = (i - 1) >> 1;

      if (cmp(h[parent], h[i]) >= 0) {
        break;
      }

      const t = h[parent];
      h[parent] = h[i];
      h[i] = t;
      i = parent;
    }
  };
  const siftDown = () => {
    let i = 0;

    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;

      if (l < h.length && cmp(h[m], h[l]) < 0) {
        m = l;
      }

      if (r < h.length && cmp(h[m], h[r]) < 0) {
        m = r;
      }

      if (m === i) {
        break;
      }

      const t = h[m];
      h[m] = h[i];
      h[i] = t;
      i = m;
    }
  };

  // A candidate is compared against the root WITHOUT being boxed: `keyAt` is called at most once
  // per sort level, exactly as the old `keysOf` was, and nothing is allocated unless it wins.
  // An INDEXED loop and no `sorts.entries()`, unlike `cmp` above. This runs once per CANDIDATE —
  // `cmp` only runs O(cap log cap) times — and `entries()` allocates an iterator and a tuple per
  // call, which at 200,000 candidates measured ~2 ms of the shape's total.
  const beatsRoot = (item: T, at: number): boolean => {
    const [root] = h;

    for (let i = 0; i < sorts.length; i += 1) {
      const spec = sorts[i];
      const c = compareSort(keyAt(item, i), root.keys[i], spec.descending, spec.nullsFirst);

      if (c !== 0) {
        return c < 0;
      }
    }

    // REDUNDANT TODAY, and mutation says so rather than my reading it: a mutant returning `false`
    // here SURVIVES. Candidates arrive in increasing `at` and every kept item was seen earlier, so
    // a candidate's arrival index is always GREATER than the root's and this can never be true. It
    // stays as the statement of intent, and as the thing that fails loudly if this is ever fed
    // items out of arrival order — the same call the engine makes elsewhere for a guard whose
    // removal changes no answer (item 475's rule: a survivor means "redundant" as readily as
    // "untested", and the two have opposite fixes). `cmp` below is where the tiebreak is
    // load-bearing: it orders the KEPT items, which the heap holds in no particular order.
    return at < root.at;
  };

  for (let at = 0; at < items.length; at += 1) {
    const item = items[at];

    if (h.length < cap) {
      h.push({ item, keys: keysOf(item), at });
      siftUp(h.length - 1);
    } else if (beatsRoot(item, at)) {
      // Item 3535: the root is overwritten IN PLACE, its own keys array refilled (`keysOf`'s reads, one per sort).
      // A fresh entry and keys array per replacement was ~2 objects per item on a page whose input runs against its
      // order: `MATCH (n:P) RETURN n.n AS x ORDER BY x DESC LIMIT 5` read 23 ms and 1.5M objects against ASC's 5.5.
      const [root] = h;

      root.item = item;
      root.at = at;

      for (let i = 0; i < sorts.length; i += 1) {
        root.keys[i] = keyAt(item, i);
      }

      siftDown();
    }
  }

  h.sort(cmp);

  return h.map((k) => k.item);
};

/**
 * Sort rows by resolved output columns, IN PLACE.
 *
 * Goes through `compareSort`, the engine's own comparator, whose doc states "the Rust
 * `compare_sort` matches" — so DESC and the NULLS placement cannot drift from native, and a second
 * comparator is the one thing byte-identity cannot survive.
 *
 * `Array.prototype.sort` is STABLE, so ties keep the caller's arrival order. That is load-bearing
 * rather than incidental: tie order under `ORDER BY` is OBSERVABLE between the engines — item 605
 * measured TS and native agreeing exactly over a fixture with 20 ties per group — so a caller may
 * only use this if it produces rows in the same order the general path would. A walk that reorders
 * rows deliberately (`farDrivenHopWalk`) must therefore decline the sort rather than sort here.
 */
/**
 * `params` IS REQUIRED, AND THAT IS THE POINT (item 1867). A parameterized window travels on
 * `plan.page` and has to be resolved per call; the first cut of that change made `page` an OPTIONAL
 * field resolved only in `sortedRows`, and `node-scan.ts` calls this function DIRECTLY — so the
 * window was silently dropped and `ORDER BY x LIMIT $n` returned **600 rows where 5 were
 * expected**. A wrong answer, caught by the suite rather than by review.
 *
 * Making the argument required turns a missed call site into a COMPILE ERROR instead of a dropped
 * window. A caller with no parameterized window may pass `{}`; the resolution below is a no-op for
 * a literal plan, which carries no `page` at all.
 */
/**
 * Item 3006: `sortRowsByColumns` with HIDDEN columns — a `ColSort` carrying `from` sorts on `propOf(row[from.col],
 * from.prop)`, a property of an ELEMENT column, filled before the sort and deleted after, so the shared comparators
 * never see the field. Without such a sort it is `sortRowsByColumns` exactly.
 */
/**
 * Item 3094: `outputColumnSorts` plus HIDDEN keys — a key that is a property of a BARE ELEMENT output column
 * (`RETURN z ORDER BY z.n`) becomes a `ColSort` with `from` (item 3006), filled from the element. The window and
 * fault rules are `outputColumnSorts`' own, asked through a twin whose only key is the first output column. `null`
 * for any other key.
 */
/** Item 3111: the hidden column name standing for an unprojected ELEMENT `variable` itself in a `ColSort.from`. */
export const elementColumn = (variable: string): string => `\u0000element:${variable}`;

export const elementPropSorts = (
  ret: Extract<Clause, { kind: 'return' }>,
  cols: readonly string[],
  /** Item 3581: `outputColumnSorts`' own `everyRowEvaluated`, passed to the twin (a caller's can-raise proof). */
  everyRowEvaluated = false,
): SortPlan | null => {
  const keys = ret.projection.orderBy;
  const { items } = ret.projection;

  if (keys === undefined || keys.length === 0 || cols.length === 0) {
    return null;
  }

  const twin = outputColumnSorts(
    {
      ...ret,
      projection: {
        ...ret.projection,
        orderBy: [{ expr: { kind: 'var', name: cols[0] }, descending: false }],
      },
    },
    cols,
    everyRowEvaluated,
  );

  if (twin === null || twin === undefined) {
    return null;
  }

  const sorts: ColSort[] = [];

  for (const [i, k] of keys.entries()) {
    const { expr, descending, nullsFirst } = k;

    if (expr.kind === 'var' && cols.includes(expr.name)) {
      sorts.push({ col: expr.name, descending, nullsFirst });
      continue;
    }

    if (expr.kind !== 'prop') {
      return null;
    }

    const same = items.findIndex(
      (it) =>
        it.expr.kind === 'prop' && it.expr.variable === expr.variable && it.expr.key === expr.key,
    );
    const element = items.findIndex(
      (it) => it.expr.kind === 'var' && it.expr.name === expr.variable,
    );

    if (same >= 0) {
      sorts.push({ col: items[same].alias ?? cols[same], descending, nullsFirst });
    } else if (element >= 0) {
      sorts.push({
        col: `\u0000sort${i}`,
        descending,
        nullsFirst,
        from: { col: cols[element], prop: expr.key },
      });
    } else if (
      items.every((it) => [...freePredicateVars(it.expr)].every((n) => n === expr.variable))
    ) {
      // Item 3111: a property of an element the output READS but does not project (`RETURN z.k ORDER BY z.n`). The
      // key is filled from the element itself, which only a caller that binds it can do: `elementColumn` names it, and
      // `orderedLevelRows` accepts it for its own far variable alone.
      sorts.push({
        col: `\u0000sort${i}`,
        descending,
        nullsFirst,
        from: { col: elementColumn(expr.variable), prop: expr.key },
      });
    } else {
      return null;
    }
  }

  return { ...twin, sorts };
};

export const sortRowsWithHidden = (rows: Row[], plan: SortPlan, params: Params): Row[] => {
  const hidden = plan.sorts.filter((s) => s.from !== undefined);

  if (hidden.length === 0) {
    return sortRowsByColumns(rows, plan, params);
  }

  for (const row of rows) {
    for (const { col, from } of hidden) {
      row[col] = propOf(row[from!.col], from!.prop);
    }
  }

  const sorted = sortRowsByColumns(rows, plan, params);

  for (const row of sorted) {
    for (const { col } of hidden) {
      delete row[col];
    }
  }

  return sorted;
};

export const sortRowsByColumns = (rows: Row[], plan: SortPlan, params: Params): Row[] => {
  /**
   * THE PARAMETERIZED WINDOW IS RESOLVED AND THE FUNCTION RE-ENTERED, rather than resolved
   * inline — and that shape is MEASURED, not stylistic. The first cut destructured `page` and ran
   * two ternaries at the top of this function, which EVERY projection rung calls. The literal
   * controls moved the wrong way for it: `OFFSET 100 LIMIT 20` went **0.68 -> 1.00 ms (1.47x
   * SLOWER)** and `LIMIT 20` 0.40 -> 0.46, while the parameterized arms won 3.35-4.21x. That is
   * `executor-edits-perturb` and `pull-alignment-is-load-bearing` in one: an edit to central code
   * costs the rows it does not claim.
   *
   * With the branch here, a literal plan pays ONE `!== undefined` test and then runs the body it
   * always ran, below, byte for byte. The recursion terminates immediately: the resolved plan
   * carries no `page`.
   */
  if (plan.page !== undefined) {
    return sortRowsByColumns(
      rows,
      {
        sorts: plan.sorts,
        // `?? 0` IS REDUNDANT AT RUNTIME and is kept because the TYPECHECKER enforces it —
        // mutation established that rather than my reading it. `page.skip` is built as
        // `skip ?? 0`, so it is never `undefined`, and `resolveCount` returns `undefined` only
        // for an `undefined` input; a mutant making this `?? 1` therefore SURVIVES. It is not a
        // survivor to delete: `resolveCount` returns `number | undefined` and `SortPlan.skip` is
        // `number`, so `tsc` rejects its removal. Exactly the case this file already documents
        // for `typeof proj.skip === 'number'`, and item 475's rule — a surviving mutant means
        // "redundant" as readily as "untested", and the two have opposite fixes.
        skip: resolveCount(plan.page.skip, params) ?? 0,
        limit: resolveCount(plan.page.limit, params),
      },
      params,
    );
  }

  const { sorts, skip, limit } = plan;

  if (sorts.length === 0) {
    return rows;
  }

  // A SMALL WINDOW SELECTS RATHER THAN SORTS (item 701). The heap is O(n log cap) against the
  // sort's O(n log n), so it only wins while `cap` is a small fraction of `n` and at `cap` near
  // `n` it is a slower way to sort everything. The `* 16` is the MEASURED crossover rather than a
  // guess: a cap sweep at 200,000 rows, alternated min-of-three, read 2.9x at 100, 3.2x at 1,000,
  // 2.1x at 5,000, 1.45x at 10,000 and 0.99x at 20,000 — so the heap stops paying at about `n/10`
  // and this admits to `n/16`, inside the win. A looser `* 8` was built first and measured 0.95x
  // on `LIMIT 20,000`, which is the regression this constant exists to keep out.
  /**
   * A ZERO LIMIT IS ANSWERED HERE, AND IT HAS TO BE (item 1867). `outputColumnSorts` refuses a
   * LITERAL `LIMIT 0` at compile time, and its note calls that guard "SPEED, not correctness" on
   * the grounds that a mutant admitting it SURVIVES — which was true while the only way in was the
   * slice below, where `slice(skip, skip)` is `[]`. A PARAMETERIZED `LIMIT $n` cannot be refused at
   * compile time, so `n = 0` now reaches this line, and it took the heap with `cap = 0`:
   * `boundedTopRows` then read `h[0]` of an EMPTY heap and threw `undefined is not an object`.
   *
   * A crash, not a wrong answer, and caught by `param-page-rung.test.ts` rather than by review. The
   * window is empty, so the answer is `[]` without sorting anything.
   */
  if (limit === 0) {
    return [];
  }

  if (limit !== undefined && (skip + limit) * 16 <= rows.length) {
    return boundedTopRows(rows, sorts, skip + limit).slice(skip);
  }

  // ONE sort key, which is the common case, gets a comparator with NO LOOP and no per-call
  // property reads. That is the whole of this optimization: hoisting the spec out of the
  // MULTI-key loop as well was built, measured at 1.00-1.02x against the pre-change dist
  // alternated in one process, and reverted -- it also cost three array allocations per sort
  // call, which a small result set pays and never earns back.
  //
  // `compareSort` is deliberately untouched: it is the one comparator, byte-identical to the
  // Rust `compare_sort`, and a second derivation of "which row sorts first" is the one thing
  // byte-identity cannot survive.
  const sorted =
    sorts.length === 1
      ? ((): Row[] => {
          const [{ col, descending, nullsFirst }] = sorts;

          // A COLUMN OF ONE TYPE WITH NO NULLS SORTS WITH THE DEAD BRANCHES GONE (item 1711):
          // ~1.45x on a 1,000,000-row STRING sort. The scan decides it once; `compareSort` is
          // still the comparator for every column it declines; and the reduction is exact rather
          // than a second derivation. The module's note carries the numbers and the refuted
          // warm-up explanation -- read it before changing the scan.
          //
          // THIS SAID "~1.06x on a numeric one" AND "why the numeric arm is KEPT", AND BOTH
          // WERE WRONG (item 1808). `SortColumnKind` is `'string' | 'generic'`: there is no
          // numeric arm. It was built, measured six times across four runs (0.93x-1.18x,
          // straddling 1.0) and DROPPED, which the module says in terms. A call-site comment
          // claiming a code path that does not exist is the failure `CLOSED.md`'s heading rule
          // exists to prevent, one level down.
          const reduced = reducedRowComparator(sortColumnKind(rows, col), col, descending);

          if (reduced !== undefined) {
            return rows.sort(reduced);
          }

          return rows.sort((a, b) => compareSort(a[col], b[col], descending, nullsFirst));
        })()
      : rows.sort((a, b) => {
          for (const s of sorts) {
            const c = compareSort(a[s.col], b[s.col], s.descending, s.nullsFirst);

            if (c !== 0) {
              return c;
            }
          }

          return 0;
        });

  // THE WINDOW IS APPLIED AFTER THE SORT, which is the order the query means and the order the
  // general path uses. Only reached when `outputColumnSorts` admitted it — no item can fault, so
  // projecting every row and slicing is the same answer the top-k path gives.
  return skip === 0 && limit === undefined
    ? sorted
    : sorted.slice(skip, limit === undefined ? undefined : skip + limit);
};

/** A fast path that produces rows, or hands the query back at run time. */
export type RowsProducer = (graph: Graph, params: Params) => Row[] | null;

/**
 * Wrap a rows producer so its output is sorted, or return it unchanged when there is no sort.
 *
 * ONE WRAPPER AROUND WHICHEVER WALK IS CHOSEN, rather than a sort inside each builder: a detector
 * with three exits is exactly where one of them quietly misses the sort, and that failure returns
 * plausible rows in the wrong order.
 *
 * The run-time null is passed THROUGH. A `RowsProducer` may decline per call — the hop walks hand
 * the query back when a per-call test fails, not only at compile time — and sorting that would
 * answer a declined walk with an empty result instead of letting the general path run.
 */
export const sortedRows = (
  inner: RowsProducer | null,
  plan: SortPlan | undefined,
): RowsProducer | null => {
  if (inner === null || plan === undefined) {
    return inner;
  }

  return (graph, params) => {
    const rows = inner(graph, params);

    return rows === null ? null : sortRowsByColumns(rows, plan, params);
  };
};
/**
 * The same wrapper for item 1776's SKIP-ONLY PAGE: drop the first `skip` rows a rung produced, or
 * return it unchanged when there is no such page (`skip === 0`).
 *
 * IT IS THE CALLER'S JOB TO HAVE FORCED AN ORDER THIS MAY BE SLICED. A sort is
 * order-INVARIANT in the sense that matters here — it decides the order itself — while a skip
 * INHERITS whichever order the walk produced, so slicing a walk whose visit order differs from the
 * general path's returns different ROWS, not merely different order. For the hop rung that means
 * the START-DRIVEN walk, whose order `detectHopProjection`'s own `forceStartDriven` doc records as
 * the general path's, measured in both engines at item 551.
 *
 * ONE WRAPPER AROUND WHICHEVER WALK IS CHOSEN, and the run-time null passed THROUGH, both for the
 * reasons `sortedRows` states above: a detector with four exits is exactly where one of them
 * quietly misses the page, and a declined walk must stay declined rather than answering `[]`.
 */
export const pagedRows = (inner: RowsProducer | null, skip: CountValue): RowsProducer | null => {
  if (inner === null || skip === 0) {
    return inner;
  }

  return (graph, params) => {
    const rows = inner(graph, params);

    return rows === null ? null : pageSlice(rows, skip, params);
  };
};

/**
 * A `RETURN` clause with its sort and window removed — item 1827, shared since item 1849.
 *
 * THE SORT IS STRIPPED FROM BOTH THE AST AND THE COMPILED CLAUSE. An ordered rung gates on the
 * AST projection (`plainRowProjection` refuses an `orderBy`) and builds rows from the compiled one,
 * so leaving either in place would make the base detector decline the shape it is being handed.
 *
 * IT LIVES HERE BECAUSE THREE RUNGS NOW USE IT. `chain-projection` and `hop2-projection` each
 * carried their own copy, which is item 1832's near-twin hazard: two identical helpers that must
 * stay identical, with nothing to make a drift loud. `outputColumnSorts` and `sortedRows` — the
 * other two halves of the same trick — already live here.
 *
 * At MODULE SCOPE because it captures nothing: `consistent-function-scoping` is right that a
 * closure rebuilt per compile buys nothing, and `ts-closure-size-is-load-bearing` records that
 * closure shape in this package is not free.
 */
export const withoutSortOrWindow = <T extends Clause | CClause>(c: T): T =>
  c.kind === 'return'
    ? {
        ...c,
        projection: { ...c.projection, orderBy: undefined, skip: undefined, limit: undefined },
      }
    : c;

/**
 * A `RETURN` clause with its `DISTINCT` removed — item 1853.
 *
 * The sibling of {@link withoutSortOrWindow}, and used the same way: hand a base detector the
 * clause it would accept, then post-process what it produced. Here the post-processing is
 * `distinctRows`, so the dedupe keeps using the ONE definition of distinct in this engine rather
 * than growing a second one (items 1561/1562 each shipped a silent answer change in that area).
 */
export const withoutDistinct = <T extends Clause | CClause>(c: T): T =>
  c.kind === 'return' ? { ...c, projection: { ...c.projection, distinct: false } } : c;
