import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.ts';

/*
 * Item 2627: ANSWERS for eight fast-path detectors whose only coverage was the ROUTE.
 *
 * The detector census flagged these eight as its thinnest, and forcing each to `return null`
 * against the whole 5,769-row suite says how thin:
 *
 * ```text
 *   detectChainPagedProjection      2 rows
 *   detectGroupedNodeCount          4 rows
 *   the other six                   3 rows each
 * ```
 *
 * **AND THE ROWS THEY FAIL ARE ROUTE ASSERTIONS, NOT ANSWERS.** `routes-fired.test.ts` is "every
 * fast-path detector fires for its own shape"; another file is named, in its own words, "the
 * one-column grouped count: the ROUTE, not the answer". A route assertion proves WILLINGNESS, so a
 * change to the arithmetic INSIDE one of these rungs — an off-by-one in a paged skip, a dropped
 * group — keeps the route row green and moves no other test. That is the shape of item 2622's four
 * wrong answers behind a cost gate.
 *
 * **HOW THE EXPECTATIONS HERE WERE OBTAINED, which is why they are not a snapshot of today's
 * behaviour.** Each detector was forced to `return null` so the query fell back to the general
 * path, and all 20 shapes below were compared fast-path against general-path: **8 arms x 20 shapes,
 * every answer IDENTICAL.** Two independent implementations agreeing is the oracle (and both
 * agreeing wrongly is the one thing it cannot catch) — so the counts were then derived by hand from
 * the fixture, and the derivations are in the comments. The eight detectors answer correctly; what
 * was missing was anything that would notice if they stopped.
 *
 * ROW ORDER: no query here carries an `ORDER BY`, and row order without one is UNSPECIFIED in this
 * engine (item 2609, [[order-is-unspecified]]). So every assertion below is a MULTISET comparison,
 * and the paged shapes assert the row COUNT and the set of admissible values rather than which rows
 * survived — WHICH rows a `SKIP` without an `ORDER BY` drops is not a contract.
 */

/**
 * Six `:L` vertices in a chain a->b->c->d->e->f, plus a BRANCH b->d and a back edge f->c, so a
 * 3-hop walk has several distinct endpoints and the groups have UNEQUAL sizes. `k` is unique per
 * vertex, `s` cycles with period 3 (so grouping on it gives three groups of two), `n` is the index,
 * and `tags` alternates between one and two elements.
 */
const fixture = (): Graph => {
  const g = new Graph();
  const v: Record<string, ReturnType<Graph['addVertex']>> = {};
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];

  for (const [i, id] of ids.entries()) {
    v[id] = g.addVertex({
      id,
      labels: ['L'],
      properties: { k: id, s: `s${i % 3}`, n: i, tags: [id, `t${i}`].slice(0, (i % 2) + 1) },
    });
  }

  let n = 0;
  const link = (from: string, to: string): void => {
    n += 1;
    g.addEdge({ id: `e${n}`, from: v[from], to: v[to], labels: ['R'], properties: {} });
  };

  link('a', 'b');
  link('b', 'c');
  link('c', 'd');
  link('d', 'e');
  link('e', 'f');
  link('b', 'd');
  link('f', 'c');

  /*
   * A SECOND edge type on three edges. The untyped bucket sum loops over `byType.values()`, so
   * with ONE type a dropped-bucket mutant is INVISIBLE — it still reads the only bucket there is.
   * S adds a:2 and b:1, so the all-type out-degrees are a:3 b:3 c:1 d:1 e:1 f:1, ten edges.
   */
  for (const [i, pair] of (
    [
      ['a', 'c'],
      ['b', 'e'],
      ['a', 'd'],
    ] as [string, string][]
  ).entries()) {
    g.addEdge({ id: `s${i}`, from: v[pair[0]], to: v[pair[1]], labels: ['S'], properties: {} });
  }

  return g;
};

/** Rows as a sorted multiset of JSON strings, so an unordered result compares by CONTENT. */
const bag = (g: Graph, src: string): string[] => {
  const raw = query(g, src) as unknown;
  const rows = Array.isArray(raw) ? raw : Array.from(raw as Iterable<unknown>);

  return rows.map((r) => JSON.stringify(r)).sort();
};

