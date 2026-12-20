import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../../ast.js';
import { compareTotal } from '../../predicates.js';
import { assertMutuallyComparable, type GroupReducerKind } from '../aggregation.js';
import { groupOverWeighted, tallyWeightedGroupCount } from '../projection.js';
import { chainCsrFor } from '../routes/count-shortcut.js';
import { NO_VALUE } from '../runtime.js';

type HopStep = Extract<Step, { kind: 'out' | 'in' | 'both' }>;

/** One direction's slot table (`chainCsrFor`'s memo). A `both` hop reads two: its out bucket, then its in bucket. */
type Csr = { flat: ArrayLike<number>; off: ArrayLike<number>; len: ArrayLike<number> };

/**
 * The property key of a `group().by(<key>).by(count())`, else `undefined` (item 2939). Exactly two modulators: a
 * PROPERTY key, then a traversal that is a bare `count()` (no scope: `count(local)` counts something else). The
 * legacy `group({ keyBy, valueBy })` config is refused, as `asGroupCountByKey` refuses an ambiguous mix. Shared by
 * `asGroupCountByKey` and this module's start-keyed rung (item 2944), so the two cannot drift.
 */
export const groupByCountKey = (step: Extract<Step, { kind: 'group' }>): string | undefined => {
  const bys = step.bys ?? [];

  if (step.keyBy !== undefined || step.valueBy !== undefined || bys.length !== 2) {
    return undefined;
  }

  const [keyBy, valueBy] = bys;

  if (keyBy.kind !== 'key' || valueBy.kind !== 'traversal') {
    return undefined;
  }

  const [only, ...rest] = valueBy.plan.steps;

  return rest.length === 0 && only?.kind === 'count' && only.scope === undefined
    ? keyBy.key
    : undefined;
};

/**
 * The rung's parsed plan. `reduce` is `undefined` for a groupCount keyed by `key`, else the numeric reducer of
 * `values(key)` (item 2948).
 */
type Shape = {
  readonly label: string | undefined;
  readonly pre: number;
  readonly hops: readonly HopStep[];
  readonly key: string;
  readonly reduce?: 'sum' | 'mean' | 'min' | 'max' | 'dedupeCount';
  /** Item 2950: `group().by(key).by(values(valueKey).<reducer>())`. */
  readonly grouped?: { readonly valueKey: string; readonly reducer: GroupReducerKind };
};

const isHop = (step: Step | undefined): step is HopStep =>
  step?.kind === 'out' || step?.kind === 'in' || step?.kind === 'both';

/** The key a `groupCount` is keyed by: one property, as a `by(key)` modulator or the legacy `by` config. */
const groupCountKey = (step: Extract<Step, { kind: 'groupCount' }>): string | undefined => {
  const bys = step.bys ?? [];
  const [by] = bys;

  if (bys.length === 1 && by.kind === 'key' && step.by === undefined) {
    return by.key;
  }

  return bys.length === 0 && typeof step.by === 'string' ? step.by : undefined;
};

const GROUP_REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max', 'count']);

/**
 * `group().by(<key>).by(values(<v>).<reducer>())` (item 2950): item 2940's shape, with the key-by a PROPERTY key
 * (a token or traversal by reads something a vertex weight cannot stand for).
 */
const groupByReducer = (
  step: Extract<Step, { kind: 'group' }>,
): Pick<Shape, 'key' | 'grouped'> | undefined => {
  const bys = step.bys ?? [];

  if (step.keyBy !== undefined || step.valueBy !== undefined || bys.length !== 2) {
    return undefined;
  }

  const [keyBy, valueBy] = bys;

  if (keyBy.kind !== 'key' || valueBy.kind !== 'traversal' || valueBy.plan.steps.length !== 2) {
    return undefined;
  }

  const [read, reduce] = valueBy.plan.steps;

  if (
    read.kind !== 'values' ||
    read.keys.length !== 1 ||
    !GROUP_REDUCERS.has(reduce.kind) ||
    (reduce as { scope?: unknown }).scope !== undefined
  ) {
    return undefined;
  }

  return {
    key: keyBy.key,
    grouped: { valueKey: read.keys[0], reducer: reduce.kind as GroupReducerKind },
  };
};

