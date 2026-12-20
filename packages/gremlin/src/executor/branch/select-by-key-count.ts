/**
 * Item 3291: `<element prefix with as(l…)>.select(l1[, l2…]).by(k).count()` is normalized to the prefix with a
 * `hasKey(k)` where each selected label was tagged, every `as` dropped, and no `select`.
 *
 * WHY THE COUNT IS THE SAME. `select(…).by(k)` keeps a traverser exactly when EVERY selected element owns `k` — a stored
 * null is kept (it projects as null), a missing key drops the traverser (probed: four walks, two with a keyless end,
 * answer 2, and `select(a).by(n)` drops the keyless one too). That is `hasKey(k)` on the element at each tag, and a
 * filter on the element there filters the same walks it does at the end, because nothing between changes which element
 * the tag holds. `count()` reads only how many arrive, so the projected values never matter.
 *
 * The prefix must be item 3151's `pure` element steps (no `values` / `is`: the tagged value must be an element) plus
 * `as` steps, each selected label tagged exactly ONCE (so `pop` cannot choose between two), the `select` bare but for
 * one key `by`, and the key not one `Object.prototype` carries (the settled prototype-key class). Once the `select` is
 * gone nothing reads a tag, so every `as` is dropped, and the walk-count routes take the plan:
 * `out().as(a).out().as(b).select(a, b).by(n).count()` read 7634 ms (200,000 vertices / fanout 8).
 */
import type { Plan, Step } from '../../ast.js';
import { withSteps } from '../../ast.js';
import { bare } from '../aggregate/walk-count-reduce.js';
import { pure } from './union-count-split.js';

const elementStep = (s: Step): boolean => s.kind !== 'values' && s.kind !== 'is' && pure([s]);

export const normalizeSelectByKeyCount = (plan: Plan): Plan => {
  const { steps } = plan;
  const select = steps.at(-2);
  const count = steps.at(-1);

  if (
    select?.kind !== 'select' ||
    !bare(select, ['labels', 'pop', 'bys']) ||
    // `pop` other than the default `last`: `all` yields a LIST, which `by(k)` does not read as the tagged element.
    (select.pop !== undefined && select.pop !== 'last') ||
    select.bys?.length !== 1 ||
    count?.kind !== 'count' ||
    !bare(count)
  ) {
    return plan;
  }

  const [by] = select.bys;
  const prefix = steps.slice(0, -2);

  if (
    by.kind !== 'key' ||
    by.key in Object.prototype ||
    !prefix.every((s) => s.kind === 'as' || elementStep(s))
  ) {
    return plan;
  }

  const tags = prefix.filter((s) => s.kind === 'as').map((s) => (s as { label: string }).label);

  if (!select.labels.every((l) => tags.filter((t) => t === l).length === 1)) {
    return plan;
  }

  const wanted = new Set(select.labels);
  const next: Step[] = [];

  for (const s of prefix) {
    if (s.kind !== 'as') {
      next.push(s);
    } else if (wanted.has(s.label)) {
      next.push({ kind: 'hasKey', keys: [by.key] });
    }
  }

  return withSteps(plan, [...next, count]);
};
