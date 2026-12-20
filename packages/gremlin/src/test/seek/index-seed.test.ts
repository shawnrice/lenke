import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor/index.js';
import { seedFromIndex } from '../../executor/seek/index-seed.js';
import { createTestTinkerGraph } from '../../fixtures/createTestTinkerGraph.js';
import { between, eq, gt, inside, startsWith, within } from '../../predicates.js';
import { E, count, dedupe, group, has, hasLabel, out, sum, tail, V, values } from '../../steps.js';
import { traversal } from '../../traversal.js';

const arr = (r: Iterable<unknown>): unknown[] => [...r];

describe('index-seeded V() source', () => {
  test('equality has() returns the same result whether or not name is indexed', () => {
    const plain = createTestTinkerGraph();
    const indexed = createTestTinkerGraph();
    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });

    const plan = () => traversal(V(), has('name', 'marko'), values('age'));
    expect(arr(run(plan(), indexed))).toEqual(arr(run(plan(), plain)));
    expect(arr(run(plan(), indexed))).toEqual([29]);
  });

  test('3-arg has(label, key, value) keeps the label constraint when seeded', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    // lop is SOFTWARE; the PERSON label must still exclude it.
    expect(arr(run(traversal(V(), has('PERSON', 'name', 'lop'), values('name')), g))).toEqual([]);
    expect(arr(run(traversal(V(), has('PERSON', 'name', 'marko'), values('name')), g))).toEqual([
      'marko',
    ]);
  });

  test('downstream steps still run after an index seed', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    // marko -created-> lop, so out() then name should reach lop/vadas/josh.
    const result = arr(run(traversal(V(), has('name', 'marko'), out(), values('name')), g));
    expect((result as string[]).sort()).toEqual(['josh', 'lop', 'vadas']);
  });

  test('seedFromIndex drops a plain has but keeps other filters', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    const plan = traversal(V(), hasLabel('PERSON'), has('name', eq('marko')));
    const seeded = seedFromIndex(plan, g, false);
    expect(seeded).not.toBeNull();
    // The consumed has('name', ...) is gone; hasLabel stays as a residual.
    expect(seeded!.steps.map((s) => s.kind)).toEqual(['hasLabel']);
    expect(arr(seeded!.stream).length).toBe(1); // only marko in the bucket
  });

  test('falls back (null) for an unindexed key', () => {
    const g = createTestTinkerGraph();
    const plan = traversal(V(), has('name', eq('marko')));
    expect(seedFromIndex(plan, g, false)).toBeNull();
  });

  test('range predicates are seeded but kept as a residual filter', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['age'] });
    // Ages: marko=29, vadas=27, josh=32, peter=35.
    const seeded = seedFromIndex(traversal(V(), has('age', gt(30))), g, false);
    expect(seeded).not.toBeNull();
    expect(arr(seeded!.stream).length).toBe(2); // josh, peter
    expect(seeded!.steps.map((s) => s.kind)).toEqual(['has']); // residual kept
  });

  test('range results match the unindexed scan', () => {
    const plain = createTestTinkerGraph();
    const indexed = createTestTinkerGraph();
    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['age'] });
    const cases = [gt(30), between(28, 33), inside(28, 33)];

    for (const pred of cases) {
      const plan = () => traversal(V(), has('age', pred), values('name'));
      expect((arr(run(plan(), indexed)) as string[]).sort()).toEqual(
        (arr(run(plan(), plain)) as string[]).sort(),
      );
    }
  });

  test('within is seeded from a union of buckets and dropped', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    const seeded = seedFromIndex(
      traversal(V(), has('name', within('marko', 'josh', 'nobody'))),
      g,
      false,
    );
    expect(seeded).not.toBeNull();
    expect(arr(seeded!.stream).length).toBe(2); // marko, josh (nobody → empty)
    expect(seeded!.steps).toEqual([]); // exact match set → has dropped
  });

  test('startsWith is seeded from a prefix range and matches the scan', () => {
    const plain = createTestTinkerGraph();
    const indexed = createTestTinkerGraph();
    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    // Names: marko, vadas, josh, peter, lop, ripple.
    const plan = () => traversal(V(), has('name', startsWith('r')), values('name'));
    expect((arr(run(plan(), indexed)) as string[]).sort()).toEqual(
      (arr(run(plan(), plain)) as string[]).sort(),
    );
    expect(arr(run(plan(), indexed))).toEqual(['ripple']);
  });

  test('startsWith seeds the prefix slice as a residual filter', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    const seeded = seedFromIndex(traversal(V(), has('name', startsWith('m'))), g, false);
    expect(seeded).not.toBeNull();
    expect(arr(seeded!.stream).length).toBe(1); // marko
    expect(seeded!.steps.map((s) => s.kind)).toEqual(['has']); // residual kept
  });

  test('within results match the unindexed scan', () => {
    const plain = createTestTinkerGraph();
    const indexed = createTestTinkerGraph();
    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    const plan = () => traversal(V(), has('name', within('vadas', 'josh')), values('name'));
    expect((arr(run(plan(), indexed)) as string[]).sort()).toEqual(
      (arr(run(plan(), plain)) as string[]).sort(),
    );
  });

  test('falls back (null) for a non-seedable predicate', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    // `neq` has no bucket to seed from.
    const plan = traversal(V(), has('name', { op: 'neq', value: 'marko' }));
    expect(seedFromIndex(plan, g, false)).toBeNull();
  });

  test('an empty bucket short-circuits to no results', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    expect(arr(run(traversal(V(), has('name', 'nobody'), values('name')), g))).toEqual([]);
  });

  test('picks the most selective filter by count; the rest stay residual', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['lang'] });
    // lang=java → 2 (lop, ripple); name=lop → 1; name wins on count.
    const plan = traversal(V(), has('lang', eq('java')), has('name', eq('lop')));
    const seeded = seedFromIndex(plan, g, false);
    expect(seeded).not.toBeNull();
    expect(arr(seeded!.stream).length).toBe(1); // seeds from name=lop
    // The chosen exact name filter is dropped; the lang filter stays a residual.
    expect(seeded!.steps.map((s) => s.kind)).toEqual(['has']);
  });

  test('a more selective equality is chosen over a wider range', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['age'] });
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    // name=josh → 1; age>30 → 2 (josh, peter); name wins, age stays residual.
    const plan = traversal(V(), has('name', eq('josh')), has('age', gt(30)));
    const seeded = seedFromIndex(plan, g, false);
    expect(seeded).not.toBeNull();
    expect(arr(seeded!.stream).length).toBe(1);
    expect(seeded!.steps.map((s) => s.kind)).toEqual(['has']); // age range residual
  });

  test('multi-filter results match the unindexed scan', () => {
    const plain = createTestTinkerGraph();
    const indexed = createTestTinkerGraph();
    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['age'] });
    indexed.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });
    const plan = () =>
      traversal(V(), has('age', gt(28)), has('name', startsWith('j')), values('name'));
    expect((arr(run(plan(), indexed)) as string[]).sort()).toEqual(
      (arr(run(plan(), plain)) as string[]).sort(),
    );
  });
});

