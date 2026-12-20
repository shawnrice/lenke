import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

/*
 * Item 2632: `detectChainGroupedLevels`, the thinnest-covered rung the own-logic census has found.
 *
 * Twelve line-addressed mutants of its body (`chain-fold-levels.ts`, 1248-1341), one full
 * `packages/gql` run per arm against 5,791 rows. **NINE SURVIVED, and a reachability throw says it
 * is not dead code: only THREE rows reach the body at all.** Everything the rung computes was
 * unguarded — the level loop's bounds, the frequency-weighted accumulator in all three directions,
 * the skip default, both page-window off-by-ones, and the unpaged fast path.
 *
 * **WHAT SELECTS THIS RUNG IS THE KEY'S POSITION, NOT THE CHAIN'S LENGTH — and I had that backwards
 * until the first run.** It is the level recurrence folding path-counts BACKWARD, so a grouping key
 * on the **START** vertex reaches it (`RETURN a.k, count(*)`) while the same chain keyed on the FAR
 * end goes to `chainGroupedCount` instead. A TWO-hop chain keyed on the start reaches it too, beside
 * `hop2GroupedCount` — my first assertion said it did not, on the strength of a probe that had only
 * tried the two-hop FAR-keyed form. Every var-length spelling (`-[:R]->{1,3}`) takes no fast route
 * at all. With a `SKIP` or `LIMIT` this rung is the SOLE route, which is what makes its paging
 * arithmetic reachable from the surface.
 *
 * **THE FIXTURE NEEDS TWO DIAMONDS AND A SHARED KEY, and each part was added because a mutant
 * survived without it:**
 *
 *   - a DIAMOND (`a->b`, `a->c`, `b->d`, `c->d`) gives a start vertex TWO 3-hop paths, so a level's
 *     frequency exceeds 1 and `n: f[v]` is distinguishable from `n: 1`.
 *   - `c` SHARES `b`'s group key, so a group is bumped TWICE and the repeat path runs at all.
 *   - a SECOND diamond at `i`, whose key is `a`'s, so that group's second contributor ALSO has
 *     frequency 2 — without this, `+= f[v]` and `+= 1` agree (2 then +1 = 3 either way) and the
 *     mutant survived.
 *   - a LONGER TAIL (`e->f->g->h`) so dropping the last level loses a group rather than nothing.
 *
 * ROW ORDER: no query here has an `ORDER BY` except where stated, and row order without one is
 * unspecified (item 2609), so the unpaged rows are compared as MULTISETS and the paged ones by ROW
 * COUNT plus the admissible value set. A page window that is one row too long shows up in the count;
 * one that starts a row late shows up in both.
 */

const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

const fixture = (): Graph => {
  const g = new Graph();
  const v: Record<string, ReturnType<Graph['addVertex']>> = {};
  const KEY: Record<string, string> = { c: 'b', i: 'a' };

  for (const [i, id] of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'l'].entries()) {
    v[id] = g.addVertex({ id, labels: ['L'], properties: { k: KEY[id] ?? id, n: i } });
  }

  let n = 0;
  const link = (from: string, to: string): void => {
    n += 1;
    g.addEdge({ id: `e${n}`, from: v[from], to: v[to], labels: ['R'], properties: {} });
  };

  // The first diamond, then a tail long enough that the last level carries a group.
  link('a', 'b');
  link('a', 'c');
  link('b', 'd');
  link('c', 'd');
  link('d', 'e');
  link('e', 'f');
  link('f', 'g');
  link('g', 'h');
  // The second diamond, sharing `a`'s group key.
  link('i', 'j');
  link('i', 'l');
  link('j', 'd');
  link('l', 'd');

  return g;
};

/** The shape that reaches the rung: a 3-segment chain grouped on the START vertex's key. */
const CHAIN = 'MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L)-[:R]->(d:L) RETURN a.k AS k, count(*) AS c';

const bag = (g: Graph, src: string): string[] => {
  const raw = query(g, src) as unknown;
  const rows = Array.isArray(raw) ? raw : Array.from(raw as Iterable<unknown>);

  return rows.map((r) => JSON.stringify(r)).sort();
};

const rowCount = (g: Graph, src: string): number => bag(g, src).length;

/*
 * THE FIXTURE'S OWN ARITHMETIC, derived by hand. Out-edges: a->{b,c}, b->{d}, c->{d}, d->{e},
 * e->{f}, f->{g}, g->{h}, i->{j,l}, j->{d}, l->{d}.
 *
 * The 3-hop paths by start vertex: a has 2 (a-b-d-e, a-c-d-e), i has 2 (i-j-d-e, i-l-d-e), and
 * b, c, d, e, j, l have 1 each (f, g, h run out of tail). TEN paths in all.
 *
 * Grouped by the START key, with c keyed as `b` and i keyed as `a`:
 *   a = 2 + 2 = 4      b = 1 + 1 = 2      d = 1   e = 1   j = 1   l = 1
 */
const GROUPS = [
  { k: 'a', c: 4 },
  { k: 'b', c: 2 },
  { k: 'd', c: 1 },
  { k: 'e', c: 1 },
  { k: 'j', c: 1 },
  { k: 'l', c: 1 },
];

