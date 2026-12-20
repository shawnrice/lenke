import { describe, expect, test } from 'bun:test';

/**
 * Item 3307: a one-hop page whose every column is a sort key, as a streaming top-k that evaluates start-only items once
 * per start and skips a start whose first-key value is strictly worse than a full window's worst. ORACLE: the same page
 * after `WITH a, b, abs(1) AS one` (three clauses, so the rung declines; not a pass-through, so it is kept), compared
 * POSITIONALLY — the order is the answer. 40 random graphs (HIGH LCG bits, item 3298) with heavily TIED keys (so the
 * window boundary falls inside ties and the pruning's strict comparison matters), nulls, strings and numbers mixed, and
 * self-loops. The ROUTE's own rows are compared too.
 */
import { Graph } from '@lenke/core';

import { normalizeLiterals } from '../../auto-param.js';
import { detectHopPageTopK } from '../../executor/paging/hop-page-topk.js';
import { compileClause, type compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routeOf = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;

  return detectHopPageTopK(clauses, clauses.map(compileClause));
};

const KEYS: unknown[] = [3, 1, 2, null, 3, 'a', 2, 3, 1, 'b'];

const randomGraph = (seed: number): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 30; i += 1) {
    // `i` rises with bucket order: a DESC page on it visits the best starts LAST unless the rung pops best-first.
    const properties: Record<string, unknown> = { n: rnd(6), s: `s${rnd(4)}`, i };

    if (rnd(5) !== 0) {
      properties.k = KEYS[rnd(KEYS.length)];
    }

    g.addVertex({ id: `v${i}`, labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let e = 0; e < 70; e += 1) {
    const from = rnd(30);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${rnd(7) === 0 ? from : rnd(30)}`)!,
      labels: [rnd(4) === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

/** The named node variables of a MATCH head, for the oracle's carrying WITH. */
const varsOf = (head: string): string => [...head.matchAll(/\((\w+)/g)].map((m) => m[1]).join(', ');

const SHAPES: [string, string][] = [
  // Item 3309: an adverse bucket order, and a single start column.
  ['MATCH (a:P)-[:E]->(b)', 'a.i AS x, b.n AS y ORDER BY x DESC, y LIMIT 5'],
  ['MATCH (a:P)-[:E]->()-[:E]->(c)', 'a.i AS x ORDER BY x DESC LIMIT 4'],
  // Item 3308: chains and a clause WHERE.
  ['MATCH (a:P)-[:E]->()-[:E]->(c)', 'a.k AS x, c.n AS y ORDER BY x DESC, y LIMIT 5'],
  [
    'MATCH (a:Q)-[:E]->(m:P)<-[:E]-(c)',
    'a.n AS x, m.k AS y, c.n AS z ORDER BY x, y, z DESC LIMIT 4',
  ],
  ['MATCH (a:P)-[:E]->(b)-[:F]->(c)-[:E]->(d)', 'a.k AS x, d.s AS y ORDER BY x, y LIMIT 6'],
  ['MATCH (a:P)-[:E]->(b) WHERE b.n > 2', 'a.k AS x, b.n AS y ORDER BY x DESC, y LIMIT 5'],
  [
    'MATCH (a:P)-[:E]->(b) WHERE a.n < b.n OR b.k IS NULL',
    'a.k AS x, b.s AS y ORDER BY x, y DESC LIMIT 5',
  ],
  ['MATCH (a:P)-[:E]->(b)', 'a.k AS x, b.n AS y ORDER BY x DESC, y LIMIT 5'],
  ['MATCH (a:P)-[:E]->(b)', 'a.n AS x, b.k AS y ORDER BY x, y DESC SKIP 2 LIMIT 4'],
  ['MATCH (a:P)-[:F]->(b)', 'a.k AS x, b.k AS y ORDER BY x NULLS FIRST, y LIMIT 7'],
  ['MATCH (a:Q)<-[:E]-(b:Q)', 'b.n AS y, a.k AS x ORDER BY x, y DESC LIMIT 3'],
];

describe('a one-hop page whose every column is a sort key, streamed (item 3307)', () => {
  for (const [head, ret] of SHAPES) {
    const text = `${head} RETURN ${ret}`;

    test(text, () => {
      const route = routeOf(text);

      expect(route).not.toBeNull();

      for (let seed = 1; seed <= 40; seed += 1) {
        const g = randomGraph(seed);
        const want = query(g, `${head} WITH ${varsOf(head)}, abs(1) AS one RETURN ${ret}`);

        expect(route!(g, {}), `seed ${seed} route`).toEqual(want);
        expect(query(g, text), `seed ${seed}`).toEqual(want);
      }
    });
  }

  // Item 3310: a NON-KEY column. The contract leaves the order within a tie, and which tied rows the LIMIT keeps, to the
  // walk, so this checks exactly what it fixes: the KEY sequence positionally, and every row (with multiplicity) drawn
  // from the general path's full candidate set for its key.
  const NON_KEY: [string, string, string, number, number][] = [
    // [head, RETURN, ORDER BY, skip, limit]
    ['MATCH (a:P)-[:E]->(b)', 'a.k AS x, b.n AS y', 'x DESC', 0, 5],
    ['MATCH (a:P)-[:E]->()-[:E]->(c)', 'a.i AS x, c.s AS y, c.k AS z', 'x', 2, 4],
    ['MATCH (a:Q)<-[:E]-(b) WHERE b.n > 1', 'b.k AS y, a.n AS x', 'x DESC', 0, 6],
  ];

  for (const [head, ret, order, skip, limit] of NON_KEY) {
    const text = `${head} RETURN ${ret} ORDER BY ${order}${skip > 0 ? ` SKIP ${skip}` : ''} LIMIT ${limit}`;

    test(`non-key column: ${text}`, () => {
      expect(routeOf(text)).not.toBeNull();

      for (let seed = 1; seed <= 40; seed += 1) {
        const g = randomGraph(seed);
        const all = query(
          g,
          `${head} WITH ${varsOf(head)}, abs(1) AS one RETURN ${ret} ORDER BY ${order}`,
        );
        const got = query(g, text);
        const keyOf = (r: Record<string, unknown>): string => JSON.stringify(r.x);

        expect(got.map(keyOf), `seed ${seed} keys`).toEqual(
          all.slice(skip, skip + limit).map(keyOf),
        );

        const pool = new Map<string, number>();

        for (const r of all) {
          pool.set(JSON.stringify(r), (pool.get(JSON.stringify(r)) ?? 0) + 1);
        }

        for (const r of got) {
          const k = JSON.stringify(r);
          const left = pool.get(k) ?? 0;

          expect(left, `seed ${seed} row ${k}`).toBeGreaterThan(0);
          pool.set(k, left - 1);
        }
      }
    });
  }

  test('not vacuous: the window boundary falls inside a tie on the first key', () => {
    let tied = false;

    for (let seed = 1; seed <= 40 && !tied; seed += 1) {
      const rows = query(
        randomGraph(seed),
        'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, b.n AS y ORDER BY x DESC, y LIMIT 6',
      );

      tied = rows.length === 6 && rows[4].x === rows[5].x;
    }

    expect(tied).toBe(true);
  });

  test('a faulting WHERE on a PRUNED start still raises (item 3313)', () => {
    const g = new Graph();
    const lo = g.addVertex({ id: 'lo', labels: ['Q'], properties: { n: 1 } });
    const bad = g.addVertex({ id: 'bad', labels: ['Q'], properties: { n: 'x' } });
    const hi = g.addVertex({ id: 'hi', labels: ['Q'], properties: { n: 9 } });

    g.addEdge({ id: 'e1', from: lo, to: bad, labels: ['E'], properties: {} });
    g.addEdge({ id: 'e2', from: hi, to: lo, labels: ['E'], properties: {} });

    // `hi` alone fills the page, so `lo` (whose far end is the string) is pruned; the general path raises on it.
    expect(() =>
      query(g, 'MATCH (a:Q)-[:E]->(b) WHERE b.n + 1 > 0 RETURN a.n AS x ORDER BY x DESC LIMIT 1'),
    ).toThrow('arithmetic requires a number');
  });

  test('a comparison WHERE with a literal still takes the rung (it reaches it auto-parameterized, item 3313)', () => {
    const text =
      'MATCH (a:P)-[:E]->(b) WHERE b.n > 100 RETURN a.k AS x, b.n AS y ORDER BY x DESC, y LIMIT 5';
    const normalized = normalizeLiterals(text);

    // The text the engine actually plans: `b.n > $__ap…`.
    expect(normalized?.text).toContain('$__ap');
    expect(routeOf(normalized!.text)).not.toBeNull();
  });

  test('declines: a far or both-end first key, no LIMIT, an aggregate, a relationship variable, a quantifier, four hops', () => {
    for (const text of [
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, b.n AS y ORDER BY x, y',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, count(*) AS c ORDER BY x, c LIMIT 5',
      // A projected item that can FAULT (string + number): pruned starts would skip a raise the general path keeps (item 610).
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, b.s + 1 AS y ORDER BY x LIMIT 5',
      // Item 3313: a clause WHERE that can FAULT, for the same reason (the general path filters every row).
      'MATCH (a:P)-[:E]->(b) WHERE b.s + 1 > 0 RETURN a.k AS x, b.n AS y ORDER BY x LIMIT 5',
      // A subquery WHERE is outside `filterCannotFault`'s whitelist.
      'MATCH (a:P)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:F]->() } RETURN a.n AS x, b.n AS y ORDER BY x DESC, y LIMIT 4',
      // A cycle back to the start: a JOIN on `a` the walk does not enforce.
      'MATCH (a:P)-[:E]->(b)-[:E]->(a) RETURN a.k AS x, b.n AS y ORDER BY x, y LIMIT 5',
      // A relationship variable, a quantified hop, four hops.
      'MATCH (a:P)-[r:E]->(b) RETURN a.k AS x, b.n AS y ORDER BY x, y LIMIT 5',
      'MATCH (a:P)-[:E]->{1,2}(b) RETURN a.k AS x, b.n AS y ORDER BY x, y LIMIT 5',
      'MATCH (a:P)-[:E]->()-[:E]->()-[:E]->()-[:E]->(b) RETURN a.k AS x, b.n AS y ORDER BY x, y LIMIT 5',
      // A first key on the FAR end, or on both ends: no start can be skipped, so the level walk keeps it.
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, b.n AS y ORDER BY y, x LIMIT 5',
      "MATCH (a:P)-[:E]->(b) RETURN a.s || '-' || b.s AS p ORDER BY p LIMIT 6",
    ]) {
      expect(routeOf(text)).toBeNull();
    }
  });
});
