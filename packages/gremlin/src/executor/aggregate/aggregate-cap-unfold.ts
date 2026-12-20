/**
 * Item 3256: `<pure prefix>.aggregate(x).cap(x).unfold().<stream-only tail>` is `<pure prefix>.<tail>`, and is
 * normalized to it.
 *
 * WHY IT IS THE SAME STREAM: `aggregate(x)` collects every traverser of the prefix into `x` in ARRIVAL order (a barrier
 * that passes nothing on), `cap(x)` then emits that collection as ONE list, and `unfold()` opens exactly one level of
 * it (probed: a list-valued property stays whole), so the tail sees the prefix's own stream in the prefix's own order.
 * An empty prefix gives an empty list, which unfolds to nothing, as the prefix itself does.
 *
 * NOTHING ELSE CAN READ `x`: the prefix must be item 3151's `pure` set and the tail the stream-only steps of item 3253
 * (`unfold`, `select(Column.*)`, the global reducers, `is`, `dedup`), none of which reads a side effect, and the plan
 * must not read the path. `out().aggregate(x).cap(x).unfold().count()` read 147 ms (200,000 vertices / fanout 8).
 *
 * Item 3260: `store(x)` too. It fills `x` LAZILY rather than at a barrier, but `cap(x)` is itself a barrier that emits
 * only once the prefix is drained, so it sees the same list in the same arrival order (probed equal to `aggregate`'s,
 * scalars and list values alike). `out().store(x).cap(x).unfold().count()` read 126 ms.
 */
import { withSteps, type Plan } from '../../ast.js';
import { pure } from '../branch/union-count-split.js';
import { bare } from './walk-count-reduce.js';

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
]);

const TAIL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  selectColumn: ['column'],
  is: ['pred'],
};

export const normalizeAggregateCapUnfold = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex((s) => s.kind === 'aggregate' || s.kind === 'store');
  const agg = steps[at];
  const cap = steps[at + 1];
  const unfold = steps[at + 2];

  if (
    plan.readsPath ||
    at < 1 ||
    (agg?.kind !== 'aggregate' && agg?.kind !== 'store') ||
    cap?.kind !== 'cap' ||
    unfold?.kind !== 'unfold' ||
    cap.key !== agg.key ||
    !bare(agg, ['key']) ||
    !bare(cap, ['key']) ||
    !bare(unfold) ||
    !pure(steps.slice(0, at))
  ) {
    return plan;
  }

  const tail = steps.slice(at + 3);

  if (!tail.every((s) => TAIL_OK.has(s.kind) && bare(s, TAIL_FIELDS[s.kind] ?? []))) {
    return plan;
  }

  return withSteps(plan, [...steps.slice(0, at), ...tail]);
};