/**
 * What follows the `select`: a groupCount keyed by one property (or `group().by(k).by(count())`, item 2944's
 * equivalence), or `values(k).sum()` / `.mean()` (item 2948).
 */
const tailOf = (
  first: Step | undefined,
  reducer: Step | undefined,
  rest: readonly Step[],
): Pick<Shape, 'key' | 'reduce'> | undefined => {
  if (rest.length > 0 || first === undefined) {
    return undefined;
  }

  if (first.kind === 'values') {
    return first.keys.length === 1 &&
      (reducer?.kind === 'sum' ||
        reducer?.kind === 'mean' ||
        reducer?.kind === 'min' ||
        reducer?.kind === 'max') &&
      reducer.scope !== 'local'
      ? { key: first.keys[0], reduce: reducer.kind }
      : undefined;
  }

  // Item 2949: `dedup().count()` of the selected vertex is how many distinct vertices are selected at all.
  if (first.kind === 'dedupe') {
    return (first.labels ?? []).length === 0 &&
      (first.bys ?? []).length === 0 &&
      reducer?.kind === 'count' &&
      reducer.scope !== 'local'
      ? { key: '', reduce: 'dedupeCount' }
      : undefined;
  }

  if (reducer !== undefined) {
    return undefined;
  }

  let key: string | undefined;

  if (first.kind === 'group') {
    const reduced = groupByReducer(first);

    if (reduced !== undefined) {
      return reduced;
    }

    key = groupByCountKey(first);
  } else if (first.kind === 'groupCount') {
    key = groupCountKey(first);
  }

  return key === undefined ? undefined : { key };
};

/**
 * The parsed shape `V()[.hasLabel(L)].as(t).<hop>…<hop>.select(t).groupCount().by(<key>)`, or `undefined`.
 *
 * Every hop the SAME direction and edge labels (one adjacency serves them all, `chainCsrFor`), no vertex filter
 * between them, one `as` tag selected back (`pop: last`, the default), and a groupCount keyed by ONE property.
 */
const shapeOf = (plan: Plan): Shape | undefined => {
  const { steps } = plan;
  let i = 1;
  let label: string | undefined;

  // A bare `V()`: no ids. Builders spread optional fields in holding `undefined` (or an empty id list), so the
  // VALUES are tested, not the key count; the key count refused every real `V()` (item 2942's lesson, again).
  if (
    steps[0]?.kind !== 'V' ||
    !Object.entries(steps[0]).every(
      ([f, v]) => f === 'kind' || v === undefined || (Array.isArray(v) && v.length === 0),
    )
  ) {
    return undefined;
  }

  const maybeLabel = steps[i];

  if (maybeLabel?.kind === 'hasLabel') {
    if (maybeLabel.labels.length !== 1) {
      return undefined;
    }

    [label] = maybeLabel.labels;
    i += 1;
  }

  // Hops BEFORE the tag (item 2947): a MIDDLE tag. Zero of them is item 2943's start tag.
  const preHops: HopStep[] = [];

  while (isHop(steps[i])) {
    preHops.push(steps[i] as HopStep);
    i += 1;
  }

  const tag = steps[i];

  if (tag?.kind !== 'as') {
    return undefined;
  }

  i += 1;

  const hops: HopStep[] = [];

  while (isHop(steps[i])) {
    hops.push(steps[i] as HopStep);
    i += 1;
  }

  const [select, groupCount, reducer, ...rest] = steps.slice(i);
  const [first] = hops;

  if (
    first === undefined ||
    ![...preHops, ...hops].every(
      (h) =>
        h.kind === first.kind &&
        h.labels.length === first.labels.length &&
        h.labels.every((l, j) => l === first.labels[j]),
    ) ||
    select?.kind !== 'select' ||
    select.labels.length !== 1 ||
    select.labels[0] !== tag.label ||
    select.pop !== 'last' ||
    select.bys !== undefined
  ) {
    return undefined;
  }

  const tail = tailOf(groupCount, reducer, rest);

  return tail === undefined ? undefined : { label, pre: preHops.length, hops, ...tail };
};