describe('index-seeded E() source', () => {
  // Edge weights: 7=0.5, 8=1.0, 9=0.4, 10=1.0, 11=0.4, 12=0.2.
  test('equality has() on an indexed edge property seeds and matches the scan', () => {
    const plain = createTestTinkerGraph();
    const indexed = createTestTinkerGraph();
    indexed.createIndex({ on: 'edge', kind: 'hash', keys: ['weight'] });

    const plan = () => traversal(E(), has('weight', 1.0));
    const got = (arr(run(plan(), indexed)) as Array<{ id: string }>).map((e) => e.id).sort();
    const want = (arr(run(plan(), plain)) as Array<{ id: string }>).map((e) => e.id).sort();
    expect(got).toEqual(want);
    expect(got).toEqual(['10', '8']);
  });

  test('seedFromIndex seeds E() from the edge property index', () => {
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'edge', kind: 'hash', keys: ['weight'] });
    const seeded = seedFromIndex(traversal(E(), has('weight', eq(0.4))), g, false);
    expect(seeded).not.toBeNull();
    expect(arr(seeded!.stream).length).toBe(2); // edges 9 and 11
    expect(seeded!.steps).toEqual([]); // exact eq → has dropped
  });

  test('range on an indexed edge property matches the scan', () => {
    const plain = createTestTinkerGraph();
    const indexed = createTestTinkerGraph();
    indexed.createIndex({ on: 'edge', kind: 'hash', keys: ['weight'] });
    const plan = () => traversal(E(), has('weight', gt(0.5)), values('weight'));
    expect((arr(run(plan(), indexed)) as number[]).sort()).toEqual(
      (arr(run(plan(), plain)) as number[]).sort(),
    );
  });

  test('falls back (null) when the edge key is not indexed', () => {
    const g = createTestTinkerGraph();
    expect(seedFromIndex(traversal(E(), has('weight', eq(0.4))), g, false)).toBeNull();
  });
});

