// An element projection (`values`/`id`/`label`/…) on a DEFINITE Map frontier faults in BOTH engines, as TinkerPop
// 3.7.3 throws (`ClassCastException` to `Element`, verified against gremlin-console for `elementMap().values()`,
// `valueMap().values()` and `project(..).values()`). Owner ruling 2026-12-09, item 3171: before it, TS crashed with
// a raw `TypeError` on an `elementMap()` row (vertex-SHAPED, no property bag) and answered `[]` on a `valueMap()`
// row, while native answered `[]` for both.
//
// The Map producers are the SAME five in both engines (TS `MAP_STEPS`, native `map_is_definite`). An UNKNOWN
// frontier (a branch output) never faults in either, and the two engines still agree there.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import {
  V,
  constant,
  elementMap,
  groupCount,
  id,
  label,
  order,
  outE,
  planToGremlin,
  project,
  select,
  toArray,
  traversal,
  union,
  valueMap,
  values,
  type Plan,
} from '@lenke/gremlin';
import { deserialize } from '@lenke/serialization';

import { nativeBackend } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  '{"type":"node","id":"1","labels":["P"],"properties":{"k":3,"n":"a"}}',
  '{"type":"node","id":"2","labels":["P"],"properties":{"k":1,"n":"b"}}',
  '{"type":"edge","id":"e1","from":"1","to":"2","labels":["E"],"properties":{"n":7}}',
].join('\n');

// Row order is unspecified (owner ruling); groupCount's Map serializes as an object whose key order is free too.
const sorted = (json: string): string => {
  const v: unknown = JSON.parse(json);

  return JSON.stringify(
    Array.isArray(v)
      ? v
          .map((x) =>
            x !== null && typeof x === 'object'
              ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
              : x,
          )
          .map((x) => JSON.stringify(x))
          .sort()
      : v,
  );
};

const outcome = (f: () => unknown): string => {
  try {
    return JSON.stringify(f(), (_k, x: unknown) => (x instanceof Map ? Object.fromEntries(x) : x));
  } catch (error) {
    return (error as Error).message.includes('map')
      ? 'MAP-FAULT'
      : `THROW ${(error as Error).message}`;
  }
};

describe('an element projection on a Map frontier faults in both engines (item 3171)', () => {
  const nat = graphFromNdjson(nativeBackend(), NDJSON);
  const ts = deserialize(NDJSON, 'ndjson', new Graph());
  const both = (plan: Plan): [string, string] => [
    outcome(() => nat.gremlin(planToGremlin(plan))),
    outcome(() => [...toArray(plan, ts)]),
  ];

  const faults: Record<string, Plan> = {
    'elementMap().values(k)': traversal(V(), elementMap(), values('k')),
    'valueMap().values(k)': traversal(V(), valueMap(), values('k')),
    'project(a).by(k).values(a)': traversal(V(), project('a').by('k'), values('a')),
    'groupCount().by(k).values(k)': traversal(V(), groupCount().by('k'), values('k')),
    'elementMap().id()': traversal(V(), elementMap(), id()),
    'valueMap().label()': traversal(V(), valueMap(), label()),
  };

  for (const [name, plan] of Object.entries(faults)) {
    test(`${name} faults`, () => {
      expect(both(plan)).toEqual(['MAP-FAULT', 'MAP-FAULT']);
    });
  }

  test('the Map entry is read with select(key), and both engines agree', () => {
    const plan = traversal(V(), elementMap(), select('k'));
    const [native, tsOut] = both(plan);

    expect(tsOut).toBe('[3,1]');
    expect(native).toBe(tsOut);
  });

  // An `elementMap()` row is vertex-SHAPED, so TS used to take it for a vertex: `select(k)` skipped its own entry
  // and `by(k)` crashed reading an absent property bag. Native read the entry all along.
  const mapReads: Record<string, Plan> = {
    'elementMap().order().by(k).select(k)': traversal(
      V(),
      elementMap(),
      order().by('k'),
      select('k'),
    ),
    'elementMap().groupCount().by(k)': traversal(V(), elementMap(), groupCount().by('k')),
    'outE().elementMap().select(n)': traversal(V(), outE(), elementMap(), select('n')),
  };

  for (const [name, plan] of Object.entries(mapReads)) {
    test(`${name} reads the row's entry, and both engines agree`, () => {
      const [native, tsOut] = both(plan);

      expect(tsOut).not.toContain('THROW');
      expect(sorted(native)).toBe(sorted(tsOut));
    });
  }

  test('an UNKNOWN frontier (a branch output) does not fault, and both engines agree', () => {
    const plan = traversal(V(), union(valueMap(), constant(1)), values('k'));
    const [native, tsOut] = both(plan);

    expect(tsOut).not.toContain('FAULT');
    expect(native).toBe(tsOut);
  });

  test('an element frontier is unaffected (control)', () => {
    expect(both(traversal(V(), values('k')))).toEqual(['[3,1]', '[3,1]']);
  });
});
