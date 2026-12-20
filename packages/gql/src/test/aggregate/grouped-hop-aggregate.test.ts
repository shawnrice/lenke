import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

// Item 476: a GROUPED aggregate over a hop that the `count(*)` tally cannot take. At 200,000
// nodes over 1,000,000 edges: `b.age AS k, max(b.age)` 759 -> 358 ms, `b.age AS k, count(*),
// max(b.age)` 895 -> 405, with the tally's own shape flat at ~333.
//
// Group order is FIRST-SEEN and observable, so every comparison below is on the row ARRAY in
// order — the rule `grouped-hop.test.ts`'s header records, for the reason it records it: a walk
// can count every edge correctly and still emit the groups in the wrong order.
const build = (): Graph => {
  const g = new Graph();
  const v = (id: string, labels: string[], props: Record<string, unknown>) =>
    g.addVertex({ id, labels, properties: props });

  const a = v('a', ['P'], { k: 'ka', n: 1 });
  const b = v('b', ['P'], { k: 'kb', n: 2 });
  const q = v('q', ['Q'], { k: 'kq', n: 3 }); // NOT a P: the start label must exclude it
  const y = v('y', ['F'], { k: 'KY', n: 10 });
  const z = v('z', ['F'], { k: 'KZ', n: 20 });
  const w = v('w', ['F'], { k: 'KY', n: 40 }); // same key as `y`, so a group holds two edges

  v('lonely', ['F'], { k: 'KL' }); // no edges, and no `n`
  // A far end with NO `n`: `count(x.n)` must skip it where `count(*)` counts it, which is what
  // makes the nullish-skip mutant fail. Without such an edge that mutant SURVIVES.
  const nn = v('nn', ['F'], { k: 'KN' });

  // Inserted out of order on purpose: b's edge first, so first-seen order is not the vertex
  // insertion order.
  g.addEdge({ from: b, to: z, labels: ['T'], properties: {} });
  g.addEdge({ from: a, to: y, labels: ['T'], properties: {} });
  g.addEdge({ from: a, to: w, labels: ['T'], properties: {} });
  g.addEdge({ from: b, to: y, labels: ['T'], properties: {} });
  g.addEdge({ from: q, to: z, labels: ['T'], properties: {} }); // excluded by `:P`
  g.addEdge({ from: b, to: nn, labels: ['T'], properties: {} });

  return g;
};

