let andStartGateWalks = 0;

/** How many gated walks ran with an `and(…)` start gate (item 3601): a test's evidence of the route. */
export const andStartGateWalksForTest = (): number => andStartGateWalks;

/**
 * Item 3292: `V()[.hasLabel(L)].<hop>[.<gates>]….<hop>[.<gates>].count()` with a vertex GATE BETWEEN two hops, as the
 * dense per-level walk weights with each gate zeroing the slots it fails (`denseWeights`' `gates`). A gate is item
 * 3225's `vertexGateOf` (`has`, `hasKey`, `hasNot`, `hasLabel`), the same test the step applies per traverser, and it
 * keeps or drops every walk reaching a vertex together, so filtering the WEIGHT is filtering those walks. The count is
 * the sum of the last level's weights, checked safe.
 *
 * Only where a gate sits between hops: gates after the LAST hop alone are the existing end-filtered routes'. A gate
 * before the first hop is a START gate (item 3385), applied to the initial weights unless an index can seek it. Only
 * where the dense tables are sound (`denseWeights`
 * declines otherwise). `out().hasKey(n).out().hasKey(n).count()` — item 3291's rewritten `select(a,b).by(n).count()` —
 * read ~540 ms (200,000 vertices / fanout 8).
 */
import type { Graph, Vertex } from '@lenke/core';

import type { Plan } from '../../ast.js';
import { startGatesOf, type hopsOf } from '../aggregate/element-group-count.js';
import { bare, headOf, vertexGateOf } from '../aggregate/walk-count-reduce.js';
import { allPass } from '../all-pass.js';

type Hops = NonNullable<ReturnType<typeof hopsOf>>;
type Gate = (v: Vertex) => boolean;
type DenseWeights = (
  graph: Graph,
  label: string | undefined,
  hops: Hops,
  gates?: readonly (Gate | undefined)[],
  startTest?: Gate,
) => { vtx: readonly Vertex[]; ways: Float64Array } | undefined;

const andGates = (gs: readonly Gate[]): Gate | undefined => {
  if (gs.length === 0) {
    return undefined;
  }

  return gs.length === 1 ? gs[0] : (v) => allPass(gs, v);
};

export const gatedWalkCount = (
  plan: Plan,
  graph: Graph,
  denseWeights: DenseWeights,
): unknown[] | undefined => {
  const { steps } = plan;
  const head = headOf(steps);
  const count = steps.at(-1);

  if (head === undefined || count?.kind !== 'count' || !bare(count)) {
    return undefined;
  }

  // Item 3385: vertex GATES on the starts (item 3377's `startGatesOf`, declining an index-seekable one), as the
  // initial weights' test. `hasLabel(Q).has(k, lt(50)).out(E).has(k).out(E).count()` read 312 ms at 200,000 vertices
  // / fanout 8, against the ungated 12 (and item 3371's `union` spelling of a `choose` reaches here per branch).
  const start = startGatesOf(plan, head.next, graph);

  if (start === undefined) {
    return undefined;
  }

  const hops: { kind: 'out' | 'in' | 'both'; labels: readonly string[] }[] = [];
  const gates: Gate[][] = [];
  // Item 3335: the hop a `hasLabel` gate last followed (an end-only label gate keeps item 3134's label mask).
  let lastLabelGateHop = -1;

  for (let i = start.from; i < steps.length - 1; i += 1) {
    const step = steps[i];

    if (
      (step.kind === 'out' || step.kind === 'in' || step.kind === 'both') &&
      bare(step, ['labels'])
    ) {
      hops.push({ kind: step.kind, labels: step.labels });
      gates.push([]);
      continue;
    }

    const gate = vertexGateOf(step);

    // A gate before the first hop, or any other step, declines.
    if (gate === undefined || hops.length === 0) {
      return undefined;
    }

    gates[gates.length - 1].push(gate);

    if (step.kind === 'hasLabel') {
      lastLabelGateHop = hops.length - 1;
    }
  }

  // A gate BETWEEN hops: some hop other than the last carries one. Item 3335: or ONLY after the last hop, from a
  // LABELLED start, with no `hasLabel` among those gates — measured, that is where the end-filtered routes this one
  // runs ahead of are slow (`hasLabel(Q).out().has(k, within(1, 2, 3)).count()` 70 ms against 16 here,
  // `…out().out().has(n, gt(100000))` 1376 against 15), while from an UNLABELLED start they read 3-10 ms (per-vertex
  // in-degree sums the dense route cannot beat) and a label-only end gate keeps item 3134's mask (11 against 26).
  const midGated = gates.slice(0, -1).some((g) => g.length > 0);
  const labelGateAtEnd = lastLabelGateHop === hops.length - 1;
  const endGated = (gates.at(-1)?.length ?? 0) > 0;

  // Item 3481: or ONLY a start gate the plain chain routes cannot parse — a `where(<hop>…)` or `not(…)` (they read
  // `has` alone): `hasLabel(Q).where(out().has(k, 3)).out().out().count()` read 159 ms, `not(has(k, 3))` before the
  // same chain 1,100, against 35 for a `has` start gate.
  // At least one hop: a zero-hop existence count is items 3016 / 3177's.
  const subGated =
    hops.length > 0 &&
    // Item 3601: and an `and(…)` start gate (`vertexGateOf` reads one since that item).
    (steps
      .slice(head.next, start.from)
      .some((s) => s.kind === 'where' || s.kind === 'not' || s.kind === 'and') ||
      // Item 3487: ANY start gate before THREE or more hops. The seeded chain count walks a per-source frontier there,
      // and its cost grows with the walk: census AX2 `hasLabel(Q).has(k, lt(10)).repeat(out()).times(3).count()` read
      // 86-90 ms against the ungated dense recurrence's 15-17.
      (hops.length >= 3 && start.from > head.next));

  // Item 3510: or a `both` hop, from a LABELLED start or over three or more hops. `countShortcut`'s both-chain count
  // (item 1091) walks a per-level `Map` there: census AZ14 `hasLabel(Q).both().both().count()` read ~205 ms and three
  // hops ~635, against ~7 / ~10 on the dense weights (`both` reads the out table then the in table, a self-loop twice).
  // An unlabelled two-hop `both` chain keeps item 1091's O(V) degree inner product (~0 ms).
  const bothChain =
    hops.some((h) => h.kind === 'both') && (head.label !== undefined || hops.length >= 3);

  if (
    !midGated &&
    !subGated &&
    !bothChain &&
    !(endGated && head.label !== undefined && !labelGateAtEnd)
  ) {
    return undefined;
  }

  const dense = denseWeights(graph, head.label, hops, gates.map(andGates), start.startTest);

  andStartGateWalks +=
    dense !== undefined && steps.slice(head.next, start.from).some((s) => s.kind === 'and') ? 1 : 0;

  if (dense === undefined) {
    return undefined;
  }

  let total = 0;

  // Item 3561: an index loop. `for…of` over the 200,000-slot `Float64Array` made ONE object per slot (census AP5
  // `V().hasLabel(Q).out().values(n).is(gt(100000)).count()`: 200,187), bisected after inlining the gate changed nothing.
  const { ways } = dense;

  // eslint-disable-next-line prefer-for-of -- per-slot: `for…of` over a Float64Array allocates per element (above)
  for (let slot = 0; slot < ways.length; slot += 1) {
    total += ways[slot];
  }

  return Number.isSafeInteger(total) ? [total] : undefined;
};
