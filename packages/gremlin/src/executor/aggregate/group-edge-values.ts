/**
 * Item 3015: `V()[.hasLabel(L)].group().by(<key>).by(outE|inE|bothE(T…).values(<w>).<reducer>())` — an edge-property
 * reduction per group of START vertices — without a sub-pipeline per group.
 *
 * TinkerPop applies a traversal value-by to each group's MEMBERS as one stream: the group's value is the reducer over
 * every member's edges' `w`, in member order and then each member's edge order. This walks the starts in candidate
 * order, keys each one exactly as `groupStep` does (`evalBy`, `groupKey` equality, an absent key drops the member, a
 * stored null is a bucket, first-seen bucket order), then folds each edge `adjacentEdges` yields for it — the iterator
 * the edge step itself walks — through `stepGroupReducer`, skipping an ABSENT property (what `values(w)` emits). So
 * the values reach the reducer in the generic order: a float `sum` is bit-identical, and an empty bucket, a string's
 * raise and the result type are the generic finisher's (item 2940's `groupOverWalk` is the far-element twin).
 *
 * Admitted: a property-key or token key-by (no traversal key, which could read a path), the edge step with any labels,
 * ONE `values` key, a `GROUP_REDUCERS` reducer with no scope. Declined: the legacy `keyBy` / `valueBy` spelling, and
 * every other step.
 *
 * Item 3062: VERTEX hops (`out` / `in` / `both`) too, reading the NEIGHBOUR's property through `otherEndpoint` exactly
 * as `traverseToVertex` reaches it (item 3061's argument: same edges, same order, so a float `sum` keeps its bits), and
 * a bare `<hop>.count()`, which counts one per adjacent edge with no property read and no neighbour lookup.
 * `group().by(k).by(out().count())` read 292 ms and `.by(out().values(n).max())` 566 at 200,000 vertices / fanout 8.
 */
import type { Edge, Graph, Vertex } from '@lenke/core';

import type { By, Plan } from '../../ast.js';
import {
  finishGroupReducer,
  type GroupReducerAcc,
  type GroupReducerKind,
  newGroupReducerAcc,
  stepGroupReducer,
} from '../aggregation.js';
import { adjacentEdges, otherEndpoint } from '../movement.js';
import { groupKey } from '../projection.js';
import { chainCsrWarm } from '../routes/count-shortcut.js';
import { evalBy, NO_VALUE, type RunContext } from '../runtime.js';
import { suffixWalkCounts, type VertexHop } from '../traverse/suffix-walk-counts.js';
import { denseNeighbourExtremum, type NeighbourExtremum } from './dense-neighbour-extremum.js';
import { bare, headOf } from './walk-count-reduce.js';

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'max', 'min', 'mean', 'count']);

type HopKind = 'outE' | 'inE' | 'bothE' | 'out' | 'in' | 'both';

const HOPS: ReadonlySet<string> = new Set(['outE', 'inE', 'bothE', 'out', 'in', 'both']);

/** The value-by's hop, the property it reads (`undefined` for a bare count), and its reducer; or `undefined`. */
const valueFoldOf = (
  steps: Plan['steps'],
):
  | {
      hop: { kind: HopKind; labels: readonly string[] };
      valueKey: string | undefined;
      reducer: GroupReducerKind;
    }
  | undefined => {
  const [hop, ...tail] = steps;

  if (hop === undefined || !HOPS.has(hop.kind) || !('labels' in hop)) {
    return undefined;
  }

  const read = tail.length === 2 ? tail[0] : undefined;
  const reduce = tail.at(-1);

  if (
    (tail.length !== 1 && tail.length !== 2) ||
    (read !== undefined && (read.kind !== 'values' || read.keys.length !== 1)) ||
    reduce === undefined ||
    !REDUCERS.has(reduce.kind) ||
    (reduce as { scope?: unknown }).scope !== undefined ||
    // Without a `values` read only a COUNT is meaningful here: `out().sum()` sums vertices (it raises), not values.
    (read === undefined && reduce.kind !== 'count')
  ) {
    return undefined;
  }

  return {
    hop: { kind: hop.kind as HopKind, labels: hop.labels as readonly string[] },
    valueKey: read?.kind === 'values' ? read.keys[0] : undefined,
    reducer: reduce.kind as GroupReducerKind,
  };
};