describe('a grouped hop aggregate beyond the count tally (item 476)', () => {
  test('key and max on the far end, agreeing with the general path IN ORDER', () => {
    const g = build();
    const fast = query<{ k: string; m: number | null }>(
      g,
      'MATCH (:P)-[:T]->(x) RETURN x.k AS k, max(x.n) AS m',
    );
    // `ORDER BY` declines this rung, so the general path answers the same question. Sorting the
    // fast rows by the same key makes the two comparable without hiding a row difference.
    const slow = query<{ k: string; m: number | null }>(
      g,
      'MATCH (:P)-[:T]->(x) RETURN x.k AS k, max(x.n) AS m ORDER BY k',
    );

    expect([...fast].sort((p, r) => p.k.localeCompare(r.k))).toEqual(slow);
    // KY is first: the walk's OUTER loop is over start vertices (a, then b), so a's two edges
    // come before b's whatever order the edges were inserted in. I expected the insertion order
    // and the test said otherwise — the oracle above is what settles it, not my reading.
    expect(fast).toEqual([
      { k: 'KY', m: 40 },
      { k: 'KZ', m: 20 },
      { k: 'KN', m: null },
    ]);
  });

  test('count(*) beside max, and count of a sometimes-absent property', () => {
    const g = build();

    expect(query(g, 'MATCH (:P)-[:T]->(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')).toEqual([
      { k: 'KY', c: 3, m: 40 },
      { k: 'KZ', c: 1, m: 20 },
      { k: 'KN', c: 1, m: null },
    ]);
  });

  test('the START LABEL excludes, so the Q-sourced edge is not counted', () => {
    const g = build();

    // Without the label the `q -> z` edge would make KZ's count 2. `:P` is not vacuous here.
    expect(query(g, 'MATCH (:P)-[:T]->(x) RETURN x.k AS k, count(*) AS c, min(x.n) AS lo')).toEqual(
      [
        { k: 'KY', c: 3, lo: 10 },
        { k: 'KZ', c: 1, lo: 20 },
        { k: 'KN', c: 1, lo: null },
      ],
    );
  });

  test('key on the START end, aggregating the start', () => {
    const g = build();

    expect(query(g, 'MATCH (a:P)-[:T]->() RETURN a.k AS k, count(*) AS c, max(a.n) AS m')).toEqual([
      { k: 'ka', c: 2, m: 1 },
      { k: 'kb', c: 3, m: 2 },
    ]);
  });

  test('a WHERE on the keyed end carries', () => {
    const g = build();

    // Item 3045: this shape takes the level fold now, whose row order is its own (order is unspecified), so compare
    // in key order.
    expect(
      query(
        g,
        'MATCH (:P)-[:T]->(x) WHERE x.n > 15 RETURN x.k AS k, count(*) AS c, max(x.n) AS m ORDER BY k',
      ),
    ).toEqual([
      { k: 'KY', c: 1, m: 40 },
      { k: 'KZ', c: 1, m: 20 },
    ]);
  });

  test('an aggregate over the OTHER end declines, and still answers', () => {
    const g = build();

    // Only the keyed end is bound by this walk, so `max(a.n)` under a far key is the general
    // path's — and must be right.
    expect(query(g, 'MATCH (a:P)-[:T]->(x) RETURN x.k AS k, max(a.n) AS m')).toEqual([
      { k: 'KY', m: 2 },
      { k: 'KZ', m: 2 },
      { k: 'KN', m: 2 },
    ]);
  });

  test('sum and avg are REFUSED on a walk and still answer', () => {
    const g = build();

    expect(query(g, 'MATCH (:P)-[:T]->(x) RETURN x.k AS k, sum(x.n) AS s')).toEqual([
      { k: 'KY', s: 60 },
      { k: 'KZ', s: 20 },
      { k: 'KN', s: 0 },
    ]);
  });

  test('DISTINCT declines and differs from the non-DISTINCT answer', () => {
    const g = build();

    // KY's group holds y(10), w(40) and y(10) again — two distinct values across three edges.
    expect(query(g, 'MATCH (:P)-[:T]->(x) RETURN x.k AS k, count(DISTINCT x.n) AS d')).toEqual([
      { k: 'KY', d: 2 },
      { k: 'KZ', d: 1 },
      { k: 'KN', d: 0 },
    ]);
  });

  test('a far-end LABEL filter applies per edge', () => {
    // Its OWN fixture: in `build()` every far end is an `F`, so `:F` excludes nothing there and
    // the mutant that ignored the far label SURVIVED. CLAUDE.md's rule again — a label in a
    // fixture must exclude something — and this is the second time this session it bit.
    const mixed = new Graph();
    const src = mixed.addVertex({ id: 'src', labels: ['P'], properties: {} });
    const keep = mixed.addVertex({ id: 'keep', labels: ['F'], properties: { k: 'KEEP', n: 1 } });
    const drop = mixed.addVertex({ id: 'drop', labels: ['G'], properties: { k: 'DROP', n: 9 } });

    mixed.addEdge({ from: src, to: keep, labels: ['T'], properties: {} });
    mixed.addEdge({ from: src, to: drop, labels: ['T'], properties: {} });

    expect(
      query(mixed, 'MATCH (:P)-[:T]->(x:F) RETURN x.k AS k, count(*) AS c, max(x.n) AS m'),
    ).toEqual([{ k: 'KEEP', c: 1, m: 1 }]);
    // Without the label both appear, which is what makes the line above a filter test.
    expect(
      query(mixed, 'MATCH (:P)-[:T]->(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m'),
    ).toEqual([
      { k: 'KEEP', c: 1, m: 1 },
      { k: 'DROP', c: 1, m: 9 },
    ]);

    const g = build();

    expect(query(g, 'MATCH (:P)-[:T]->(x:F) RETURN x.k AS k, count(*) AS c')).toEqual([
      { k: 'KY', c: 3 },
      { k: 'KZ', c: 1 },
      { k: 'KN', c: 1 },
    ]);
    expect(query(g, 'MATCH (:P)-[:T]->(x:Nope) RETURN x.k AS k, count(*) AS c')).toEqual([]);
  });

  test('a null-valued aggregate argument is skipped, and count(*) is not', () => {
    const g = build();

    // `nn` has a `k` but no `n`: its group counts one row and no value, and `max` over nothing
    // is NULL rather than a number.
    expect(
      query(
        g,
        'MATCH (:P)-[:T]->(x) RETURN x.k AS k, count(*) AS c, count(x.n) AS vals, max(x.n) AS m',
      ),
    ).toEqual([
      { k: 'KY', c: 3, vals: 3, m: 40 },
      { k: 'KZ', c: 1, vals: 1, m: 20 },
      { k: 'KN', c: 1, vals: 0, m: null },
    ]);
  });

  test('an INLINE constraint on the start end declines, with the key on the far end', () => {
    const g = build();

    // The keyed end is `x`, so the constraint sits on the NON-keyed end and `plainNode(other)`
    // refuses the shape. The mutant that swapped the two ends applied `{k: 'ka'}` to the FAR
    // node instead — it SURVIVED until this case, because nothing else here constrains an end.
    expect(query(g, "MATCH (a:P {k: 'ka'})-[:T]->(x) RETURN x.k AS k, count(*) AS c")).toEqual([
      { k: 'KY', c: 2 },
    ]);
  });

  test('UNDIRECTED with an IN-edge to a start, which differs from the directed answer', () => {
    // `build()` has nothing pointing AT a `P`, so there the undirected answer equals the
    // directed one and an undirected test proves nothing. This fixture distinguishes them.
    const g = new Graph();
    const p = g.addVertex({ id: 'p', labels: ['P'], properties: { k: 'kp' } });
    const out = g.addVertex({ id: 'out', labels: ['F'], properties: { k: 'OUT', n: 1 } });
    const inn = g.addVertex({ id: 'in', labels: ['F'], properties: { k: 'IN', n: 2 } });

    g.addEdge({ from: p, to: out, labels: ['T'], properties: {} });
    g.addEdge({ from: inn, to: p, labels: ['T'], properties: {} });

    expect(query(g, 'MATCH (:P)-[:T]->(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')).toEqual([
      { k: 'OUT', c: 1, m: 1 },
    ]);
    // Undirected sees both. Item 477 admits this shape here; before that it went to the general
    // path, and the assertion is the same either way because the answer must not depend on
    // which route runs.
    expect(query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')).toEqual([
      { k: 'OUT', c: 1, m: 1 },
      { k: 'IN', c: 1, m: 2 },
    ]);
  });

  test('UNDIRECTED: an edge whose BOTH ends match is met once from each end (item 477)', () => {
    const g = new Graph();
    const p1 = g.addVertex({ id: 'p1', labels: ['P'], properties: { k: 'k1', n: 1 } });
    const p2 = g.addVertex({ id: 'p2', labels: ['P'], properties: { k: 'k2', n: 2 } });

    g.addEdge({ from: p1, to: p2, labels: ['T'], properties: {} });

    // The hazard admitting `both` has to clear: the general path yields this edge TWICE (once
    // per orientation), and a walk that sums buckets would instead double-count it in one
    // group. `SKIP 0` declines this rung and preserves first-seen order, so it is an
    // order-faithful oracle where `ORDER BY` would only compare sorted rows.
    // As MULTISETS since item 3465: row order is unspecified (owner ruling 2026-11-22), and a lone undirected hop now
    // takes item 3045's level fold, which emits groups in vertex order rather than first-seen order. The hazard this
    // pins — each orientation counted once per group, not double-counted into one — is a VALUE, and still pinned.
    const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();

    expect(
      bag(query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')),
    ).toEqual(
      bag(query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m SKIP 0')),
    );
    expect(
      bag(query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')),
    ).toEqual(
      bag([
        { k: 'k2', c: 1, m: 2 },
        { k: 'k1', c: 1, m: 1 },
      ]),
    );
  });

  test('the EDGE TYPE selects: an S edge is not a T edge', () => {
    // Every edge in the other fixtures is a `T`, so dropping the edge label changed nothing and
    // that mutant SURVIVED — the same vacuity that hit the node label twice (items 475, 476),
    // one field over. A fixture's edge TYPE has to exclude something too.
    const g = new Graph();
    const p = g.addVertex({ id: 'p', labels: ['P'], properties: {} });
    const viaT = g.addVertex({ id: 'viaT', labels: ['F'], properties: { k: 'T-END', n: 1 } });
    const viaS = g.addVertex({ id: 'viaS', labels: ['F'], properties: { k: 'S-END', n: 9 } });

    g.addEdge({ from: p, to: viaT, labels: ['T'], properties: {} });
    g.addEdge({ from: p, to: viaS, labels: ['S'], properties: {} });

    expect(query(g, 'MATCH (:P)-[:T]->(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')).toEqual([
      { k: 'T-END', c: 1, m: 1 },
    ]);
    expect(query(g, 'MATCH (:P)-[:S]->(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')).toEqual([
      { k: 'S-END', c: 1, m: 9 },
    ]);
    // And undirected, where the walk asks the adjacency for both directions of ONE type.
    expect(query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')).toEqual([
      { k: 'T-END', c: 1, m: 1 },
    ]);
  });

  test('UNDIRECTED: a SELF-LOOP, where out and in are the same edge (item 477)', () => {
    const g = new Graph();
    const p = g.addVertex({ id: 'p', labels: ['P'], properties: { k: 'kp', n: 7 } });

    g.addEdge({ from: p, to: p, labels: ['T'], properties: {} });

    // Whatever the right answer is, the two routes must give the same one — this is the shape
    // where an adjacency iterator can plausibly yield the edge once or twice.
    expect(query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')).toEqual(
      query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m SKIP 0'),
    );
  });

  test('UNDIRECTED agrees with the general path on the mixed fixture', () => {
    const g = build();

    expect(query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m')).toEqual(
      query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c, max(x.n) AS m SKIP 0'),
    );
  });

  test('UNDIRECTED over the mixed fixture: the same far ends as the directed walk', () => {
    const g = build();

    // The same far ends as the directed walk, because nothing points AT a or b — which is why
    // this case alone could not tell an admitted `both` from a refused one (item 476), and the
    // IN-edge fixture above exists.
    expect(query(g, 'MATCH (:P)-[:T]-(x) RETURN x.k AS k, count(*) AS c')).toEqual([
      { k: 'KY', c: 3 },
      { k: 'KZ', c: 1 },
      { k: 'KN', c: 1 },
    ]);
  });
});
