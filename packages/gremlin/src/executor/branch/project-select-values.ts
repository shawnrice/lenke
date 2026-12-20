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
import { withSteps, type By, type Plan, type Step } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { pure } from './union-count-split.js';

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
    project.bys?.length !== project.keys.length ||
    new Set(project.keys).size !== project.keys.length ||
    select.labels.length !== 1 ||
    steps.some((s) => s.kind === 'as')
  ) {
    return plan;
  }

  // Item 3363: the SELECTED column among several. The others are discarded by the `select`, so they may go when they
  // cannot raise (a plain key, identity, an `id` / `label` token); any other `by` declines.
  const chosen = project.keys.indexOf(select.labels[0]);
  const by = project.bys[chosen];
  const prefix = steps.slice(0, at);

  if (
    chosen < 0 ||
    by === undefined ||
    !project.bys.every((b, i) => i === chosen || cannotRaise(b) || vertexDegreeBy(b, prefix)) ||
    !pure(prefix) ||
    prefix.some((s) => s.kind === 'values')
  ) {
    return plan;
  }

  const replaced = columnAsStep(by);

  return replaced === undefined
    ? plan
    : withSteps(plan, [...prefix, replaced, ...steps.slice(at + 2)]);
};

/** A `by` that cannot raise on an element: its value is only discarded here. */
const cannotRaise = (by: By): boolean =>
  by.kind === 'identity' ||
  by.kind === 'key' ||
  (by.kind === 'token' && (by.token === 'id' || by.token === 'label'));

const VERTEX_HOPS: ReadonlySet<string> = new Set(['out', 'in', 'both']);
const EDGE_MOVES: ReadonlySet<string> = new Set(['E', 'outE', 'inE', 'bothE']);

/**
 * Item 3631: a DISCARDED `by(<out|in|both(labels)>.count())` over a VERTEX frontier cannot raise either: a vertex hop is
 * valid on a vertex and `count()` emits exactly one number. VERTEX FRONTIER means a `V()` head and no edge-moving step
 * in the (pure) prefix, so dropping the column can never hide a static frontier error it would have raised (a vertex
 * hop on an edge). Census AV8 `hasLabel(Q).project(a, b).by(out().count()).by(in().count()).select(a).sum()` ran the
 * projection per start (400k objects) because the other column was a traversal.
 */
const vertexDegreeBy = (by: By, prefix: readonly Step[]): boolean => {
  if (by.kind !== 'traversal' || by.direction !== undefined || by.plan.readsPath) {
    return false;
  }

  const [hop, count, ...extra] = by.plan.steps;

  return (
    extra.length === 0 &&
    hop !== undefined &&
    VERTEX_HOPS.has(hop.kind) &&
    bare(hop, ['labels']) &&
    count?.kind === 'count' &&
    bare(count) &&
    prefix[0]?.kind === 'V' &&
    !prefix.some((s) => EDGE_MOVES.has(s.kind))
  );
};

const REDUCERS: ReadonlySet<string> = new Set(['sum', 'mean', 'min', 'max', 'count']);

/**
 * The selected column as a step, or `undefined`.
 *
 * - A plain key `by(k)` is `values(k)` (item 3262's rule; a key inherited from `Object.prototype` declines).
 * - Item 3363: a TRAVERSAL `by(<pure steps>.<global reducer>())` is `local(<that traversal>)`. `evalBy` keeps the
 *   sub-run's FIRST output, or omits the key when there is none (which the `select` then drops), and a global reducer
 *   emits at most one value, which `local` emits as is. The body must be item 3151's `pure` set: a `by` runs on a FRESH
 *   traverser (no tags, no path) while `local` runs on the current one, so a tag or path reader would differ.
 *   `project(a, b).by(n).by(out().values(n).sum()).select(b).sum()` read 45 ms against `local(…).sum()`'s 13.
 */
const columnAsStep = (by: By): Step | undefined => {
  if (by.kind === 'key') {
    return by.key in Object.prototype ? undefined : { kind: 'values', keys: [by.key] };
  }

  if (by.kind !== 'traversal' || by.direction !== undefined || by.plan.readsPath) {
    return undefined;
  }

  const { steps } = by.plan;
  const reduce = steps.at(-1);

  return reduce !== undefined &&
    REDUCERS.has(reduce.kind) &&
    bare(reduce) &&
    steps.length >= 2 &&
    pure(steps.slice(0, -1))
    ? { kind: 'local', plan: by.plan }
    : undefined;
};