/*
 * Item 3623: the visitor's state, set per vertex by `foldAdjacent` and read synchronously by `bucket.forEach`. Nothing
 * in a reducer step re-enters this fold.
 */
let scanAcc: GroupReducerAcc = newGroupReducerAcc();
let scanReducer: GroupReducerKind = 'count';
let scanKey = '';

const stepEdgeValue = (edge: Edge): void => {
  const x = edge.properties[scanKey];

  if (x !== undefined) {
    stepGroupReducer(scanReducer, scanAcc, x);
  }
};

/*
 * Item 3676: the dense read's `take`, ONE function for the module, reading the same `scanAcc` / `scanReducer`. `dense`
 * calls it synchronously and returns before the next start, so nothing outlives the call. It replaces an arrow built
 * per START (`(x) => stepGroupReducer(reducer, acc, x)`): a closure and its scope each, census AW3
 * `hasLabel(Q).group().by(k).by(out().values(n).sum())` ~172k objects a run.
 */
const stepDenseValue = (x: number): void => {
  stepGroupReducer(scanReducer, scanAcc, x);
};

/**
 * Fold one member's adjacent values into its bucket. ONE LOOP PER MODE, chosen once per member: a per-edge branch or
 * helper call in item 3015's edge-property loop measured that row 210 -> 326 ms, so the edge mode keeps its loop as
 * it was.
 */
const foldAdjacent = (
  // `dense` (item 3075): a vertex-hop min / max read from the slot tables; `false` hands the vertex to the iterator.
  fold: NonNullable<ReturnType<typeof valueFoldOf>> & { readonly dense?: NeighbourExtremum },
  graph: Graph,
  v: Vertex,
  acc: GroupReducerAcc,
): void => {
  const { hop, valueKey, reducer } = fold;
  const { kind, labels } = hop;

  if (valueKey === undefined) {
    for (const _edge of adjacentEdges(kind, graph, v, labels)) {
      stepGroupReducer(reducer, acc, true);
    }

    return;
  }

  // Item 3623: a DIRECTED edge hop over ONE named label reads the vertex's typed bucket with `forEach` and one
  // module-level visitor: it holds exactly `adjacentEdges`' edges, in its order (item 3265), without a generator and
  // its scope per START (census AW16 `hasLabel(Q).group().by(k).by(outE().values(w).sum())`: 515k objects a run).
  if ((kind === 'outE' || kind === 'inE') && labels.length === 1) {
    const bucket = (kind === 'outE' ? v.adjFrom : v.adjTo)?.get(labels[0]);

    if (bucket !== undefined) {
      scanAcc = acc;
      scanReducer = reducer;
      scanKey = valueKey;
      bucket.forEach(stepEdgeValue);
    }

    return;
  }

  if (kind === 'outE' || kind === 'inE' || kind === 'bothE') {
    for (const edge of adjacentEdges(kind, graph, v, labels)) {
      const x = edge.properties[valueKey];

      if (x !== undefined) {
        stepGroupReducer(reducer, acc, x);
      }
    }

    return;
  }

  if (fold.dense !== undefined) {
    scanAcc = acc;
    scanReducer = reducer;

    if (fold.dense(v, stepDenseValue)) {
      return;
    }
  }

  for (const edge of adjacentEdges(kind, graph, v, labels)) {
    const x = otherEndpoint(kind, edge, v).properties[valueKey];

    if (x !== undefined) {
      stepGroupReducer(reducer, acc, x);
    }
  }
};

