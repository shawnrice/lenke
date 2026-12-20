/**
 * Item 2869: `withSteps(plan, steps)` and `rewritten` build a plan as an EXPLICIT literal instead of `{ ...plan, steps }`,
 * whose generic object clone was 12.8% of a built point lookup. The contract is the spread's, with one deliberate
 * difference:
 *
 * - every string-keyed field equals the spread's, in the same key order (one hidden class, one JSON shape);
 * - the two symbol cache slots are RESET rather than copied, since they describe the PARENT's step list;
 * - an ABSENT `mutates` (a plan serialized before item 2867) stays absent. The executor reads `mutates === false`
 *   as "stable" and anything else as "may mutate", so a literal that defaulted the flag to `false` would turn on the
 *   tree-key memo that item 1922 proved is a wrong answer under mutation. The last test drives exactly that
 *   through `rewritten`, using a vacuous `hasLabel` that `dropVacuousLabels` removes.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { withSteps, type Plan } from '../../ast.js';
import {
  V,
  count,
  effectivePlan,
  hasLabel,
  out,
  property,
  toArray,
  traversal,
  tree,
  union,
} from '../../index.js';

const t = traversal;

const cyclic = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { n: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: { n: 2 } });
  const c = g.addVertex({ id: 'c', labels: ['P'], properties: { n: 3 } });

  g.addEdge({ id: 'ab', from: a, to: b, labels: ['E'], properties: {} });
  g.addEdge({ id: 'bc', from: b, to: c, labels: ['E'], properties: {} });
  g.addEdge({ id: 'ca', from: c, to: a, labels: ['E'], properties: {} });

  return g;
};

describe('withSteps equals the spread it replaced (item 2869)', () => {
  test('same string fields in the same order; cache slots reset', () => {
    const plans = [
      t(V(), out(), count()),
      t(V(), union(t(out()), t(out('E'))), count()),
      t(V(), out('E'), property('z', 2), tree()),
    ];

    for (const plan of plans) {
      // Populate the parent's cache slots, so a COPY of them would be visible.
      effectivePlan(plan, cyclic(), false);

      const steps = plan.steps.slice(0, 2);
      const spread = { ...plan, steps };
      const made = withSteps(plan, steps);

      expect(Object.keys(made)).toStrictEqual(Object.keys(spread));

      for (const key of Object.keys(spread) as (keyof Plan)[]) {
        expect(made[key]).toBe(spread[key]);
      }

      for (const sym of Object.getOwnPropertySymbols(spread)) {
        expect((made as unknown as Record<symbol, unknown>)[sym]).toBeUndefined();
      }
    }
  });

  test('an absent mutates flag stays absent', () => {
    const legacy = { ...t(V(), out()) } as Record<string, unknown>;

    delete legacy.mutates;

    expect((withSteps(legacy as never, []) as { mutates?: boolean }).mutates).toBeUndefined();
  });

  test('a legacy plan rewritten by dropVacuousLabels still keeps tree() keys correct', () => {
    const fresh = t(V(), hasLabel('P'), out('E'), property('z', 2), tree());
    // The JSON round-trip IS the property: `serialize.ts` is a bare `JSON.stringify` / `JSON.parse`.
    // eslint-disable-next-line unicorn/prefer-structured-clone -- see above
    const legacy = JSON.parse(JSON.stringify(fresh)) as Record<string, unknown>;

    delete legacy.mutates;

    // The rewrite really happens: every vertex is a P, so the label filter is vacuous and dropped.
    const eff = effectivePlan(legacy as never, cyclic(), false);

    expect(eff.steps.map((s) => s.kind)).not.toContain('hasLabel');
    expect((eff as { mutates?: boolean }).mutates).toBeUndefined();

    const want = JSON.stringify(toArray(fresh, cyclic()));

    expect(JSON.stringify(toArray(legacy as never, cyclic()))).toBe(want);
  });
});