const rowCount = (g: Graph, src: string): number => bag(g, src).length;

/*
 * THE FIXTURE'S OWN ARITHMETIC, derived once and used by every row below.
 *
 * Out-edges: a->{b}, b->{c,d}, c->{d}, d->{e}, e->{f}, f->{c}. Seven edges.
 *
 * The EIGHT 3-hop walks, enumerated by start vertex:
 *   a: a-b-c-d, a-b-d-e        c: c-d-e-f        e: e-f-c-d
 *   b: b-c-d-e, b-d-e-f        d: d-e-f-c        f: f-c-d-e
 * so the endpoint multiset is {d:2, e:3, f:2, c:1} — eight rows in four groups of unequal size,
 * which is what makes a grouped count here falsifiable.
 */
const THREE_HOP_ROWS = 8;
const EDGES = 7;
const VERTICES = 6;

describe('item 2627: the paged chain projection', () => {
  const CHAIN = 'MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L)-[:R]->(d:L) RETURN d.k AS k';

  test('OFFSET 0 keeps every row, and the endpoints are the eight walks', () => {
    const g = fixture();

    expect(rowCount(g, `${CHAIN} OFFSET 0`)).toBe(THREE_HOP_ROWS);

    // The MULTISET of endpoints is a contract even though the order is not: two walks end at `d`,
    // three at `e`, two at `f`, one at `c`.
    expect(bag(g, `${CHAIN} OFFSET 0`)).toEqual(
      ['c', 'd', 'd', 'e', 'e', 'e', 'f', 'f'].map((k) => JSON.stringify({ k })),
    );
  });

  test('each OFFSET drops exactly that many rows — the off-by-one row', () => {
    const g = fixture();

    // 1 and 2 together pin the arithmetic: an off-by-one in either direction moves one of them.
    expect(rowCount(g, `${CHAIN} OFFSET 1`)).toBe(THREE_HOP_ROWS - 1);
    expect(rowCount(g, `${CHAIN} OFFSET 2`)).toBe(THREE_HOP_ROWS - 2);
    expect(rowCount(g, `${CHAIN} SKIP 7`)).toBe(1);

    // Past the end is EMPTY, not a negative slice and not the whole result.
    expect(rowCount(g, `${CHAIN} OFFSET 99`)).toBe(0);
    expect(rowCount(g, `${CHAIN} OFFSET ${THREE_HOP_ROWS}`)).toBe(0);
  });

  test('a SKIP paired with a LIMIT takes both', () => {
    const g = fixture();

    expect(rowCount(g, `${CHAIN} SKIP 2 LIMIT 2`)).toBe(2);
    expect(rowCount(g, `${CHAIN} SKIP 6 LIMIT 5`)).toBe(2);

    // Every surviving row is still one of the real endpoints — the slice does not invent values.
    for (const row of bag(g, `${CHAIN} SKIP 2 LIMIT 2`)) {
      expect(['c', 'd', 'e', 'f'].map((k) => JSON.stringify({ k }))).toContain(row);
    }
  });
});

