/**
 * Item 3311: `V().as(a).<vertex hops>.select(a).by(k).order()…` is normalized to `V().<the hops reversed>.values(k).order()…`.
 *
 * WHY IT IS THE SAME MULTISET: each walk `v -h1-> … -hn-> w` emits the START `v`'s `k`. Reversing the chain (last hop
 * first, `out` and `in` swapped, `both` kept) walks `w -> … -> v`, so `V().<reversed>` reaches `v` exactly once per walk
 * that started there — the same multiset of start vertices. `values(k)` and `select(a).by(k)` agree on what a vertex
 * emits: its `k` when owned (a stored null included), nothing when missing (probed at item 3291). The STREAM ORDER
 * differs, so an `order()` must come next: it sorts the values, and the contract makes each equal-value group a multiset.
 * The reversed form reaches item 3263's weighted top-k: `V().as(a).out().select(a).by(n).order().by(desc).limit(5)` read
 * 417 ms (200,000 vertices / fanout 8), materializing a path-carrying traverser per walk.
 *
 * Item 3312: vertex gates on the start (`V().hasLabel(L)`) move after the reversed hops, where the weighted rung reads
 * them as per-hop gates. One tag naming the start, bare vertex hops, one key `by`, the default `pop`, and no other tag or path reader.
 */
import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { bare, vertexGateOf } from '../aggregate/walk-count-reduce.js';

const FLIP: Record<string, 'out' | 'in' | 'both'> = { out: 'in', in: 'out', both: 'both' };

export const normalizeSelectStartReversed = (plan: Plan): Plan => {
  const { steps } = plan;
  const [v] = steps;
  // Item 3312: vertex GATES on the start (`hasLabel`, `has`, …) between `V()` and the tag move to AFTER the reversed
  // hops — they filter the reversed walk's END, which is the start — and item 3312's gated weighted top-k reads them.
  let g = 1;

  while (g < steps.length && vertexGateOf(steps[g]) !== undefined) {
    g += 1;
  }

  const startGates = steps.slice(1, g);
  const tag = steps[g];

  if (v?.kind !== 'V' || !bare(v) || tag?.kind !== 'as') {
    return plan;
  }

  let i = g + 1;
  const hops: Step[] = [];

  for (; i < steps.length; i += 1) {
    const s = steps[i];

    if ((s.kind !== 'out' && s.kind !== 'in' && s.kind !== 'both') || !bare(s, ['labels'])) {
      break;
    }

    hops.push({ kind: FLIP[s.kind], labels: s.labels });
  }

  const select = steps[i];
  const order = steps[i + 1];

  if (
    hops.length === 0 ||
    select?.kind !== 'select' ||
    !bare(select, ['labels', 'pop', 'bys']) ||
    select.labels.length !== 1 ||
    select.labels[0] !== tag.label ||
    (select.pop !== undefined && select.pop !== 'last') ||
    select.bys?.length !== 1 ||
    select.bys[0].kind !== 'key' ||
    order?.kind !== 'order' ||
    steps.slice(i + 1).some((s) => s.kind === 'as' || s.kind === 'select' || s.kind === 'path')
  ) {
    return plan;
  }

  const values: Step = { kind: 'values', keys: [select.bys[0].key] };

  return withSteps(plan, [v, ...hops.toReversed(), ...startGates, values, ...steps.slice(i + 1)]);
};
