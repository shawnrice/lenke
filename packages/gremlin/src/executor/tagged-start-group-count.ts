import type { Graph, Vertex } from '@lenke/core';

import type { Plan, Step } from '../ast.js';
import { chainCsrFor } from './count-shortcut.js';
import { tallyWeightedGroupCount } from './projection.js';
import { NO_VALUE } from './runtime.js';

type HopStep = Extract<Step, { kind: 'out' | 'in' }>;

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
): { label: string | undefined; hops: readonly HopStep[]; key: string } | undefined => {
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
    !hops.every(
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
    groupCount?.kind !== 'groupCount'
  ) {
    return undefined;
  }

  const bys = groupCount.bys ?? [];
  const by = bys.length === 1 ? bys[0] : undefined;
  let key: string | undefined;

  if (by?.kind === 'key' && groupCount.by === undefined) {
    ({ key } = by);
  } else if (bys.length === 0 && typeof groupCount.by === 'string') {
    key = groupCount.by;
  }

  return key === undefined ? undefined : { label, hops, key };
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

  const { label, hops, key } = shape;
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

  const pairs = function* (): Iterable<readonly [unknown, number]> {
    for (let v = 0; v < n; v += 1) {
      const start: Vertex = vtx[v];

      if (f[v] === 0 || (label !== undefined && !start.labels.has(label))) {
        continue;
      }

      const bag = start.properties;

      yield [Object.hasOwn(bag, key) ? bag[key] : NO_VALUE, f[v]];
    }
  };

  return [tallyWeightedGroupCount(pairs())];
};
