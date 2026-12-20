/**
 * Item 3563: `project(…).order().by(select(<k>) [, dir])` is `project(…).order().by(<k> [, dir])` when `<k>` is one of
 * the project's own keys and no `as(<k>)` names a path position.
 *
 * WHY IT IS THE SAME KEY: a `project` row is a Map of its keys, and this engine OMITS a key whose `by` yields nothing
 * (probed: `project('n','k').by('n').by('k')` over a vertex without `k` gives `{n}`). `select(<k>)` reads a Map's key
 * first and falls back to a path label; `by(<k>)` reads the key (`evalBy`'s Map arm) and yields NO_VALUE when it is
 * absent. With no path label of that name, both read the key or both find nothing, and the order step drops a missing
 * key either way (probed: the two spellings give the same rows on a row missing `k`).
 *
 * WHY: the key spelling reaches the keyed top-k heap; the sub-traversal ran a generator per row. Census BC5
 * `V().hasLabel(Q).project(n, d).by(n).by(out().count()).order().by(select(d), desc).limit(5)` made 1.07M objects
 * and read 28.7 ms at 66,667 rows.
 */
import type { By, Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { bare } from './vertex-gate.js';

const selectKeyOf = (
  by: By,
  keys: readonly string[],
  labels: ReadonlySet<string>,
): string | undefined => {
  if (by.kind !== 'traversal' || by.plan.steps.length !== 1) {
    return undefined;
  }

  const [step] = by.plan.steps;

  // `pop` (the builder sets `'last'`) chooses among repeated PATH labels only, and a path label of this name is
  // excluded below, so it cannot change what is read. `bys` would project the selected value, and is refused.
  if (step.kind !== 'select' || !bare(step, ['labels', 'pop']) || step.labels.length !== 1) {
    return undefined;
  }

  const [key] = step.labels;

  return keys.includes(key) && !labels.has(key) ? key : undefined;
};

export const normalizeOrderBySelectKey = (plan: Plan): Plan => {
  const { steps } = plan;

  if (!steps.some((s) => s.kind === 'order')) {
    return plan;
  }

  const labels = new Set<string>();

  for (const s of steps) {
    if (s.kind === 'as') {
      labels.add(s.label);
    }
  }

  let changed = false;
  const next: Step[] = steps.map((step, i) => {
    const prev = steps[i - 1];

    if (step.kind !== 'order' || prev?.kind !== 'project' || step.bys === undefined) {
      return step;
    }

    const bys = step.bys.map((by): By => {
      const key = selectKeyOf(by, prev.keys, labels);

      if (key === undefined) {
        return by;
      }

      changed = true;

      return by.direction === undefined
        ? { kind: 'key', key }
        : { kind: 'key', key, direction: by.direction };
    });

    return { ...step, bys };
  });

  return changed ? withSteps(plan, next) : plan;
};