describe('item 2627: the grouped and distinct rungs', () => {
  test('the three-hop grouped count gives four groups of unequal size', () => {
    const g = fixture();
    const rows = bag(
      g,
      'MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L)-[:R]->(d:L) RETURN d.k AS k, count(*) AS c',
    );

    expect(rows).toEqual(
      [
        { k: 'c', c: 1 },
        { k: 'd', c: 2 },
        { k: 'e', c: 3 },
        { k: 'f', c: 2 },
      ].map((r) => JSON.stringify(r)),
    );

    // THE SEPARATOR: the counts sum to the eight walks, so a dropped or duplicated group shows.
    const total = [1, 2, 3, 2].reduce((a, b) => a + b, 0);

    expect(total).toBe(THREE_HOP_ROWS);
  });

  test('the one-hop grouped count groups seven edges by endpoint', () => {
    const g = fixture();

    // c and d each receive TWO edges (b->c and f->c; c->d and b->d), the rest one.
    expect(bag(g, 'MATCH (a:L)-[:R]->(b:L) RETURN b.k AS k, count(*) AS c')).toEqual(
      [
        { k: 'b', c: 1 },
        { k: 'c', c: 2 },
        { k: 'd', c: 2 },
        { k: 'e', c: 1 },
        { k: 'f', c: 1 },
      ].map((r) => JSON.stringify(r)),
    );
  });

  test('the grouped NODE count gives three groups of two', () => {
    const g = fixture();

    // `s` cycles with period 3 over six vertices, so every group has exactly two members. A rung
    // that mis-keyed the group would have to produce three equal groups to pass, which is why the
    // unequal-group rows above sit beside this one.
    expect(bag(g, 'MATCH (n:L) RETURN n.s AS s, count(*) AS c')).toEqual(
      [
        { s: 's0', c: 2 },
        { s: 's1', c: 2 },
        { s: 's2', c: 2 },
      ].map((r) => JSON.stringify(r)),
    );
  });

  test('a grouped count over a type with NO edges is empty, not a zero row', () => {
    const g = fixture();

    expect(rowCount(g, 'MATCH (a:L)-[:Z]->(b:L) RETURN b.k AS k, count(*) AS c')).toBe(0);
  });

  test('the multi-column hop DISTINCT keeps one row per distinct endpoint', () => {
    const g = fixture();

    // Five vertices receive an edge (`a` receives none), and `k` is unique, so DISTINCT collapses
    // the two edges into `c` and the two into `d`: 7 edges -> 5 rows.
    expect(bag(g, 'MATCH (a:L)-[:R]->(b:L) RETURN DISTINCT b.k AS k, b.s AS s')).toEqual(
      [
        { k: 'b', s: 's1' },
        { k: 'c', s: 's2' },
        { k: 'd', s: 's0' },
        { k: 'e', s: 's1' },
        { k: 'f', s: 's2' },
      ].map((r) => JSON.stringify(r)),
    );

    // THE ARITY ROW (cxxiv): a third column must not change which rows survive.
    expect(
      rowCount(g, 'MATCH (a:L)-[:R]->(b:L) RETURN DISTINCT b.k AS k, b.s AS s, b.n AS n'),
    ).toBe(5);
  });
});

describe('item 2627: the FOR, multi-aggregate and shortest-endpoint rungs', () => {
  test('the FOR projection flattens nine tag values from six lists', () => {
    const g = fixture();

    // `tags` has (i % 2) + 1 elements, so lengths run 1,2,1,2,1,2 = 9 values.
    expect(bag(g, 'MATCH (n:L) FOR x IN n.tags RETURN x AS v')).toEqual(
      ['a', 'b', 'c', 'd', 'e', 'f', 't1', 't3', 't5'].map((v) => JSON.stringify({ v })),
    );
  });

  test('a FOR over a MISSING property yields nothing', () => {
    const g = fixture();

    expect(rowCount(g, 'MATCH (n:L) FOR x IN n.nope RETURN x AS v')).toBe(0);
  });

  test('two aggregate items answer from one pass, and a third joins them', () => {
    const g = fixture();

    // `n` is the index 0..5 over six vertices.
    expect(bag(g, 'MATCH (n:L) RETURN min(n.n) AS a, max(n.n) AS b')).toEqual([
      JSON.stringify({ a: 0, b: VERTICES - 1 }),
    ]);

    // BOTH ARITIES: the aggregate pair ALONE and paired with a star count.
    expect(bag(g, 'MATCH (n:L) RETURN min(n.n) AS a, max(n.n) AS b, count(*) AS c')).toEqual([
      JSON.stringify({ a: 0, b: VERTICES - 1, c: VERTICES }),
    ]);
  });

  test('the ANY SHORTEST endpoint count grows with the quantifier, then saturates', () => {
    const g = fixture();
    const shortest = (q: string): number => {
      const [row] = query(g, `MATCH ANY SHORTEST (a:L)-[:R]->${q}(b:L) RETURN count(*) AS c`);

      return (row as { c: number }).c;
    };

    // Depth 1 is exactly the seven edges; widening the bound reaches more (ordered) pairs. The
    // THREE values must differ, or a rung insensitive to the quantifier would pass all of them.
    expect(shortest('{1,1}')).toBe(EDGES);
    expect(shortest('{1,3}')).toBe(20);
    expect(shortest('{1,5}')).toBe(25);
  });
});