/**
 * `V()[.hasLabel(L)].as(a).<hops>.select(a).groupCount().by(k)` from WALK COUNTS (item 2943): 948 ms over three
 * hops through the generic pipeline, which carries a path per traverser to `select` the start back.
 *
 * Every path from a start `s` selects `s` itself, so the answer is `s.k` counted `W(s)` times, where `W(s)` is the
 * number of walks of the hop run from `s`: `f_1(v) = degree(v)`, `f_j(v) = Σ f_{j-1}(w)` over `v`'s neighbours,
 * `W = f_H`, over the one cached adjacency every hop shares. The tally is `groupCount`'s own
 * (`tallyWeightedGroupCount`): an absent key drops the start, a stored null is a bucket, `groupKey` equality.
 * Starts are visited in vertex-id order, the order `V()` and the adjacency share; a start with no walk contributes
 * nothing, as it yields no traverser. EXPORTED for its gate test: a route choice is answer-equivalent.
 */
export const taggedStartGroupCount = (plan: Plan, graph: Graph): unknown[] | undefined => {
  const shape = shapeOf(plan);

  if (shape === undefined) {
    return undefined;
  }

  const { label, pre, hops, key, reduce } = shape;

  // THE MULTI-TYPE GUARD (`hopChainShape`'s, item 2951). `chainCsrFor` appends one bucket per wanted label, and
  // `out()` reads EVERY bucket, so an edge carrying two of the labels is in the table twice while the generic
  // pipeline walks it once. Items 2943-2950 shipped without this and double-counted on such a graph.
  if (hops[0].labels.length !== 1 && graph.multiTypeEdgeCount !== 0) {
    return undefined;
  }

  // Item 2956: a `both` run reads the out table then the in table (a self-loop is in both, so it counts twice, as
  // `both()` emits it twice); every hop shares the run's direction and labels, so one list serves them all.
  const [{ kind, labels }] = hops;
  const { vtx } = chainCsrFor(graph, true, labels);
  const tables: Csr[] =
    kind === 'both'
      ? [chainCsrFor(graph, true, labels).memo, chainCsrFor(graph, false, labels).memo]
      : [chainCsrFor(graph, kind === 'out', labels).memo];
  const n = vtx.length;
  let f = new Float64Array(n);

  for (const { len } of tables) {
    for (let v = 0; v < n; v += 1) {
      f[v] += len[v];
    }
  }

  for (let h = 1; h < hops.length; h += 1) {
    const next = new Float64Array(n);

    for (const { flat, off, len } of tables) {
      for (let v = 0; v < n; v += 1) {
        const base = off[v];
        const run = len[v];
        let acc = 0;

        for (let j = 0; j < run; j += 1) {
          acc += f[flat[base + j]];
        }

        next[v] += acc;
      }
    }

    f = next;
  }

  const isStart = (v: number): boolean => label === undefined || vtx[v].labelSet.has(label);
  const keyOf = (v: number): unknown => {
    const bag = vtx[v].properties;

    return Object.hasOwn(bag, key) ? bag[key] : NO_VALUE;
  };

  // Item 3679: ONE tuple per generator, rewritten per yield. Every consumer destructures it in its `for…of` head
  // (`exactWeightedReduce`, `firstSeenExtreme`, `tallyWeightedGroupCount`, `groupOverWeighted`) and keeps neither the
  // tuple nor a reference to it, so a fresh `[key, weight]` per vertex (~200k arrays a run, census X13) bought nothing.
  const startPairs = function* (): Iterable<readonly [unknown, number]> {
    const pair: [unknown, number] = [undefined, 0];

    for (let v = 0; v < n; v += 1) {
      if (f[v] !== 0 && isStart(v)) {
        pair[0] = keyOf(v);
        pair[1] = f[v];

        yield pair;
      }
    }
  };
  const startVertexPairs = function* (): Iterable<readonly [unknown, number]> {
    const pair: [unknown, number] = [undefined, 0];

    for (let v = 0; v < n; v += 1) {
      if (f[v] !== 0 && isStart(v)) {
        pair[0] = vtx[v];
        pair[1] = f[v];

        yield pair;
      }
    }
  };
  // Item 3624: built lazily, so `dedupeCount` (which never reads it) starts no generator.
  const pairs = (): Iterable<readonly [unknown, number]> =>
    pre === 0 ? startPairs() : middlePairs(tables, n, pre, f, isStart, keyOf);

  if (shape.grouped !== undefined) {
    // The pairs carry the VERTEX (not its key): the fold reads both the key and the value off it.
    const vertexPairs =
      pre === 0 ? startVertexPairs() : middlePairs(tables, n, pre, f, isStart, (v) => vtx[v]);
    const grouped = groupOverWeighted(
      vertexPairs,
      key,
      shape.grouped.valueKey,
      shape.grouped.reducer,
    );

    return grouped === undefined ? undefined : [grouped];
  }

  if (reduce === undefined) {
    return [tallyWeightedGroupCount(pairs())];
  }

  if (reduce === 'dedupeCount') {
    return [distinctTagged(tables, n, pre, f, isStart)];
  }

  return reduce === 'min' || reduce === 'max'
    ? firstSeenExtreme(pairs(), reduce)
    : exactWeightedReduce(pairs(), reduce);
};

