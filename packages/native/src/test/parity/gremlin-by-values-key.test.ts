import { describe, expect, test } from 'bun:test';

/**
 * Item 2959: `by(values('k'))` in a KEY position means the property `k`, in BOTH engines.
 *
 * Native grouped `group().by(values('k'))` by ELEMENT ID (the key parsed as the value-by `Reduce(Collect, Prop)` and
 * fell through to "group by the element"), and RAISED on `groupCount().by(values('k'))` (`by_key_expr` knew only a
 * string key and the id/label tokens). TS's `evalBy` takes a traversal by's first output: over an element, the
 * stored value or nothing. Found by item 2958's fuzzer branch, which failed on every seed.
 */
import { Graph } from '@lenke/core';
import {
  V,
  count,
  dedupe,
  group,
  groupCount,
  order,
  out,
  planToGremlin,
  toArray,
  traversal,
  values,
} from '@lenke/gremlin';
import type { Plan } from '@lenke/gremlin';
import { deserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const L: string[] = [];
const KS: unknown[] = ['a', 'b', null, 'a', 3, 'c'];

for (let i = 0; i < 12; i++) {
  // Vertex 4, 8: ABSENT key. A stored null, a number and repeats otherwise.
  const properties: Record<string, unknown> =
    i % 4 === 0 && i > 0 ? { n: i } : { k: KS[i % KS.length], n: i };

  L.push(JSON.stringify({ type: 'node', id: `v${i}`, labels: ['P'], properties }));
}

for (let i = 0; i < 12; i++) {
  for (const d of [1, 5]) {
    L.push(
      JSON.stringify({
        type: 'edge',
        id: `e${i}-${d}`,
        labels: ['E'],
        from: `v${i}`,
        to: `v${(i + d) % 12}`,
      }),
    );
  }
}

const NDJSON = L.join('\n');
const suite = nativeReady ? describe : describe.skip;

/** Canonical JSON: a Map (or a native map object) as its entries sorted by key, so first-seen order is not compared. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => {
    if (x instanceof Map) {
      return Object.fromEntries([...x].map(([k, c]) => [String(k), c]).sort());
    }

    if (x !== null && typeof x === 'object' && !Array.isArray(x)) {
      return Object.fromEntries(Object.entries(x as Record<string, unknown>).sort());
    }

    return x;
  });

suite('by(values(k)) in a key position is the property in both engines (item 2959)', () => {
  const nat = graphFromNdjson(nativeBackend(), NDJSON);
  const ts = deserialize(NDJSON, 'ndjson', new Graph());
  const agree = (plan: Plan): void => {
    const text = planToGremlin(plan);

    expect(`${text} ${canon(nat.gremlin(text))}`).toBe(`${text} ${canon(toArray(plan, ts))}`);
  };

  test('group().by(values(k)).by(count()) groups by the VALUE, not the element', () => {
    for (const hops of [0, 1, 2]) {
      agree(
        traversal(
          V(),
          ...Array.from({ length: hops }, () => out('E')),
          group()
            .by(traversal(values('k')))
            .by(count()),
        ),
      );
    }
  });

  test('groupCount().by(values(k)) answers (it raised in native)', () => {
    for (const hops of [0, 1, 2]) {
      agree(
        traversal(
          V(),
          ...Array.from({ length: hops }, () => out('E')),
          groupCount().by(traversal(values('k'))),
        ),
      );
    }
  });

  test('and agrees with the by(k) spelling in each engine', () => {
    const viaValues = traversal(V(), out('E'), groupCount().by(traversal(values('k'))));
    const viaKey = traversal(V(), out('E'), groupCount().by('k'));

    expect(canon(nat.gremlin(planToGremlin(viaValues)))).toBe(
      canon(nat.gremlin(planToGremlin(viaKey))),
    );
  });

  test('order().by(values(n)) and dedup().by(values(k)) take the same key path', () => {
    agree(traversal(V(), order().by(traversal(values('n'))), values('n')));
    agree(traversal(V(), dedupe().by(traversal(values('k'))), count()));
  });

  test('not vacuous: the null bucket exists and the absent-key vertices are dropped', () => {
    const [m] = toArray(traversal(V(), groupCount().by(traversal(values('k')))), ts) as Map<
      unknown,
      number
    >[];

    expect(m.has(null)).toBe(true);
    expect([...m.values()].reduce((a, b) => a + b, 0)).toBe(10);
  });
});
