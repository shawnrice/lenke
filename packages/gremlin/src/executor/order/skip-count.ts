/**
 * Item 3170: `<pure prefix>.skip(n).count()` (and the open-ended `range(n, -1)`) is `max(0, <prefix>.count() - n)`, and
 * the prefix count takes whatever rung counts it. `skip(n)` drops the first `n` traversers of a stream and passes the
 * rest, so the count after it is the prefix's count less `n`, floored at 0.
 *
 * `out().skip(10).count()` read 172 ms where `out().count()` takes a rung at ~1 at 200,000 vertices / fanout 8 — the
 * skip walked every traverser to drop ten of them.
 *
 * A `range` with a FINITE end is left alone: it already stops early (`range(5, 105).count()` read 0.1 ms), and counting
 * the whole prefix would be slower. LOCAL scope is a different operation and is refused, as is any prefix step outside
 * item 3151's `pure` set (a side effect, a mutation, a path read). The prefix's count goes through `run`, so a prefix
 * that raises raises there; the split then DECLINES (catch → `undefined`) and the general path raises the same error.
 */
import type { Graph } from '@lenke/core';

import type { Plan, Predicate, Step } from '../../ast.js';
import { matches } from '../../predicates.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { planOf, pure } from '../branch/union-count-split.js';

const COUNT: Step = { kind: 'count' };

/** The number of leading traversers a GLOBAL open-ended skip drops, else `undefined`. */
const dropped = (step: Step | undefined): number | undefined => {
  if (
    step?.kind === 'skip' &&
    (step.scope ?? 'global') === 'global' &&
    bare(step, ['n', 'scope'])
  ) {
    return step.n;
  }

  if (
    step?.kind === 'range' &&
    (step.scope ?? 'global') === 'global' &&
    step.end < 0 &&
    bare(step, ['start', 'end', 'scope'])
  ) {
    return step.start;
  }

  return undefined;
};

export const skipCountSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const last = steps.at(-1);
  const n = dropped(steps.at(-2));
  const prefix = steps.slice(0, -2);

  if (
    n === undefined ||
    !Number.isSafeInteger(n) ||
    n < 0 ||
    last?.kind !== 'count' ||
    !bare(last) ||
    prefix.length === 0 ||
    !pure(prefix)
  ) {
    return undefined;
  }

  let out: unknown[];

  try {
    out = [...run(planOf([...prefix, COUNT]), graph)];
  } catch {
    return undefined;
  }

  const [c] = out;

  return out.length === 1 && typeof c === 'number' && Number.isSafeInteger(c)
    ? [Math.max(0, c - n)]
    : undefined;
};

/**
 * Item 3214: `<pure prefix>.constant(c).sum()` is `c · <prefix>.count()`, and NO ROW for an EMPTY prefix (a `sum` of no
 * values emits nothing, owner ruling Q1, item 3727; it was null until then, probed at item 3186), with the prefix count taken by whatever rung counts it. `constant(c)` maps
 * every traverser to `c`, so the sum is `c` added once per traverser. EXACT ONLY for a safe-integer `c` (not `-0`) with
 * a safe-integer product: anything else declines to the general path. `out().constant(1).sum()` walked every traverser
 * (170 ms at 200,000 vertices / fanout 8) where `out().count()` takes a rung at ~0.
 */
export const constantSumSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const [constant, sum] = steps.slice(-2);
  const prefix = steps.slice(0, -2);
  const c = constant?.kind === 'constant' ? constant.value : undefined;

  if (
    sum?.kind !== 'sum' ||
    !bare(sum) ||
    constant?.kind !== 'constant' ||
    typeof c !== 'number' ||
    !Number.isSafeInteger(c) ||
    Object.is(c, -0) ||
    prefix.length === 0 ||
    !pure(prefix)
  ) {
    return undefined;
  }

  let out: unknown[];

  try {
    out = [...run(planOf([...prefix, COUNT]), graph)];
  } catch {
    return undefined;
  }

  const [n] = out;

  if (out.length !== 1 || typeof n !== 'number' || !Number.isSafeInteger(n)) {
    return undefined;
  }

  // An EMPTY prefix sums nothing: no row (owner ruling Q1, item 3727; TinkerPop `inject().sum()` is `[]`).
  if (n === 0) {
    return [];
  }

  return Number.isSafeInteger(c * n) ? [c * n] : undefined;
};

