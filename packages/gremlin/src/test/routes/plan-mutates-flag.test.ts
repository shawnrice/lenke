/**
 * Item 2867: a plan's `mutates` flag is CARRIED BY CONSTRUCTION, as `readsPath` and `mayFault` are, instead of
 * `planMutates` walking the whole tree on every `toArray` call (11.5% of a built point lookup). The recursive
 * `planMutates` stays as the ORACLE: over a corpus that buries mutation steps at every depth and under every sub-plan
 * carrier — `union`, `choose`'s test and branches, `optional`, `sideEffect`, `local`, `coalesce`, `repeat`, a `path`
 * step's `by` — the flag
 * must equal the oracle, on the built plan and on the plan the executor actually runs (`effectivePlan`, whose rewrites
 * inherit the flag through `...plan`).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  addV,
  choose,
  coalesce,
  count,
  drop,
  effectivePlan,
  has,
  identity,
  local,
  optional,
  out,
  path,
  planMutates,
  property,
  repeat,
  sideEffect,
  toArray,
  traversal,
  tree,
  union,
  values,
} from '../../index.js';

const t = traversal;
const corpus = () => [
  // read-only
  t(V(), out(), count()),
  t(V(), has('k', { op: 'eq', value: 1 } as never), values('k')),
  t(V(), union(t(out()), t(identity())), count()),
  t(V(), choose(t(out()), t(out()), t(identity())), count()),
  t(V(), local(t(out(), count()))),
  // top-level mutation
  t(V(), drop()),
  t(addV('X')),
  t(V(), property('k', 1)),
  // mutation nested one level
  t(V(), union(t(addV('X')), t(out())), count()),
  t(V(), sideEffect(t(property('k', 2))), count()),
  t(V(), optional(t(drop()))),
  t(V(), coalesce(t(out()), t(addV('Y')))),
  t(V(), choose(t(out()), t(identity()), t(drop()))),
  t(V(), choose(t(sideEffect(t(drop()))), t(out()), t(identity()))),
  // nested two levels
  t(V(), local(t(union(t(out()), t(sideEffect(t(addV('Z'))))))), count()),
  t(V(), repeat(t(out(), sideEffect(t(property('seen', true))))).times(2), count()),
  // A step that is BOTH path-reading and fault-capable (`path`) carrying a mutating sub-plan in a `by`: the case that
  // decides whether `analyzeStep` may return early on `reads && faults` alone (it may not).
  t(V(), out(), path().by(t(property('k', 1)))),
  t(V(), out(), path().by(t(values('k')))),
];

describe('the mutates flag is carried by construction (item 2867)', () => {
  test('it equals the recursive oracle on every built plan', () => {
    const plans = corpus();
    let mutating = 0;

    for (const plan of plans) {
      expect(plan.mutates).toBe(planMutates(plan));

      if (plan.mutates) {
        mutating += 1;
      }
    }

    expect(plans).toHaveLength(18);
    expect(mutating).toBe(12);
  });

  test('it survives the executor rewrites that produce the plan that actually runs', () => {
    const g = new Graph();

    for (const plan of corpus()) {
      for (const tracksPath of [false, true]) {
        const eff = effectivePlan(plan, g, tracksPath);

        expect(eff.mutates).toBe(planMutates(eff));
      }
    }
  });

  // A plan serialized BEFORE item 2867 has no `mutates` key, and `deserialize` is a bare `JSON.parse`. The executor
  // must read that absence as "mutates" (`=== false`, not `!`), or it turns on the tree-key memo that item 1922 showed
  // is a wrong answer under mutation. Item 1922's discriminating fixture: a CYCLE, so an element is keyed clean, then
  // mutated, then keyed again.
  test('a legacy plan without the flag is treated as mutating, so the tree keys stay correct', () => {
    const cyclic = () => {
      const g = new Graph();
      const a = g.addVertex({ id: 'a', labels: ['P'], properties: { n: 1 } });
      const b = g.addVertex({ id: 'b', labels: ['P'], properties: { n: 2 } });
      const c = g.addVertex({ id: 'c', labels: ['P'], properties: { n: 3 } });

      g.addEdge({ id: 'ab', from: a, to: b, labels: ['E'], properties: {} });
      g.addEdge({ id: 'bc', from: b, to: c, labels: ['E'], properties: {} });
      g.addEdge({ id: 'ca', from: c, to: a, labels: ['E'], properties: {} });

      return g;
    };
    const fresh = t(V(), out('E'), property('z', 2), tree());
    // The JSON round-trip IS the property: `serialize.ts` is a bare `JSON.stringify` / `JSON.parse`.
    // eslint-disable-next-line unicorn/prefer-structured-clone -- see above
    const legacy = JSON.parse(JSON.stringify(fresh)) as Record<string, unknown>;

    delete legacy.mutates;
    expect('mutates' in legacy).toBe(false);

    const want = JSON.stringify(toArray(fresh, cyclic()));

    expect(JSON.stringify(toArray(legacy as never, cyclic()))).toBe(want);
  });
});