// Item 538. `hasLabel` has always been a COMMUTING_FILTER — reorderable, re-appliable — but
// nothing made it a SOURCE, so `V().hasLabel(L)` scanned every vertex and filtered. The traverser
// pipeline costs ~40-70 ns a vertex PER STEP (item 537), so a label excluding nothing taxed every
// terminal: at 200,000 vertices all carrying `Person`,
// `V().hasLabel('Person').has(age, gt(44)).values('age')` cost 30.25 ms against 12.74 once the
// label seeds its bucket and the step is dropped.
//
// These assert the DECISION, not just the answer: a seed is answer-preserving by construction, so
// a mutant that never seeds, or that keeps the step it consumed, passes every row assertion in
// the package. That is the same reason the count-shortcut tests are written this way.
describe('a single-label hasLabel seeds its bucket (item 538)', () => {
  test('the label seeds and its step is DROPPED', () => {
    const g = createTestTinkerGraph();
    const seeded = seedFromIndex(traversal(V(), hasLabel('PERSON')), g, false);

    expect(seeded).not.toBeNull();
    // Nothing left: the bucket IS the answer, so the step must not run again.
    expect(seeded!.steps.map((s) => s.kind)).toEqual([]);
    expect(arr(seeded!.stream).length).toBe(4); // marko, vadas, josh, peter
  });

  test('a label and a non-seekable filter: the label seeds, the filter stays', () => {
    const g = createTestTinkerGraph();
    const seeded = seedFromIndex(traversal(V(), hasLabel('PERSON'), has('age', gt(30))), g, false);

    expect(seeded).not.toBeNull();
    expect(seeded!.steps.map((s) => s.kind)).toEqual(['has']);
  });

  // Item 3737 replaced 'a MULTI-label hasLabel does NOT seed' (item 537's rule: a widening REPLACES the test that
  // pinned the limitation). `hasLabel(a, b)` now seeds the UNION, each element ONCE, where the rest of the plan cannot
  // observe the order the union yields; it still declines where it can.
  test('a MULTI-label hasLabel seeds the union, once each, under an order-blind tail', () => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: { k: 1 } });
    const b = g.addVertex({ id: 'b', labels: ['P', 'S'], properties: { k: 2 } });
    const c = g.addVertex({ id: 'c', labels: ['S'], properties: { k: 3 } });

    g.addVertex({ id: 'd', labels: ['Q'], properties: { k: 4 } });
    g.addEdge({ id: 'e1', labels: ['E'], from: a, to: c, properties: {} });
    g.addEdge({ id: 'e2', labels: ['E', 'F'], from: b, to: c, properties: {} });
    g.addEdge({ id: 'e3', labels: ['F'], from: c, to: a, properties: {} });

    const seeded = seedFromIndex(traversal(V(), hasLabel('P', 'S'), values('k')), g, false);

    expect(seeded).not.toBeNull();
    expect(seeded!.steps.map((s) => s.kind)).toEqual(['values']);
    // `b` carries both labels and is yielded once.
    expect(
      arr(seeded!.stream)
        .map((t) => (t as { value: { id: string } }).value.id)
        .sort(),
    ).toEqual(['a', 'b', 'c']);
    expect(arr(run(traversal(V(), hasLabel('P', 'S'), values('k')), g)).sort()).toEqual([1, 2, 3]);
    // A repeated label is one label: `b` once, `a` once.
    expect(arr(run(traversal(V(), hasLabel('P', 'P'), values('k')), g)).sort()).toEqual([1, 2]);
    // An absent label contributes nothing.
    expect(arr(run(traversal(V(), hasLabel('NOPE', 'S'), values('k')), g)).sort()).toEqual([2, 3]);
    // EDGES: `e2` carries both types and is yielded once.
    const edges = seedFromIndex(traversal(E(), hasLabel('E', 'F'), values('k')), g, false);

    expect(edges).not.toBeNull();
    expect(arr(edges!.stream).length).toBe(3);
    // An order-READING tail declines: the union does not keep `V()`'s relative order.
    expect(seedFromIndex(traversal(V(), hasLabel('P', 'S'), tail(2)), g, false)).toBeNull();
    expect(
      seedFromIndex(traversal(V(), hasLabel('P', 'S'), values('k'), sum()), g, false),
    ).toBeNull();
    expect(seedFromIndex(traversal(V(), hasLabel('P', 'S'), group().by('k')), g, false)).toBeNull();
    expect(
      seedFromIndex(traversal(V(), hasLabel('P', 'S'), dedupe().by('k'), count()), g, false),
    ).toBeNull();
    // An order-blind one seeds.
    expect(
      seedFromIndex(traversal(V(), hasLabel('P', 'S'), out('E'), dedupe(), count()), g, false),
    ).not.toBeNull();
  });

  test('a label nothing carries seeds the EMPTY set rather than declining', () => {
    // Declining would leave a full scan that rejects every element. The seed is the right answer
    // and strictly cheaper, so the decision has to be a seed.
    const g = createTestTinkerGraph();
    const seeded = seedFromIndex(traversal(V(), hasLabel('NOPE')), g, false);

    expect(seeded).not.toBeNull();
    expect(arr(seeded!.stream).length).toBe(0);
    expect(arr(run(traversal(V(), hasLabel('NOPE'), values('name')), g))).toEqual([]);
  });

  test('a more selective PROPERTY seek still beats the label bucket', () => {
    // The candidate with the smallest count wins, and that ordering is what keeps this from
    // taking an index away: one `name` matches, four carry `PERSON`.
    const g = createTestTinkerGraph();
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['name'] });

    const seeded = seedFromIndex(
      traversal(V(), hasLabel('PERSON'), has('name', eq('marko'))),
      g,
      false,
    );

    expect(seeded).not.toBeNull();
    // The `has` was consumed, so `hasLabel` is what remains — the property seed won.
    expect(seeded!.steps.map((s) => s.kind)).toEqual(['hasLabel']);
    expect(arr(seeded!.stream).length).toBe(1);
  });

  // Item 542 made the EDGE source seed too. This test used to assert the LIMITATION — that an
  // edge source had no bucket — and a widening has to REPLACE such a test rather than delete it
  // (item 537's rule), so it now asserts the claim, the dropped step, and the answer.
  test('an EDGE source seeds its TYPE bucket', () => {
    const g = createTestTinkerGraph();
    // The fixture's labels are UPPERCASE, and this matters: the test this replaced asked for
    // `hasLabel('knows')`, which no edge carries, so it asserted "no seed" against a label that
    // could not have seeded anything either way. Labels are case-sensitive, as TinkerPop's are.
    const seeded = seedFromIndex(traversal(E(), hasLabel('KNOWS')), g, false);

    expect(seeded).not.toBeNull();
    expect(seeded!.steps.map((s) => s.kind)).toEqual([]);
    // marko KNOWS vadas and josh; the other four edges are CREATED.
    expect(arr(seeded!.stream).length).toBe(2);
    expect(arr(run(traversal(E(), hasLabel('KNOWS'), values('weight')), g)).length).toBe(2);
    expect(arr(run(traversal(E(), hasLabel('CREATED'), values('weight')), g)).length).toBe(4);
    // A type nothing carries is the empty seed, not a decline.
    const none = seedFromIndex(traversal(E(), hasLabel('NOPE')), g, false);

    expect(none).not.toBeNull();
    expect(arr(none!.stream).length).toBe(0);
    expect(arr(run(traversal(E(), hasLabel('NOPE'), values('weight')), g)).length).toBe(0);
    // MULTI-type seeds the union since item 3737, as the vertex side does: 2 KNOWS + 4 CREATED.
    const both = seedFromIndex(traversal(E(), hasLabel('KNOWS', 'CREATED')), g, false);

    expect(both).not.toBeNull();
    expect(arr(both!.stream).length).toBe(6);
  });
});