/**
 * Item 3488: `V()[.hasLabel(L)].<one or more vertex hops>.path()[.by(<key | token>)…].count(local).sum()` is `(hops + 1) ·
 * <the chain>.count()`. A vertex-hop path holds the start and one element per hop, and a key or token `by` maps each to
 * ONE value (a missing key maps to `null`, probed: `[[1, null, 3]]`; a TRAVERSAL `by` is refused, since it can raise on an
 * element and the generic pipeline must raise it), so `count(local)` is the path's length on every
 * traverser. The chain's count goes through `run`, so whatever rung counts it answers; an EMPTY chain declines (the
 * generic empty `sum` answers it: no row since owner ruling Q1, item 3727), as does an unsafe product. Census AY1 `hasLabel(Q).out().out().path().by(n)
 * .count(local).sum()` read 1,948 ms: every traverser built and counted a path.
 */
/**
 * Item 3503: a global sort directly before a `sum` / `mean` only changes the ORDER the values are added in, which item
 * 2401's owner ruling (engine-agnostic; Gremlin since item 2408) puts under the precision contract: a re-associated
 * float sum is within it, and over safe integers it is exact. So the plan runs WITHOUT the sort:
 *
 * a global `order()` right after `values(…)`, bare or with one IDENTITY `by`. `order().by(k).values(k)` needs no case
 * of its own: a normalization has already turned it into `values(k).order().by(identity)`, and a separate case for it
 * was never reached through `run` (a logged probe), so it came out (item 1016).
 *
 * THE ERROR IS KEPT EXACT, which a plan-time rewrite could not do: `sum` raises at the first non-number IN STREAM
 * ORDER, naming its type, so two non-number types would raise differently sorted and unsorted. The unsorted run is
 * therefore tried, and ANY throw declines to the generic sorted path, which raises its own error. Census R10
 * `out().values(n).order().sum()` read 691 ms and Q20 `out().order().by(n).values(n).sum()` 773 (200,000 vertices /
 * fanout 8), against 5 for the unsorted sum; item 3233 left them OPEN on the reassociation question 2401 had settled.
 */
/**
 * A global `order()`, bare or with a single IDENTITY `by` (either direction). A normalization turns
 * `order().by(k).values(k)` into `values(k).order().by(identity)` before the split runs (census Q20 arrives that way).
 * The frontier it sorts needs no test: a sort over ELEMENTS raises, and so does the unsorted `sum` of elements, which
 * the split's catch declines (a `values`-frontier test survived its mutant, item 1016).
 */
const plainSort = (order: Step | undefined): boolean =>
  order?.kind === 'order' &&
  (order.scope ?? 'global') === 'global' &&
  bare(order, ['scope', 'desc', 'bys']) &&
  (order.bys === undefined || (order.bys.length === 1 && order.bys[0].kind === 'identity'));

export const orderSumSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const last = steps.at(-1);

  if (plan.readsPath || (last?.kind !== 'sum' && last?.kind !== 'mean') || !bare(last)) {
    return undefined;
  }

  const at = steps.length - 2;

  if (!plainSort(steps[at])) {
    return undefined;
  }

  try {
    return [...run(planOf([...steps.slice(0, at), ...steps.slice(at + 1)]), graph)];
  } catch {
    return undefined;
  }
};

export const pathCountSumSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const [pathStep, local, sum] = steps.slice(-3);
  const chain = steps.slice(0, -3);
  const [source, maybeLabel] = chain;
  const from = maybeLabel?.kind === 'hasLabel' && bare(maybeLabel, ['labels']) ? 2 : 1;
  const hops = chain.slice(from);

  if (
    source?.kind !== 'V' ||
    !bare(source) ||
    hops.length === 0 ||
    !hops.every(
      (h) => (h.kind === 'out' || h.kind === 'in' || h.kind === 'both') && bare(h, ['labels']),
    ) ||
    pathStep?.kind !== 'path' ||
    !(pathStep.bys ?? []).every((b) => b.kind === 'key' || b.kind === 'token') ||
    local?.kind !== 'count' ||
    local.scope !== 'local' ||
    !bare(local, ['scope']) ||
    sum?.kind !== 'sum' ||
    !bare(sum)
  ) {
    return undefined;
  }

  let out: unknown[];

  try {
    out = [...run(planOf([...chain, COUNT]), graph)];
  } catch {
    return undefined;
  }

  const [n] = out;

  if (out.length !== 1 || typeof n !== 'number' || !Number.isSafeInteger(n) || n === 0) {
    return undefined;
  }

  const total = (hops.length + 1) * n;

  return Number.isSafeInteger(total) ? [total] : undefined;
};