/**
 * Item 3477: the group's MEMBERS — every start (`V()[.hasLabel(L)]`), or, after a prefix of VERTEX hops
 * (`out().group()…`), each vertex the hops reach, with multiplicity, in the order the generic pipeline emits them: per
 * start, then per hop `adjacentEdges` / `otherEndpoint` (the iterator `traverseToVertex` walks, item 3061's argument).
 * So bucket first-seen order and a float `sum`'s bits stay the generic ones. `visit` returning `false` stops the walk.
 * Census AW4 `hasLabel(Q).out().group().by(k).by(out().values(n).mean())` read 1,010 ms against the start-sourced
 * form's 105.
 */
const eachMember = (
  graph: Graph,
  label: string | undefined,
  prefix: readonly VertexHop[],
  visit: (v: Vertex) => boolean,
): boolean => {
  const walk = (v: Vertex, i: number): boolean => {
    if (i === prefix.length) {
      return visit(v);
    }

    const { kind, labels } = prefix[i];

    // Item 3489: ONE label reads the vertex's own buckets (`adjFrom` / `adjTo` ARE `edgesFrom/ToByLabel`'s, cached), out
    // then in for `both`: the sequence `adjacentEdges` yields for one label, without its generator chain. That chain
    // cost item 3478's memoized group ~1.6M iterator results, 412k generators and 824k scopes per query.
    if (labels.length === 1) {
      const [only] = labels;

      // Item 3635: the absent side is SKIPPED, not iterated as a fresh `[]` literal (one array per call: ~210k a run on
      // census AW4).
      const outs = kind === 'in' ? undefined : v.adjFrom?.get(only);
      const ins = kind === 'out' ? undefined : v.adjTo?.get(only);

      if (outs !== undefined) {
        for (const e of outs) {
          if (!walk(e.to, i + 1)) {
            return false;
          }
        }
      }

      if (ins !== undefined) {
        for (const e of ins) {
          if (!walk(e.from, i + 1)) {
            return false;
          }
        }
      }

      return true;
    }

    for (const edge of adjacentEdges(kind, graph, v, labels)) {
      if (!walk(otherEndpoint(kind, edge, v), i + 1)) {
        return false;
      }
    }

    return true;
  };

  // Item 3673: the id map's OWN iterator, not the `graph.vertices` view. The view is a plain object whose iterator
  // `for…of` drives through the generic protocol, so with a calling body each step built an iterator result: one object
  // per start (`V().group().by(k).by(out().count())`, 200k a run, against 816 for its `hasLabel(Q)` twin over a Set).
  for (const v of label === undefined
    ? graph.verticesById.values()
    : (graph.verticesByLabel.get(label) ?? [])) {
    if (!walk(v, 0)) {
      return false;
    }
  }

  return true;
};

/** Item 3477: the steps between the head and the `group`, when every one is a bare vertex hop (else `undefined`). */
const memberHops = (steps: Plan['steps']): readonly VertexHop[] | undefined =>
  steps.every(
    (h) => (h.kind === 'out' || h.kind === 'in' || h.kind === 'both') && bare(h, ['labels']),
  )
    ? (steps as readonly VertexHop[])
    : undefined;

/**
 * Item 3080: `group().by(<key>).by(<vertex hops>.count())` (two or more; item 3081: one too) — each member's count is its suffix walk count
 * (`suffixWalkCounts`), summed per bucket. Keys, buckets and their order are `groupEdgeValues`' own; a member with no
 * slot, or a graph the counts decline, falls back to the generic pipeline (`undefined`). Exact integers, so the sum is
 * the generic count.
 */