describe('item 2632: the rung this reaches, and the ones it does not', () => {
  test('a 3-segment chain grouped on the START key takes chainGroupedLevels', () => {
    expect(routes(CHAIN)).toContain('chainGroupedLevels');

    // Grouping on the FAR end reaches it too since item 2786 (forward walks times backward walks per
    // position); `chainGroupedCount` still matches beside it.
    const far = 'MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L)-[:R]->(d:L) RETURN d.k AS k, count(*) AS c';

    expect(routes(far)).toEqual(['chainGroupedCount', 'chainGroupedLevels']);

    // And with paging this rung is the SOLE route, which is what makes its slice arithmetic
    // reachable from the surface at all.
    expect(routes(`${CHAIN} SKIP 1`)).toEqual(['chainGroupedLevels']);
    expect(routes(`${CHAIN} LIMIT 2`)).toEqual(['chainGroupedLevels']);
  });

  test('a TWO-hop chain reaches it too when the key is on the start', () => {
    // Keyed on the start a two-hop chain reaches this rung beside `hop2GroupedCount`; since item 2786
    // keyed on the far end it does too.
    expect(routes('MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L) RETURN a.k AS k, count(*) AS c')).toEqual([
      'chainGroupedLevels',
      'hop2GroupedCount',
    ]);
    expect(routes('MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L) RETURN c.k AS k, count(*) AS c')).toEqual([
      'chainGroupedLevels',
      'hop2GroupedCount',
    ]);

    // A var-length quantifier past item 3009's depth-3 boundary takes NO fast route for this shape. (`{1,3}` was the
    // pin here until item 3009 took depth 3 with its per-end trail correction.)
    expect(routes('MATCH (a:L)-[:R]->{1,4}(b:L) RETURN b.k AS k, count(*) AS c')).toEqual([]);
    expect(routes('MATCH (a:L)-[:R]->{1,3}(b:L) RETURN b.k AS k, count(*) AS c')).toEqual([
      'chainGroupedFoldLevels',
    ]);
  });
});

describe('item 2632: the frequency-weighted group counts', () => {
  test('a group sums the PATH COUNT of each contributor, not one per contributor', () => {
    const g = fixture();

    // THE THREE MUTANTS THIS ROW CATCHES, each of which failed zero rows before it:
    //   `n: f[v]` -> `n: 1`        makes a = 1 (the diamond's two paths collapse)
    //   `+= f[v]` -> `+= 1`        makes a = 3 (the second diamond contributes 1, not 2)
    //   `+= f[v]` -> `= f[v]`      makes b = 1 (the repeat REPLACES instead of accumulating)
    expect(bag(g, CHAIN)).toEqual(GROUPS.map((r) => JSON.stringify(r)));
  });

  test('the counts total every 3-hop path, so a lost contributor shows', () => {
    const g = fixture();
    const rows = query(g, CHAIN) as { k: string; c: number }[];

    expect(rows.reduce((a, r) => a + r.c, 0)).toBe(10);
  });

  test('every level is folded — not the first omitted, not the last dropped', () => {
    const g = fixture();

    // Starting the level loop at 1 drops the `a` group entirely; stopping one level early drops
    // `l`. Both are visible as a missing GROUP, which is why the group list above is asserted
    // whole rather than by its total alone.
    const keys = bag(g, CHAIN).map((r) => (JSON.parse(r) as { k: string }).k);

    expect(keys).toEqual(['a', 'b', 'd', 'e', 'j', 'l']);
  });
});

describe('item 2632: the page window', () => {
  test('an absent SKIP means zero, not one', () => {
    const g = fixture();

    // `resolveCount(skip, params) ?? 1` drops the first group from an UNPAGED query, so this row
    // and the `SKIP 0` row below pin the default from both sides.
    expect(rowCount(g, CHAIN)).toBe(GROUPS.length);
    expect(rowCount(g, `${CHAIN} SKIP 0`)).toBe(GROUPS.length);
  });

  test('SKIP and LIMIT take exactly what they say', () => {
    const g = fixture();

    // One row too long (`from + take + 1`) shows in the LIMIT counts; one row too late
    // (`from + 1`) shows in the SKIP counts. Both failed zero rows before this file.
    expect(rowCount(g, `${CHAIN} SKIP 1`)).toBe(GROUPS.length - 1);
    expect(rowCount(g, `${CHAIN} SKIP 2`)).toBe(GROUPS.length - 2);
    expect(rowCount(g, `${CHAIN} LIMIT 2`)).toBe(2);
    expect(rowCount(g, `${CHAIN} LIMIT 1`)).toBe(1);
    expect(rowCount(g, `${CHAIN} SKIP 1 LIMIT 1`)).toBe(1);
    expect(rowCount(g, `${CHAIN} SKIP 1 LIMIT 99`)).toBe(GROUPS.length - 1);

    // Past the end is empty, and a SKIP equal to the row count is the boundary.
    expect(rowCount(g, `${CHAIN} SKIP 99`)).toBe(0);
    expect(rowCount(g, `${CHAIN} SKIP ${GROUPS.length}`)).toBe(0);
  });

  test('under an explicit ORDER BY the window is exactly the ordered slice', () => {
    const g = fixture();

    // Row order IS contracted here (item 2609), so the paged rows can be pinned positionally —
    // and that is the only place in this file where which rows survive is a contract.
    expect(query(g, `${CHAIN} ORDER BY k SKIP 1 LIMIT 2`)).toEqual([
      { k: 'b', c: 2 },
      { k: 'd', c: 1 },
    ]);
    expect(query(g, `${CHAIN} ORDER BY k LIMIT 1`)).toEqual([{ k: 'a', c: 4 }]);
  });
});

describe('item 2632: the LET indirection', () => {
  test('GROUP BY reaches this rung through a LET-bound key', () => {
    const g = fixture();
    const viaLet =
      'MATCH (a:L)-[:R]->(b:L)-[:R]->(c:L)-[:R]->(d:L) LET g = a.k RETURN g AS k, count(*) AS c';

    // `GROUP BY <alias>` does not parse, so `LET k = …` is how a named key reaches the rung at all,
    // and the indirection resolves to the same groups as the direct property form.
    expect(routes(viaLet)).toContain('chainGroupedLevels');
    expect(bag(g, viaLet)).toEqual(bag(g, CHAIN));
  });
});