const REDUCERS = new Set(['count', 'sum', 'min', 'max', 'mean']);

/**
 * Item 3228: `<pure prefix>.<reducer>().is(P)…` runs `<prefix>.<reducer>()` through `run` (so whatever rung answers it
 * does) and applies each trailing `is` to what it emits, with `matches`, the test the `is` step itself applies. A global
 * reducer is a BARRIER that emits its result, so filtering that result afterwards is the generic order of work, for any
 * output length. A trailing `is` hid every reducer rung: `out().count().is(gt(0))` read 187 ms against `out().count()`'s
 * ~0, `out().values(n).max().is(gt(0))` 248 against 5.8 (200,000 vertices / fanout 8). A raising prefix declines, and
 * the general path raises the same error.
 */
export const reducerIsSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  let at = steps.length;

  while (at > 0 && steps[at - 1].kind === 'is' && bare(steps[at - 1], ['pred'])) {
    at -= 1;
  }

  const reducer = steps[at - 1];
  const prefix = steps.slice(0, at - 1);

  if (
    at === steps.length ||
    reducer === undefined ||
    !REDUCERS.has(reducer.kind) ||
    !bare(reducer) ||
    prefix.length === 0 ||
    !pure(prefix)
  ) {
    return undefined;
  }

  const preds = steps.slice(at).map((s) => (s as { pred: Predicate }).pred);
  let out: unknown[];

  try {
    out = [...run(planOf([...prefix, reducer]), graph)];
  } catch {
    return undefined;
  }

  return out.filter((v) => preds.every((p) => matches(p, v)));
};

/**
 * Item 3230: `<pure prefix>.label().dedup().count()` is the number of KEYS of `<prefix>.label().groupCount()`, which
 * item 3150's element tally answers. A label is a string or `null` (an unlabelled vertex), and `dedup`'s value key and
 * `groupCount`'s `groupKey` both identify equal strings and `null`, so distinct values and keys are the same set.
 * `out().label().dedup().count()` read 576 ms against the groupCount's 38 at 200,000 vertices / fanout 8. A raising
 * prefix, or a groupCount answering anything but one Map, declines.
 */
export const labelDedupeCountSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const [label, dedupe, count] = steps.slice(-3);
  const prefix = steps.slice(0, -3);

  if (
    label?.kind !== 'label' ||
    !bare(label) ||
    dedupe?.kind !== 'dedupe' ||
    !bare(dedupe) ||
    count?.kind !== 'count' ||
    !bare(count) ||
    prefix.length === 0 ||
    !pure(prefix)
  ) {
    return undefined;
  }

  let out: unknown[];

  try {
    out = [...run(planOf([...prefix, label, { kind: 'groupCount' }]), graph)];
  } catch {
    return undefined;
  }

  const [counts] = out;

  return out.length === 1 && counts instanceof Map ? [counts.size] : undefined;
};

/** Steps that read only the stream they are given, so they behave the same on a groupCount's one Map however it came. */
const TAIL_OK = new Set([
  'unfold',
  'selectColumn',
  'count',
  'sum',
  'min',
  'max',
  'mean',
  'is',
  'dedupe',
  // Item 3476: a LOCAL or global sort / slice of the one Map (`order(local).by(values, desc).limit(local, 10)`), each by
  // its own implementation. `out().out().groupCount().by(k).order(local).by(values, desc).limit(local, 10)` read 1,515
  // ms against the groupCount's 32: any trailing step outside this set ran the whole plan generically.
  'order',
  'take',
  'range',
  'tail',
]);