export const groupChainCount = (
  steps: Plan['steps'],
  keyBy: By,
  members: { readonly label: string | undefined; readonly prefix: readonly VertexHop[] },
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const last = steps.at(-1);
  const hops = steps.slice(0, -1);

  if (
    hops.length < 1 ||
    last?.kind !== 'count' ||
    !bare(last) ||
    !hops.every(
      (h) => (h.kind === 'out' || h.kind === 'in' || h.kind === 'both') && bare(h, ['labels']),
    )
  ) {
    return undefined;
  }

  const counts = suffixWalkCounts(graph, hops as readonly VertexHop[]);

  if (counts === undefined) {
    return undefined;
  }

  const { slotOf, walks } = counts;
  const buckets = new Map<unknown, { key: unknown; n: number }>();

  const complete = eachMember(graph, members.label, members.prefix, (v) => {
    const k = evalBy(keyBy, v, graph, ctx);

    if (k === NO_VALUE) {
      return true;
    }

    const slot = slotOf.get(v);

    if (slot === undefined) {
      return false;
    }

    const gk = groupKey(k);
    const bucket = buckets.get(gk);

    if (bucket === undefined) {
      buckets.set(gk, { key: k, n: walks[slot] });
    } else {
      bucket.n += walks[slot];
    }

    return true;
  });

  if (!complete) {
    return undefined;
  }

  const result = new Map<unknown, unknown>();

  for (const { key, n } of buckets.values()) {
    result.set(key, n);
  }

  return [result];
};

type Buckets = Map<unknown, { key: unknown; acc: GroupReducerAcc }>;

/**
 * Item 3483: are the slot tables a vertex hop's dense read needs built, or asked for before in this generation (item
 * 3141's second-ask policy)? Every table is asked (no short circuit), so each ask is recorded. A one-shot `sum` group
 * would otherwise pay the cold build: 231 ms on the first ask against ~105 on the iterator.
 */
const tablesWarm = (graph: Graph, hop: { kind: string; labels: readonly string[] }): boolean => {
  const outWarm = hop.kind === 'in' || chainCsrWarm(graph, true, hop.labels);
  const inWarm = hop.kind === 'out' || chainCsrWarm(graph, false, hop.labels);

  return outWarm && inWarm;
};

/**
 * Item 3478: after a hop PREFIX the same member recurs (~400,000 reaches of ~180,000 vertices in census AW4,
 * `hasLabel(Q).out().group().by(k).by(out().values(n).mean())`, ~1,010 ms), so each member's `sum` / `mean` partial is
 * folded ONCE and merged per reach. Merging partials re-associates the sum, which is bit-identical to the sequential
 * fold only when every value is an integer and every running sum, in EITHER order, is a safe integer. Both hold when a
 * bucket's Σ|x| is at most 2^53 - 1, which bounds every partial sum in any order. A non-integer, a non-number (whose
 * raise must come from the generic fold) or a Σ|x| past that bound returns `undefined`, and the caller runs the
 * sequential fold instead. Null and absent values are skipped, as `stepGroupReducer` skips them for `sum` / `mean`.
 */
