// `by('k')` on a value that is not an Element or a Map RAISES in both engines (owner ruling 2026-12-13, Q3), as
// TinkerPop 3.7.3 does: `The by("k") modulator can only be applied to a traverser that is an Element or a Map`,
// verified in gremlin-console for dedup, order, group, groupCount, select, project, where, math and path, over
// strings, integers and a folded list. (A `path().by('k')` whose ELEMENT lacks `k` is filtered first and answers `[]`
// there; once the by reaches the scalar it raises.)
//
// Before the ruling the engines disagreed with TinkerPop AND each other: TS passed the scalar through for
// dedup/order and skipped it for groupCount; native answered `[3]`, `["2"]`, `{"null":3}` on the shapes item 3694
// probed.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import {
  V,
  dedupe,
  fold,
  group,
  groupCount,
  order,
  planToGremlin,
  project,
  select,
  toArray,
  traversal,
  values,
  as_,
  path,
  union,
  identity,
  type Plan,
} from '@lenke/gremlin';
import { deserialize } from '@lenke/serialization';

import { nativeBackend } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  '{"type":"node","id":"1","labels":["P"],"properties":{"k":3,"n":"a"}}',
  '{"type":"node","id":"2","labels":["P"],"properties":{"k":1,"n":"b"}}',
  '{"type":"node","id":"3","labels":["P"],"properties":{"k":3,"n":"c"}}',
  '{"type":"edge","id":"e1","from":"1","to":"2","labels":["E"],"properties":{"w":7}}',
].join('\n');

const RAISE = 'can only be applied to a traverser that is an Element or a Map';

const outcome = (f: () => unknown): string => {
  try {
    return JSON.stringify(f(), (_k, x: unknown) => (x instanceof Map ? Object.fromEntries(x) : x));
  } catch (error) {
    return (error as Error).message.includes(RAISE)
      ? 'BY-FAULT'
      : `THROW ${(error as Error).message}`;
  }
};

describe("by('k') on a scalar or list raises in both engines (Q3)", () => {
  const nat = graphFromNdjson(nativeBackend(), NDJSON);
  const ts = deserialize(NDJSON, 'ndjson', new Graph());
  const both = (plan: Plan): [string, string] => [
    outcome(() => nat.gremlin(planToGremlin(plan))),
    outcome(() => [...toArray(plan, ts)]),
  ];

  const faults: Record<string, Plan> = {
    'values(k).dedup().by(k)': traversal(V(), values('k'), dedupe().by('k')),
    'values(n).dedup().by(k)': traversal(V(), values('n'), dedupe().by('k')),
    'values(k).order().by(k)': traversal(V(), values('k'), order().by('k')),
    'values(n).groupCount().by(k)': traversal(V(), values('n'), groupCount().by('k')),
    'values(k).group().by(k)': traversal(V(), values('k'), group().by('k')),
    'values(k).as(a).select(a).by(k)': traversal(V(), values('k'), as_('a'), select('a').by('k')),
    'values(k).project(x).by(k)': traversal(V(), values('k'), project('x').by('k')),
    'values(k).fold().order().by(k)': traversal(V(), values('k'), fold(), order().by('k')),
    'values(k).path().by(k)': traversal(V(), values('k'), path().by('k')),
    // A MIXED stream (an unknown frontier: vertices AND their values). Natively the absent-key gate runs here, and a
    // bare presence test would FILTER the scalar rows before the by() saw them — answering where TinkerPop raises.
    'union(values(k), identity()).dedup().by(k)': traversal(
      V(),
      union(values('k'), identity()),
      dedupe().by('k'),
    ),
    'union(values(n), identity()).groupCount().by(k)': traversal(
      V(),
      union(values('n'), identity()),
      groupCount().by('k'),
    ),
  };

  for (const [name, plan] of Object.entries(faults)) {
    test(`${name} raises`, () => {
      expect(both(plan)).toEqual(['BY-FAULT', 'BY-FAULT']);
    });
  }

  // CONTROLS: an element or a Map row is keyed as before, and both engines agree.
  test('an element stream is keyed by its property (control)', () => {
    const [native, tsOut] = both(traversal(V(), order().by('k'), values('n')));

    expect(tsOut).toBe('["b","a","c"]');
    expect(native).toBe(tsOut);
  });

  test('a Map row is keyed by its entry (control)', () => {
    const [native, tsOut] = both(
      traversal(V(), project('k').by('k'), order().by('k'), select('k')),
    );

    expect(tsOut).toBe('[1,3,3]');
    expect(native).toBe(tsOut);
  });

  test('an element LACKING the key is filtered, not raised (control)', () => {
    const [native, tsOut] = both(traversal(V(), dedupe().by('zz'), values('n')));

    expect(tsOut).toBe('[]');
    expect(native).toBe(tsOut);
  });
});