/** The fields each tail step may carry (any other field, a scope or a modulator, declines). */
const TAIL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  selectColumn: ['column'],
  is: ['pred'],
  order: ['key', 'desc', 'bys', 'scope', 'cap', 'tailCap'],
  take: ['n', 'scope'],
  range: ['start', 'end', 'scope'],
  tail: ['n', 'scope'],
};

/**
 * Item 3253: `<pure prefix>.groupCount()[.by(k)].<tail>` runs `<prefix>.groupCount()` through `run` (so the groupCount
 * rungs answer it) and the tail over its ONE Map, injected as a fresh start. A groupCount is a BARRIER that emits one
 * Map on a fresh traverser, so the tail sees the same single value either way. The tail is limited to steps that read
 * only that stream (`unfold`, `select(Column.*)`, the global reducers, `is`, `dedup`), each bare but for their own
 * fields; the plan must not read the path. A raising prefix or tail declines, so the generic path raises its own
 * error. `out().groupCount().by(k).unfold().count()` read 489 ms against the groupCount's ~32 (200,000 vertices /
 * fanout 8).
 */
export const groupCountTailSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const at = steps.findIndex((s) => s.kind === 'groupCount');
  const gc = steps[at];

  if (
    plan.readsPath ||
    at < 1 ||
    gc?.kind !== 'groupCount' ||
    !bare(gc, ['by', 'bys']) ||
    !pure(steps.slice(0, at))
  ) {
    return undefined;
  }

  const tail = steps.slice(at + 1);

  if (
    tail.length === 0 ||
    !tail.every((s) => TAIL_OK.has(s.kind) && bare(s, TAIL_FIELDS[s.kind] ?? []))
  ) {
    return undefined;
  }

  try {
    const counted = [...run(planOf([...steps.slice(0, at), gc]), graph)];
    const [map] = counted;

    if (counted.length !== 1 || !(map instanceof Map)) {
      return undefined;
    }

    return [...run(planOf([{ kind: 'inject', values: [map] }, ...tail]), graph)];
  } catch {
    return undefined;
  }
};

/**
 * Item 3266: `<pure prefix>.local(<pure body>.count()).sum()` is `<prefix>.<body>.count()` when the prefix yields
 * anything: `local(X.count())` emits exactly ONE number per traverser (X's count from it, 0 included), and summing those
 * counts the `X` results over the whole prefix, an integer, so the sum is exact. An EMPTY prefix differs: the `sum` of
 * nothing is NO ROW (owner ruling Q1, item 3727; `[null]` before it), the count `[0]`, so a zero total asks
 * `<prefix>.count()` which of the two it is. Both
 * runs go through `run`, where the count rungs answer them. `out().local(out().count()).sum()` read 908 ms (200,000
 * vertices / fanout 8). A raising prefix or body declines, so the generic path raises its own error.
 */
export const localCountSumSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const local = steps.at(-2);
  const sum = steps.at(-1);
  const prefix = steps.slice(0, -2);

  if (
    plan.readsPath ||
    prefix.length === 0 ||
    local?.kind !== 'local' ||
    !bare(local, ['plan', 'memo']) ||
    sum?.kind !== 'sum' ||
    !bare(sum) ||
    !pure(prefix)
  ) {
    return undefined;
  }

  const inner = local.plan.steps;
  const counted = inner.at(-1);
  const body = inner.slice(0, -1);

  if (counted?.kind !== 'count' || !bare(counted) || body.length === 0 || !pure(body)) {
    return undefined;
  }

  try {
    const [total] = [...run(planOf([...prefix, ...body, COUNT]), graph)];

    if (typeof total !== 'number' || !Number.isSafeInteger(total)) {
      return undefined;
    }

    if (total > 0) {
      return [total];
    }

    const [n] = [...run(planOf([...prefix, COUNT]), graph)];

    // An EMPTY prefix sums nothing: no row (Q1, item 3727). Otherwise every count was 0.
    if (typeof n !== 'number') {
      return undefined;
    }

    return n === 0 ? [] : [0];
  } catch {
    return undefined;
  }
};