export const memoizedSums = (
  fold: NonNullable<ReturnType<typeof valueFoldOf>>,
  graph: Graph,
  members: { readonly label: string | undefined; readonly prefix: readonly VertexHop[] },
  keyOf: (v: Vertex) => unknown,
): Buckets | undefined => {
  const { hop, valueKey, reducer } = fold;
  const { kind, labels } = hop;

  if (
    members.prefix.length === 0 ||
    valueKey === undefined ||
    (reducer !== 'sum' && reducer !== 'mean') ||
    (kind !== 'out' && kind !== 'in' && kind !== 'both')
  ) {
    return undefined;
  }

  /*
   * Item 3677: each member's partial lives in three parallel number arrays, and the memo maps a member to its
   * index (`-1`: a member that declined). It held a `{ sum, folded, abs }` object per DISTINCT member, ~144k a run on
   * census AW4. The member being folded accumulates into three locals.
   */
  const memo = new Map<Vertex, number>();
  const sums: number[] = [];
  const foldeds: number[] = [];
  const abses: number[] = [];
  const emitteds: number[] = [];
  // ONE value-taking closure per query, writing into the member being folded: `false` is a non-safe-integer.
  // `emitted` IS tracked since item 3735: owner ruling Q1 (item 3727) drops a group that saw NO value and answers
  // `null` for one that saw only nulls, so the finish needs the count of values EMITTED (a stored null counts, an
  // absent key does not, exactly as `values(k)` emits). Untracked, every group read 0 and the whole plan fell to the
  // generic `group` on every call: census AW4 298 -> 1,411 ms.
  let accSum = 0;
  let accFolded = 0;
  let accAbs = 0;
  let accEmitted = 0;
  const take = (w: Vertex): boolean => {
    const x = w.properties[valueKey];

    if (x === undefined) {
      return true;
    }

    accEmitted += 1;

    if (x === null) {
      return true;
    }

    if (typeof x !== 'number' || !Number.isSafeInteger(x)) {
      return false;
    }

    accSum += x;
    accAbs += Math.abs(x);
    accFolded += 1;

    return true;
  };
  const record = (): number => {
    sums.push(accSum);
    foldeds.push(accFolded);
    abses.push(accAbs);
    emitteds.push(accEmitted);

    return sums.length - 1;
  };
  const partialOf = (v: Vertex): number => {
    accSum = 0;
    accFolded = 0;
    accAbs = 0;
    accEmitted = 0;

    // Item 3489: one label reads the buckets directly, as `eachMember` does (no `adjacentEdges` generator chain).
    if (labels.length === 1) {
      const [label] = labels;

      // Item 3635: the absent side skipped, as in `eachMember`.
      const outs = kind === 'in' ? undefined : v.adjFrom?.get(label);
      const ins = kind === 'out' ? undefined : v.adjTo?.get(label);

      if (outs !== undefined) {
        for (const e of outs) {
          if (!take(e.to)) {
            return -1;
          }
        }
      }

      if (ins !== undefined) {
        for (const e of ins) {
          if (!take(e.from)) {
            return -1;
          }
        }
      }

      return record();
    }

    for (const edge of adjacentEdges(kind, graph, v, labels)) {
      if (!take(otherEndpoint(kind, edge, v))) {
        return -1;
      }
    }

    // No bound here: the BUCKET's Σ|x| below includes this member's, so it catches every member a bound here would (a
    // member-level check survived its mutant, item 1016). An end-total check alone missed a member that rounds in the
    // middle (`[2^52, 2^52 + 1, -2^52]`), which is why the bound is on Σ|x|.
    return record();
  };
  const buckets: Buckets = new Map();
  const absOf = new Map<unknown, number>();
  const exact = eachMember(graph, members.label, members.prefix, (v) => {
    const k = keyOf(v);

    if (k === NO_VALUE) {
      return true;
    }

    let part = memo.get(v);

    if (part === undefined) {
      part = partialOf(v);
      memo.set(v, part);
    }

    if (part < 0) {
      return false;
    }

    const gk = groupKey(k);
    let bucket = buckets.get(gk);

    if (bucket === undefined) {
      bucket = { key: k, acc: newGroupReducerAcc() };
      buckets.set(gk, bucket);
    }

    bucket.acc.folded += foldeds[part];
    bucket.acc.sum += sums[part];
    bucket.acc.emitted += emitteds[part];

    const abs = (absOf.get(gk) ?? 0) + abses[part];

    absOf.set(gk, abs);

    return abs <= Number.MAX_SAFE_INTEGER;
  });

  return exact ? buckets : undefined;
};

