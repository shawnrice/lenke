// Owner ruling 2026-12-09 (#4), item 3697: Gremlin's negated predicates follow TinkerPop 3.7.3, in BOTH engines.
//
// (a) `has(k, p)` REQUIRES the key for every `p`: `has(k, neq(3))` / `has(k, without(...))` / `has(k, not(...))` no
//     longer keep an element that lacks `k`. "Missing or different" is spelled `not(has(k, eq(3)))`.
// (x) A stored null IS a value: it passes `neq(3)` (null is not 3), and `eq(null)` matches exactly the stored nulls.
//
// The expected rows are TinkerPop's own, from gremlin-console 3.7.3 with `allowNullPropertyValues` on this fixture
// (`k` = 5, '5', null, absent, [1, 2], 3). Before the ruling TS kept the key-less vertex under `has(k, neq)` and native
// also dropped the stored null under every negation.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import {
  V,
  count,
  gt,
  has,
  is,
  neq,
  not,
  planToGremlin,
  toArray,
  traversal,
  values,
  where,
  without,
  eq,
  type Plan,
} from '@lenke/gremlin';
import { deserialize } from '@lenke/serialization';

import { nativeBackend } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  '{"type":"node","id":"v5","labels":["p"],"properties":{"name":"v5","k":5}}',
  '{"type":"node","id":"vs5","labels":["p"],"properties":{"name":"vs5","k":"5"}}',
  '{"type":"node","id":"vnull","labels":["p"],"properties":{"name":"vnull","k":null}}',
  '{"type":"node","id":"vabsent","labels":["p"],"properties":{"name":"vabsent"}}',
  '{"type":"node","id":"vlist","labels":["p"],"properties":{"name":"vlist","k":[1,2]}}',
  '{"type":"node","id":"v3","labels":["p"],"properties":{"name":"v3","k":3}}',
].join('\n');

// Row order is unspecified (owner ruling): compare as multisets.
const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('negated Gremlin predicates follow TinkerPop in both engines (item 3697)', () => {
  const nat = graphFromNdjson(nativeBackend(), NDJSON);
  const ts = deserialize(NDJSON, 'ndjson', new Graph());

  const cases: [string, Plan, unknown[]][] = [
    ['values(k).is(neq(3))', traversal(V(), values('k'), is(neq(3))), [5, '5', null, [1, 2]]],
    ['values(k).is(neq(3)).count()', traversal(V(), values('k'), is(neq(3)), count()), [4]],
    [
      'has(k, neq(3))',
      traversal(V(), has('k', neq(3)), values('name')),
      ['v5', 'vs5', 'vnull', 'vlist'],
    ],
    [
      'has(k, without(3, 5))',
      traversal(V(), has('k', without(3, 5)), values('name')),
      ['vs5', 'vnull', 'vlist'],
    ],
    [
      'where(values(k).is(neq(3)))',
      traversal(V(), where(traversal(values('k'), is(neq(3)))), values('name')),
      ['v5', 'vs5', 'vnull', 'vlist'],
    ],
    [
      'has(k, not(eq(3)))',
      traversal(V(), has('k', not(eq(3))), values('name')),
      ['v5', 'vs5', 'vnull', 'vlist'],
    ],
    ['has(k, gt(1)) (control)', traversal(V(), has('k', gt(1)), values('name')), ['v5', 'v3']],
    [
      'not(has(k, eq(3))) keeps the key-less vertex',
      traversal(V(), not(has('k', eq(3))), values('name')),
      ['v5', 'vs5', 'vnull', 'vabsent', 'vlist'],
    ],
  ];

  for (const [name, plan, want] of cases) {
    test(`${name}: TS and native answer TinkerPop's rows`, () => {
      expect(bag([...toArray(plan, ts)])).toEqual(bag(want));
      expect(bag(nat.gremlin(planToGremlin(plan)))).toEqual(bag(want));
    });
  }

  // A null LITERAL cannot pass through `planToGremlin`, so native is asked in Gremlin text and TS through the plan.
  const nullLiteral: [string, string, Plan, unknown[]][] = [
    [
      'eq(null)',
      "g.V().has('k', eq(null)).values('name')",
      traversal(V(), has('k', eq(null)), values('name')),
      ['vnull'],
    ],
    [
      'neq(null)',
      "g.V().has('k', neq(null)).values('name')",
      traversal(V(), has('k', neq(null)), values('name')),
      ['v5', 'vs5', 'vlist', 'v3'],
    ],
  ];

  for (const [name, text, plan, want] of nullLiteral) {
    test(`has(k, ${name}): TS and native answer TinkerPop's rows`, () => {
      expect(bag([...toArray(plan, ts)])).toEqual(bag(want));
      expect(bag(nat.gremlin(text))).toEqual(bag(want));
    });
  }
});
