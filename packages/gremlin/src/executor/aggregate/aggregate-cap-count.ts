/**
 * Item 3178: a trailing `aggregate(x).cap(x).count(local)` (or `store(x)`) is `count()`, and is normalized to it.
 *
 * `aggregate(x)` collects EVERY traverser reaching it into `x` (duplicates kept), `cap(x)` emits that collection once,
 * and `count(local)` is its length: the number of traversers that reached the `aggregate`, which is what a global
 * `count()` there answers. An empty stream collects `[]`, whose length is 0, as `count()` answers. Probed:
 * `out().aggregate(x).cap(x).count(local)` and `out().count()` both gave `[10]` over parallel edges, and `[0]` over an
 * empty stream.
 *
 * WHY: the `count()` spelling takes the count shortcuts; this one built the collection (73 ms at 200,000 vertices /
 * fanout 8 for `out()`, against ~0).
 *
 * CONSERVATIVE about the key: the three steps must be the plan's last three, bare, on the same key, and the key must not
 * appear ANYWHERE earlier in the plan (another `aggregate` / `store` into it would add to the collection; a `select` /
 * `where` reading it would see it). The check is a textual search of the earlier steps, so a false match only declines.
 */
import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { bare } from './walk-count-reduce.js';

/**
 * Item 3185: a trailing bare `fold().count(local)` is `count()` too: `fold()` collects the whole stream into one list
 * (a list-valued item stays ONE element) and `count(local)` is its length; an empty stream folds to `[]`, length 0.
 * Probed equal: `[4]` / `[4]` over list-valued properties, `[0]` / `[0]` over an empty stream.
 * `out().values(n).fold().count(local)` built a 1.6M-element list (250 ms at 200,000 vertices / fanout 8).
 */
const foldCountLocal = (steps: readonly Step[]): readonly Step[] | undefined => {
  const n = steps.length;
  const [fold, count] = steps.slice(n - 2);

  return n >= 3 &&
    fold.kind === 'fold' &&
    bare(fold) &&
    count.kind === 'count' &&
    count.scope === 'local' &&
    bare(count, ['scope'])
    ? [...steps.slice(0, n - 2), { kind: 'count' }]
    : undefined;
};

export const normalizeAggregateCapCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const n = steps.length;
  const folded = foldCountLocal(steps);

  if (folded !== undefined) {
    return withSteps(plan, folded);
  }

  if (n < 4) {
    return plan;
  }

  const [collect, cap, count] = steps.slice(n - 3);

  if (
    (collect.kind !== 'aggregate' && collect.kind !== 'store') ||
    !bare(collect, ['key']) ||
    cap.kind !== 'cap' ||
    !bare(cap, ['key']) ||
    cap.key !== collect.key ||
    count.kind !== 'count' ||
    count.scope !== 'local' ||
    !bare(count, ['scope'])
  ) {
    return plan;
  }

  const earlier = steps.slice(0, n - 3);

  if (
    JSON.stringify(earlier, (_k, v: unknown) => (typeof v === 'symbol' ? String(v) : v)).includes(
      JSON.stringify(collect.key),
    )
  ) {
    return plan;
  }

  const next: Step[] = [...earlier, { kind: 'count' }];

  return withSteps(plan, next);
};