export const groupEdgeValues = (
  plan: Plan,
  graph: Graph,
  ctx: RunContext,
): unknown[] | undefined => {
  const head = headOf(plan.steps);
  const last = plan.steps.at(-1);

  const prefix = head === undefined ? undefined : memberHops(plan.steps.slice(head.next, -1));

  if (head === undefined || prefix === undefined || last?.kind !== 'group') {
    return undefined;
  }

  const members = { label: head.label, prefix };

  const bys = last.bys ?? [];

  if (last.keyBy !== undefined || last.valueBy !== undefined || bys.length !== 2) {
    return undefined;
  }

  const [keyBy, valueBy] = bys;

  if ((keyBy.kind !== 'key' && keyBy.kind !== 'token') || valueBy.kind !== 'traversal') {
    return undefined;
  }

  // Item 3081: the suffix walk count FIRST, for one hop too: it measured 21 ms where item 3062's per-member fold read
  // ~93 for `out().count()`. Where it declines (a multi-type graph, a member without a slot), the fold answers.
  const chained = groupChainCount(valueBy.plan.steps, keyBy, members, graph, ctx);

  if (chained !== undefined) {
    return chained;
  }

  const fold = valueFoldOf(valueBy.plan.steps);

  if (fold === undefined) {
    return undefined;
  }

  const { reducer } = fold;
  const memoized = memoizedSums(fold, graph, members, (v) => evalBy(keyBy, v, graph, ctx));
  const buckets: Buckets = memoized ?? new Map();
  const { kind, labels } = fold.hop;
  // Item 3483: a `sum` / `mean` over a ONE-label vertex hop too. With one label the tables list each neighbour once, in
  // `adjacentEdges`' order, so every value reaches `stepGroupReducer` in the generic order and a float sum keeps its
  // bits. A neighbour value the dense read cannot classify as a plain number hands that member to the exact iterator,
  // and a stored null is skipped exactly as `sum` / `mean` skip it (`count`, which counts a null, stays out).
  const dense: NeighbourExtremum | undefined =
    (reducer === 'min' ||
      reducer === 'max' ||
      ((reducer === 'sum' || reducer === 'mean') &&
        fold.hop.labels.length === 1 &&
        tablesWarm(graph, fold.hop))) &&
    fold.valueKey !== undefined &&
    (kind === 'out' || kind === 'in' || kind === 'both')
      ? denseNeighbourExtremum(graph, kind, labels, fold.valueKey)
      : undefined;
  // Item 3075: carried on the fold, and tested once per member inside the vertex-hop branch. Testing it in this loop
  // instead cost the `sum` row (which never takes it) 329 -> 375 ms, measured.
  const folded = dense === undefined ? fold : { ...fold, dense };

  const sequential = (v: Vertex): boolean => {
    const k = evalBy(keyBy, v, graph, ctx);

    if (k === NO_VALUE) {
      return true;
    }

    const gk = groupKey(k);
    let bucket = buckets.get(gk);

    if (bucket === undefined) {
      bucket = { key: k, acc: newGroupReducerAcc() };
      buckets.set(gk, bucket);
    }

    foldAdjacent(folded, graph, v, bucket.acc);

    return true;
  };

  // The sequential fold, unless the memoized integer fold answered (item 3478).
  if (memoized === undefined) {
    eachMember(graph, members.label, members.prefix, sequential);
  }

  const result = new Map<unknown, unknown>();
  // Whether `emitted` counts every value exactly. The memoized fold and the sequential fold do (item 3735); the DENSE
  // read skips a stored null without counting it, so on that route "emitted nothing" is not proof of "no value".
  const exactEmitted = memoized !== undefined || dense === undefined;

  for (const { key, acc } of buckets.values()) {
    // A group whose reducer saw NO value is dropped (owner ruling Q1, item 3727), and one that saw only nulls maps to
    // `null`. Where `emitted` is exact the group is dropped here; on the dense route such a group sends the whole plan
    // to the generic `group`, which tells the two apart.
    if (reducer !== 'count' && acc.emitted === 0) {
      if (!exactEmitted) {
        return undefined;
      }

      continue;
    }

    result.set(key, finishGroupReducer(reducer, acc));
  }

  return [result];
};