/** `P`: the walks of length `pre` from the starts ending at each vertex (a forward sweep). */
const prefixWalks = (
  tables: readonly Csr[],
  n: number,
  pre: number,
  isStart: (v: number) => boolean,
): Float64Array => {
  let p = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    p[v] = isStart(v) ? 1 : 0;
  }

  for (let h = 0; h < pre; h += 1) {
    const next = new Float64Array(n);

    for (const { flat, off, len } of tables) {
      for (let v = 0; v < n; v += 1) {
        const w = p[v];

        if (w !== 0) {
          for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
            next[flat[j]] += w;
          }
        }
      }
    }

    p = next;
  }

  return p;
};

/**
 * Item 3624: `select(a).dedup().count()` — how many distinct tagged vertices complete a walk. That is the number of
 * pairs the start / middle sweeps would yield, which needs neither the pairs nor `middlePairs`' depth-first order:
 * a middle `b` is yielded once iff some start reaches it in exactly `pre` hops (`P(b) > 0`: walk counts only add
 * positive terms) and a complete walk leaves it (`S(b) > 0`). Census U18 `out().as(a).out().select(a).dedup()
 * .count()` built a `[key, weight]` pair per vertex (200k objects a run).
 */
const distinctTagged = (
  tables: readonly Csr[],
  n: number,
  pre: number,
  suffix: Float64Array,
  isStart: (v: number) => boolean,
): number => {
  const p = pre === 0 ? undefined : prefixWalks(tables, n, pre, isStart);
  let distinct = 0;

  for (let v = 0; v < n; v += 1) {
    if (suffix[v] !== 0 && (p === undefined ? isStart(v) : p[v] !== 0)) {
      distinct += 1;
    }
  }

  return distinct;
};

/**
 * A MIDDLE tag (item 2947): the tagged vertex `b`, `pre` hops from a start, is selected once per walk THROUGH it,
 * which is `P(b) · S(b)`: `P` the walks of length `pre` from the starts ending at `b` (a forward sweep), `S` the
 * walks of the rest of the run from `b` (the backward recurrence the caller already computed, item 2931's
 * `prefix · suffix` for GQL).
 *
 * KEY ORDER is the generic pipeline's first-seen order, the order `b` first ends a COMPLETE walk in the
 * lexicographic enumeration (starts by id, neighbours in adjacency order). A depth-first sweep yields it, and a
 * `(vertex, depth)` pair already expanded can be skipped: its first expansion was lexicographically earlier and
 * reached every `b` this one would. So the sweep is `O(pre · E)`, not the walk count.
 */
const middlePairs = function* (
  tables: readonly Csr[],
  n: number,
  pre: number,
  suffix: Float64Array,
  isStart: (v: number) => boolean,
  keyOf: (v: number) => unknown,
): Iterable<readonly [unknown, number]> {
  const p = prefixWalks(tables, n, pre, isStart);
  const expanded = Array.from({ length: pre }, () => new Uint8Array(n));
  const recorded = new Uint8Array(n);
  const order: number[] = [];
  const visit = (v: number, depth: number): void => {
    if (depth === pre) {
      if (suffix[v] !== 0 && recorded[v] === 0) {
        recorded[v] = 1;
        order.push(v);
      }

      return;
    }

    if (expanded[depth][v] === 1) {
      return;
    }

    expanded[depth][v] = 1;

    // The out table's neighbours, then the in table's: `both()`'s own emission order.
    for (const { flat, off, len } of tables) {
      for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
        visit(flat[j], depth + 1);
      }
    }
  };

  for (let v = 0; v < n; v += 1) {
    if (isStart(v)) {
      visit(v, 0);
    }
  }

  // Item 3679: one tuple, rewritten per yield (see `startPairs`).
  const pair: [unknown, number] = [undefined, 0];

  for (const b of order) {
    pair[0] = keyOf(b);
    pair[1] = p[b] * suffix[b];

    yield pair;
  }
};

