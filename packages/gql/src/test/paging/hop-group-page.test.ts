import { describe, expect, test } from 'bun:test';

/**
 * Item 3315: a grouped page keyed on the START walks the starts best-first and stops once the page's groups are complete.
 * ORACLE: the same query after `WITH <vars>, abs(1) AS one` (three clauses, so the rung declines; not a pass-through, so it
 * is kept), compared POSITIONALLY: each group has its own key, so the page's order is the answer. 40 random graphs
 * (HIGH LCG bits, item 3298) with heavily repeated group keys, nulls, strings and numbers, missing keys and self-loops;
 * `i` rises with bucket order, so a DESC page on it pops the best starts LAST unless the rung is best-first.
 */
import { Graph } from '@lenke/core';

import { normalizeLiterals } from '../../auto-param.js';
import { detectHopGroupPage } from '../../executor/paging/hop-group-page.js';
import { compileClause, type compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routeOf = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;

  return detectHopGroupPage(clauses, clauses.map(compileClause));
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
    const properties: Record<string, unknown> = { s: `s${rnd(4)}`, i, g: Math.floor(i / 3) };

    if (rnd(5) !== 0) {
      properties.k = KEYS[rnd(KEYS.length)];
    }

    if (rnd(4) !== 0) {
      properties.n = rnd(3) === 0 ? `t${rnd(3)}` : rnd(6);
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

const SHAPES: [string, string, string][] = [
  // `a.i` is unique per start and rises with bucket order; `a.g` groups three starts.
  ['MATCH (a:P)-[:E]->(b)', 'a.i AS x, max(b.n) AS m', 'x DESC LIMIT 3'],
  ['MATCH (a:P)-[:E]->(b)', 'a.g AS x, min(b.s) AS m, count(*) AS c', 'x DESC LIMIT 4'],
  ['MATCH (a:P)-[:E]->(b)', 'a.k AS x, max(b.n) AS m, count(b.n) AS c', 'x LIMIT 3'],
  ['MATCH (a:P)-[:E]->(b)', 'a.k AS x, count(*) AS c', 'x DESC SKIP 1 LIMIT 3'],
  ['MATCH (a:P)-[:E]->(b)', 'a.k AS x, min(b.n) AS m', 'x NULLS FIRST LIMIT 2'],
  ['MATCH (a:P)-[:E]->(b)', 'a.k AS x, count(*) AS c', 'a.k DESC, c LIMIT 4'],
  ['MATCH (a:Q)<-[:E]-(b)', 'a.g AS x, max(b.s) AS m', 'x DESC, m LIMIT 3'],
  ['MATCH (a:P)-[:E]->(b)-[:F]->(c)', 'a.k AS x, count(c.n) AS c, max(b.i) AS m', 'x DESC LIMIT 2'],
  [
    'MATCH (a:P)-[:E]->(b) WHERE b.i > 10 OR b.k IS NULL',
    'a.g AS x, count(*) AS c',
    'x DESC LIMIT 3',
  ],
];

describe('a grouped page keyed on the start, best-first (item 3315)', () => {
  for (const [head, ret, order] of SHAPES) {
    const text = `${head} RETURN ${ret} ORDER BY ${order}`;

    test(text, () => {
      const route = routeOf(text);

      expect(route).not.toBeNull();

      for (let seed = 1; seed <= 40; seed += 1) {
        const g = randomGraph(seed);
        const want = query(
          g,
          `${head} WITH ${varsOf(head)}, abs(1) AS one RETURN ${ret} ORDER BY ${order}`,
        );

        expect(route!(g, {}), `seed ${seed} route`).toEqual(want);
        expect(query(g, text), `seed ${seed}`).toEqual(want);
      }
    });
  }

  test('not vacuous: groups merge several starts, and the pruning stops early', () => {
    const g = randomGraph(7);
    const all = query(
      g,
      'MATCH (a:P)-[:E]->(b) WITH a, b, abs(1) AS one RETURN a.g AS x, count(*) AS c ORDER BY x DESC',
    );

    expect(all.length).toBeGreaterThan(4);
    expect(all.some((r) => (r.c as number) > 3)).toBe(true);
  });

  test('a literal page reaches the rung auto-parameterized', () => {
    const normalized = normalizeLiterals(
      'MATCH (a:P)-[:E]->(b) WHERE b.i > 10 RETURN a.k AS x, max(b.n) AS m ORDER BY x DESC LIMIT 3',
    );

    expect(routeOf(normalized!.text)).not.toBeNull();
  });

  test('declines: an aggregate that can raise, a faulting WHERE, a computed argument, a far or aggregate first key', () => {
    for (const text of [
      // `sum`/`avg` raise on a string in a group the page discards (item 3313).
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, sum(b.n) AS s ORDER BY x DESC LIMIT 3',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, avg(b.n) AS s ORDER BY x DESC LIMIT 3',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, max(b.n + 1) AS s ORDER BY x DESC LIMIT 3',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, collect(b.n) AS s ORDER BY x DESC LIMIT 3',
      'MATCH (a:P)-[:E]->(b) WHERE b.n + 1 > 2 RETURN a.k AS x, count(*) AS c ORDER BY x LIMIT 3',
      // The first key an aggregate, or the far end's key; no page; no aggregate; DISTINCT.
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, count(*) AS c ORDER BY c DESC LIMIT 3',
      'MATCH (a:P)-[:E]->(b) RETURN b.k AS x, count(*) AS c ORDER BY x DESC LIMIT 3',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x, count(*) AS c ORDER BY x DESC',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS x ORDER BY x DESC LIMIT 3',
      'MATCH (a:P)-[:E]->(b) RETURN DISTINCT a.k AS x, count(*) AS c ORDER BY x DESC LIMIT 3',
    ]) {
      expect(routeOf(text), text).toBeNull();
    }
  });
});
