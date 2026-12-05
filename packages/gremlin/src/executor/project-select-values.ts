/**
 * Item 3262: `<pure element prefix>.project(a).by(k).select(a)` is `values(k)`, and is normalized to it.
 *
 * WHY IT IS THE SAME STREAM (probed): `project(a).by(k)` emits one map per element, `{a: props[k]}` when the element
 * OWNS `k` (a stored null included) and `{}` otherwise; `select(a)` emits the map's `a` and drops a map without it. So
 * each element yields `props[k]` exactly when it carries `k`, which is `values(k)`, a list value staying whole either
 * way. A key inherited from `Object.prototype` (`toString`, …) DIFFERS (`by(k)` tests `Object.hasOwn`, `values` reads
 * through the prototype: the settled prototype-key class) and declines.
 *
 * GUARDS: one project key with one plain key `by`; `select` of that key alone with the default `pop: 'last'` and no
 * `by`; NO `as` step anywhere in the plan (a tag of the same name would compete with the map key); no path reader;
 * and the steps before the `project` item 3151's `pure` set with no `values`, so the frontier is elements (`values` on
 * a scalar raises at plan time, a `project` does not). `out().project(a).by(n).select(a).sum()` read 583 ms against
 * `out().values(n).sum()`'s ~10 (200,000 vertices / fanout 8).
 */
import { withSteps, type Plan, type Step } from '../ast.js';
import { pure } from './union-count-split.js';
import { bare } from './walk-count-reduce.js';

export const normalizeProjectSelectValues = (plan: Plan): Plan => {
  const { steps } = plan;
  const at = steps.findIndex((s) => s.kind === 'project');
  const project = steps[at];
  const select = steps[at + 1];

  if (
    plan.readsPath ||
    at < 1 ||
    project?.kind !== 'project' ||
    select?.kind !== 'select' ||
    !bare(project, ['keys', 'bys']) ||
    !bare(select, ['labels', 'pop']) ||
    (select.pop !== undefined && select.pop !== 'last') ||
    project.keys.length !== 1 ||
    project.bys?.length !== 1 ||
    select.labels.length !== 1 ||
    select.labels[0] !== project.keys[0] ||
    steps.some((s) => s.kind === 'as')
  ) {
    return plan;
  }

  const [by] = project.bys;
  const prefix = steps.slice(0, at);

  if (
    by.kind !== 'key' ||
    by.key in Object.prototype ||
    !pure(prefix) ||
    prefix.some((s) => s.kind === 'values')
  ) {
    return plan;
  }

  const values: Step = { kind: 'values', keys: [by.key] };

  return withSteps(plan, [...prefix, values, ...steps.slice(at + 2)]);
};