/**
 * `values(k).sum()` / `.mean()` over weighted values (item 2948): `Σ x·W` where the generic pipeline adds `x` once
 * per walk, `W` times, in walk order.
 *
 * ONLY WHERE THAT IS BIT-IDENTICAL, which is an exactness argument rather than item 2401's precision contract:
 * when every value is a SAFE INTEGER and `Σ |x|·W` stays at or below 2^53, every partial sum of either order is an
 * exactly representable integer, so both orders give the same number. The count `Σ W` is exact by the same bound,
 * so `mean`'s one division is the same division. Anything else returns `undefined` and the generic pipeline runs:
 * a fraction (re-association would round differently), a non-number (the generic `sum` RAISES, and this must not
 * answer instead), a stored `undefined`, or a total past 2^53.
 *
 * The generic semantics it reproduces: an absent key and a stored null contribute nothing; no value at all answers
 * NO ROW and only nulls answer `null` (owner ruling Q1, item 3727).
 */
const exactWeightedReduce = (
  pairs: Iterable<readonly [unknown, number]>,
  reduce: 'sum' | 'mean',
): unknown[] | undefined => {
  let total = 0;
  let magnitude = 0;
  let count = 0;
  // A PRESENT value, a null included, with weight: none is no row, only nulls is `null` (Q1, item 3727).
  let sawAny = false;

  for (const [x, w] of pairs) {
    if (x === NO_VALUE || w === 0) {
      continue;
    }

    sawAny = true;

    if (x === null) {
      continue;
    }

    if (typeof x !== 'number' || !Number.isSafeInteger(x)) {
      return undefined;
    }

    magnitude += Math.abs(x) * w;

    // `>=` (item 3521): the float magnitude rounds 2^53 + 1 back to 2^53, so `>` let an inexact sum through.
    if (magnitude >= 2 ** 53) {
      return undefined;
    }

    total += x * w;
    count += w;
  }

  if (count === 0) {
    return sawAny ? [null] : [];
  }

  return [reduce === 'sum' ? total : total / count];
};

/**
 * `values(k).min()` / `.max()` over the selected vertices (item 2949): a weight only repeats a value, and repeating
 * a value cannot move an extreme, so the walk counts reduce to "selected at all". The rules are
 * `aggregateComparable`'s: nulls and absent keys skipped, the engine's total order, and the FIRST-SEEN value kept
 * on a tie (`-0` against `0`); no value at all is NO ROW and only nulls `null` (owner ruling Q1, item 3727). The pairs arrive in the generic pipeline's first-seen order, so the tie goes the
 * same way.
 *
 * A non-primitive value DECLINES: `values(k)` of a list property is not one value, and a stored `undefined` is
 * owner question 2916's.
 */
const firstSeenExtreme = (
  pairs: Iterable<readonly [unknown, number]>,
  kind: 'min' | 'max',
): unknown[] | undefined => {
  let best: unknown = null;
  let seen = false;
  // A PRESENT value, a null included, with weight: none is no row, only nulls is `null` (Q1, item 3727).
  let sawAny = false;

  for (const [x, w] of pairs) {
    if (x === NO_VALUE || w === 0) {
      continue;
    }

    sawAny = true;

    if (x === null) {
      continue;
    }

    if (x === undefined || typeof x === 'object' || typeof x === 'function') {
      return undefined;
    }

    if (!seen) {
      best = x;
      seen = true;
    } else {
      assertMutuallyComparable(x, best);
      const c = compareTotal(x, best);

      if (kind === 'min' ? c < 0 : c > 0) {
        best = x;
      }
    }
  }

  return sawAny ? [best] : [];
};