describe('item 2627: controls the eight detectors cannot reach', () => {
  test('the plain and one-hop counts are unaffected by any of it', () => {
    const g = fixture();

    // Both route to `countShortcut`. They are here so that a change which moved EVERY number —
    // a broken fixture rather than a broken rung — cannot be mistaken for a detector regression.
    expect(bag(g, 'MATCH (n:L) RETURN count(*) AS c')).toEqual([JSON.stringify({ c: VERTICES })]);
    expect(bag(g, 'MATCH (a:L)-[:R]->(b:L) RETURN count(*) AS c')).toEqual([
      JSON.stringify({ c: EDGES }),
    ]);
  });
});

describe('item 2627: the UNTYPED start-keyed grouped hop count', () => {
  /*
   * THE ONE GAP THE SWEEP FOUND, and it needed TWO preconditions at once.
   *
   * `detectGroupedHopCount` sums bucket SIZES when the group key is on the START vertex, and it
   * does that in two branches: one per named type, and one that loops every bucket when the
   * relationship is UNTYPED. `deg += set.size`, the untyped branch, is reachable only from a query
   * that is BOTH start-keyed AND untyped:
   *
   *   `RETURN b.k, count(*)`  -> the key is on the FAR end, so the per-EDGE path runs instead
   *   `-[:R]->`               -> the per-named-type branch runs instead
   *
   * Every grouped-hop query in the suite missed on one or the other, so `deg += set.size + 1`
   * failed **zero of 5,769 rows**. Its per-type sibling `deg += byType.get(t)?.size ?? 0` fails
   * one, which is how the asymmetry showed up at all.
   *
   * Finding it took two corrections of my own reading. `deg` looked like a zero/non-zero GATE
   * (there is a `if (deg === 0) continue;` right below it) — it is passed to `add(…, deg, v)` as
   * the COUNT. And the shapes I reached for first all grouped by the far end, which is the branch
   * this one is not.
   */
  const UNTYPED = 'MATCH (a:L)-[]->(b:L) RETURN a.k AS k, count(*) AS c';

  test('it sums EVERY type bucket, which the typed form does not', () => {
    const g = fixture();

    // a has R->b plus S->c and S->d; b has R->c, R->d plus S->e. Ten edges over six vertices.
    expect(bag(g, UNTYPED)).toEqual(
      [
        { k: 'a', c: 3 },
        { k: 'b', c: 3 },
        { k: 'c', c: 1 },
        { k: 'd', c: 1 },
        { k: 'e', c: 1 },
        { k: 'f', c: 1 },
      ].map((r) => JSON.stringify(r)),
    );

    // THE DISCRIMINATING CONTROL: the TYPED form of the same query takes the other branch and
    // must give DIFFERENT numbers (a:1 against a:3). Without this row a rung that ignored the
    // type filter entirely would pass the row above.
    expect(bag(g, 'MATCH (a:L)-[:R]->(b:L) RETURN a.k AS k, count(*) AS c')).toEqual(
      [
        { k: 'a', c: 1 },
        { k: 'b', c: 2 },
        { k: 'c', c: 1 },
        { k: 'd', c: 1 },
        { k: 'e', c: 1 },
        { k: 'f', c: 1 },
      ].map((r) => JSON.stringify(r)),
    );
  });

  test('the counts total the whole edge set, so a dropped bucket cannot hide', () => {
    const g = fixture();
    const rows = query(g, UNTYPED) as { k: string; c: number }[];
    const total = rows.reduce((a, r) => a + r.c, 0);

    // Seven R edges and three S edges. A mutant that read only the FIRST bucket totals 7 and one
    // that kept only the LAST totals 6 — both land here even if the per-key rows were not pinned.
    expect(total).toBe(EDGES + 3);

    // And an untyped variable-relationship spelling is the same query.
    expect(bag(g, 'MATCH (a:L)-[r]->(b:L) RETURN a.k AS k, count(*) AS c')).toEqual(
      bag(g, UNTYPED),
    );
  });
});