/**
 * Item 3278: `<pure prefix>.coalesce(<pure X>, constant(0)).sum()` is `<prefix>.X.sum()` when X yields anything:
 * `coalesce` emits X's results when there are any and ONE `0` otherwise, and adding `0` leaves a sum bit-identical
 * (the same fold order, the zeros dropped), so the walk X's own sum rungs answer is the answer. The cases that differ
 * (owner ruling Q1, item 3727): an EMPTY prefix is no row both ways; a non-empty prefix whose X yields NOTHING anywhere
 * is `[0]` against X's no row, so no row asks `<prefix>.count()` which it is; and X yielding only NULLS declines, since
 * a fallback `0` may or may not have joined them. A `-0` total declines (the generic sum adds a
 * `0`, which turns `-0` into `0`), as does any non-number or raise, so the generic path answers. `out().coalesce(
 * out().values(n), constant(0)).sum()` read 5414 ms (200,000 vertices / fanout 8).
 */
export const coalesceZeroSumSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const coalesce = steps.at(-2);
  const sum = steps.at(-1);
  const prefix = steps.slice(0, -2);

  if (
    plan.readsPath ||
    prefix.length === 0 ||
    coalesce?.kind !== 'coalesce' ||
    !bare(coalesce, ['plans']) ||
    coalesce.plans.length !== 2 ||
    sum?.kind !== 'sum' ||
    !bare(sum) ||
    !pure(prefix)
  ) {
    return undefined;
  }

  const [x, fallback] = coalesce.plans;
  const [zero] = fallback.steps;

  if (
    fallback.steps.length !== 1 ||
    zero.kind !== 'constant' ||
    !Object.is(zero.value, 0) ||
    !bare(zero, ['value']) ||
    x.steps.length === 0 ||
    !pure(x.steps)
  ) {
    return undefined;
  }

  try {
    const summed = [...run(planOf([...prefix, ...x.steps, { kind: 'sum' }]), graph)];

    // X yielded NOTHING anywhere (no row, Q1 item 3727): every traverser fell back to `0`, so the sum is `0`, and an
    // empty prefix is no row itself.
    if (summed.length === 0) {
      const [n] = [...run(planOf([...prefix, COUNT]), graph)];

      if (typeof n !== 'number') {
        return undefined;
      }

      return n === 0 ? [] : [0];
    }

    const [total] = summed;

    if (typeof total === 'number') {
      return Object.is(total, -0) ? undefined : [total];
    }

    // A `null` total means X yielded only nulls, and whether some traverser ALSO fell back to `0` (making the sum `0`)
    // the total cannot say: the generic path answers.
    return undefined;
  } catch {
    return undefined;
  }
};

const EDGE_HOPS = new Set(['outE', 'inE', 'bothE']);

const EDGE_FILTERS = new Set(['has', 'hasKey', 'hasNot', 'hasLabel', 'hasId']);

/**
 * Item 3280: `<pure prefix ending on EDGES>.bothV().count()` is twice `<prefix>.count()`: `bothV` emits both endpoints
 * of every edge, a self-loop's vertex twice (probed: `a->a, a->b` gives `a, a, a, b`). The prefix must END on an edge
 * step (`outE` / `inE` / `bothE`, then only edge filters), because `bothV` on a VERTEX raises; it must be item 3151's
 * `pure` set, the plan must not read the path, and the count is exact (a safe integer). `outE().bothV().count()` read
 * 241 ms against the edge count's rung (200,000 vertices / fanout 8).
 */
export const bothVCountSplit = (
  plan: Plan,
  run: (plan: Plan, graph: Graph) => Iterable<unknown>,
  graph: Graph,
): unknown[] | undefined => {
  const { steps } = plan;
  const bothV = steps.at(-2);
  const count = steps.at(-1);
  const prefix = steps.slice(0, -2);
  let at = prefix.length - 1;

  while (at >= 0 && EDGE_FILTERS.has(prefix[at].kind)) {
    at -= 1;
  }

  if (
    plan.readsPath ||
    bothV?.kind !== 'bothV' ||
    !bare(bothV) ||
    count?.kind !== 'count' ||
    !bare(count) ||
    at < 1 ||
    !EDGE_HOPS.has(prefix[at].kind) ||
    !pure(prefix)
  ) {
    return undefined;
  }

  try {
    const [n] = [...run(planOf([...prefix, COUNT]), graph)];

    return typeof n === 'number' && Number.isSafeInteger(2 * n) ? [2 * n] : undefined;
  } catch {
    return undefined;
  }
};
