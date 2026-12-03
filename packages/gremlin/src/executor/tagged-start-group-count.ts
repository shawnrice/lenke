import type { Graph } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { chainCsrFor } from './count-shortcut.js';
import { tallyWeightedGroupCount } from './projection.js';
import { NO_VALUE } from './runtime.js';

type HopStep = Extract<Step, { kind: 'out' | 'in' }>;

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

const isHop = (step: Step | undefined): step is HopStep =>
  step?.kind === 'out' || step?.kind === 'in';

/**
 * The parsed shape `V()[.hasLabel(L)].as(t).<hop>…<hop>.select(t).groupCount().by(<key>)`, or `undefined`.
 *
 * Every hop the SAME direction and edge labels (one adjacency serves them all, `chainCsrFor`), no vertex filter
 * between them, one `as` tag selected back (`pop: last`, the default), and a groupCount keyed by ONE property.
 */
const shapeOf = (
  plan: Plan,
):
  | { label: string | undefined; pre: number; hops: readonly HopStep[]; key: string }
  | undefined => {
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

  const [select, groupCount, ...rest] = steps.slice(i);
  const [first] = hops;

  if (
    first === undefined ||
    rest.length > 0 ||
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
    select.bys !== undefined ||
    (groupCount?.kind !== 'groupCount' && groupCount?.kind !== 'group')
  ) {
    return undefined;
  }

  // `group().by(k).by(count())` IS `groupCount().by(k)` (item 2939's equivalence), so it takes this rung too
  // (item 2944): 1179 ms at three hops while the groupCount spelling took 3.
  if (groupCount.kind === 'group') {
    const groupKey = groupByCountKey(groupCount);

    return groupKey === undefined ? undefined : { label, pre: preHops.length, hops, key: groupKey };
  }

  const bys = groupCount.bys ?? [];
  const by = bys.length === 1 ? bys[0] : undefined;
  let key: string | undefined;

  if (by?.kind === 'key' && groupCount.by === undefined) {
    ({ key } = by);
  } else if (bys.length === 0 && typeof groupCount.by === 'string') {
    key = groupCount.by;
  }

  return key === undefined ? undefined : { label, pre: preHops.length, hops, key };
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

  const { label, pre, hops, key } = shape;
  const { vtx, memo } = chainCsrFor(graph, hops[0].kind === 'out', hops[0].labels);
  const { flat, off, len } = memo;
  const n = vtx.length;
  let f = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    f[v] = len[v];
  }

  for (let h = 1; h < hops.length; h += 1) {
    const next = new Float64Array(n);

    for (let v = 0; v < n; v += 1) {
      const base = off[v];
      const run = len[v];
      let acc = 0;

      for (let j = 0; j < run; j += 1) {
        acc += f[flat[base + j]];
      }

      next[v] = acc;
    }

    f = next;
  }

  const isStart = (v: number): boolean => label === undefined || vtx[v].labels.has(label);
  const keyOf = (v: number): unknown => {
    const bag = vtx[v].properties;

    return Object.hasOwn(bag, key) ? bag[key] : NO_VALUE;
  };

  if (pre === 0) {
    const pairs = function* (): Iterable<readonly [unknown, number]> {
      for (let v = 0; v < n; v += 1) {
        if (f[v] !== 0 && isStart(v)) {
          yield [keyOf(v), f[v]];
        }
      }
    };

    return [tallyWeightedGroupCount(pairs())];
  }

  return [tallyWeightedGroupCount(middlePairs({ flat, off, len }, n, pre, f, isStart, keyOf))];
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
  csr: { flat: ArrayLike<number>; off: ArrayLike<number>; len: ArrayLike<number> },
  n: number,
  pre: number,
  suffix: Float64Array,
  isStart: (v: number) => boolean,
  keyOf: (v: number) => unknown,
): Iterable<readonly [unknown, number]> {
  const { flat, off, len } = csr;
  let p = new Float64Array(n);

  for (let v = 0; v < n; v += 1) {
    p[v] = isStart(v) ? 1 : 0;
  }

  for (let h = 0; h < pre; h += 1) {
    const next = new Float64Array(n);

    for (let v = 0; v < n; v += 1) {
      const w = p[v];

      if (w !== 0) {
        for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
          next[flat[j]] += w;
        }
      }
    }

    p = next;
  }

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

    for (let j = off[v], end = off[v] + len[v]; j < end; j += 1) {
      visit(flat[j], depth + 1);
    }
  };

  for (let v = 0; v < n; v += 1) {
    if (isStart(v)) {
      visit(v, 0);
    }
  }

  for (const b of order) {
    yield [keyOf(b), p[b] * suffix[b]];
  }
};
