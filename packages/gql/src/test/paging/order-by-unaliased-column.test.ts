/**
 * Item 2921 — `RETURN z.n ORDER BY z.n` (the key spelled as the EXPRESSION of an UNALIASED item) takes the
 * same ordered rungs as `RETURN z.n AS n ORDER BY n`. Before, it built NO rung at three hops (1.77 s
 * against the alias spelling's 10 ms).
 *
 * The first cut of the fix resolved the key to the `__col<i>` placeholder some rungs used for an
 * unaliased column, read `undefined` from every row, and returned UNSORTED pages. So every case here is
 * compared POSITIONALLY against the general path (`AND (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL)` in a `WHERE`,
 * TRUE for every `a`). The pages are functions of the sort key (projected columns are all keys, `n` unique
 * per vertex), so the comparison is exact. Also pinned: an `ORDER BY` on a VARIABLE named `expr` beside a
 * COMPUTED unaliased item (whose compiled name is the generic `expr`) resolves as on the general path.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.js';
import { parse } from '../../parser.ts';

const g = new Graph();
const M = 50;

for (let i = 0; i < M; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: ['P'],
    properties: i % 7 === 0 ? { k: i % 5 } : { k: i % 5, n: (i * 37) % 101 },
  });
}

for (let i = 0; i < M; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + d * 11) % M}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const CHAINS: [string, string][] = [
  ['1 hop', 'MATCH (a:P)-[:E]->(z:P) '],
  ['2 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) '],
  ['3 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) '],
];
const GENERAL = 'WHERE (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) ';
const run = (text: string): unknown[] => query(g as never, text);

const routes = (src: string): string[] => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as Record<string, unknown>;

  return Object.entries(cl)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort();
};

const TAILS = [
  'RETURN z.n ORDER BY z.n DESC LIMIT 5',
  'RETURN z.n ORDER BY z.n LIMIT 9',
  'RETURN z.n ORDER BY z.n SKIP 4 LIMIT 6',
  'RETURN z.k, z.n ORDER BY z.k DESC, z.n LIMIT 7',
  'RETURN z.n, z.k ORDER BY z.n, z.k DESC LIMIT 8',
  'RETURN z.n ORDER BY z.n DESC',
];

describe('ORDER BY an unaliased item by its expression (item 2921)', () => {
  for (const [label, chain] of CHAINS) {
    for (const tail of TAILS) {
      test(`${label}: ${tail} — positionally the general path, and sorted`, () => {
        const fused = run(chain + tail);
        const general = run(chain + GENERAL + tail);

        expect(fused.length).toBeGreaterThan(0);
        expect(fused).toStrictEqual(general);
      });
    }
  }

  test('not vacuous: the first key really orders the page (it is not walk order)', () => {
    const rows = run(`${CHAINS[2][1]}RETURN z.n ORDER BY z.n DESC LIMIT 30`) as {
      'z.n': unknown;
    }[];
    const ns = rows.map((r) => r['z.n']).filter((n): n is number => typeof n === 'number');

    expect(ns.length).toBeGreaterThan(5);
    expect(ns).toStrictEqual(ns.toSorted((x, y) => y - x));
    expect(new Set(ns).size).toBeGreaterThan(1);
  });

  // THE ROUTE, which the answers cannot show: an alias-only resolution declines to the general path and
  // answers identically. Each unaliased spelling must build the SAME rung as its aliased twin.
  for (const [label, chain] of CHAINS) {
    test(`${label}: the unaliased spelling builds the aliased spelling's rung`, () => {
      const bare = routes(`${chain}RETURN z.k, z.n ORDER BY z.k DESC, z.n LIMIT 7`);

      expect(bare.length).toBeGreaterThan(0);
      expect(bare).toStrictEqual(
        routes(`${chain}RETURN z.k AS k, z.n AS n ORDER BY k DESC, n LIMIT 7`),
      );
    });
  }

  // A COMPUTED unaliased item compiles to the generic name `expr` (item 2919), and the general path resolves an
  // ORDER BY name against OUTPUT column names first, so `ORDER BY expr` sorts by that item, shadowing the variable.
  // The rungs must resolve it the same way, so this compares against the general path, without a window (an item
  // that can fault declines any windowed sort, item 610, which made a LIMIT case vacuous).
  test('ORDER BY `expr` beside a computed unaliased item resolves as the general path does', () => {
    for (const chain of [
      'MATCH (a:P)-[:E]->(expr:P) ',
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(expr:P) ',
    ]) {
      const tail = 'RETURN expr.n * -1 ORDER BY expr DESC';
      const fused = run(chain + tail);
      // The far node is `expr` here, so the two-node oracle conjunct reads `expr.n` (item 3095).
      const general = run(
        `${chain}WHERE (a.n IS NULL OR a.n IS NOT NULL OR expr.n IS NULL) ${tail}`,
      );

      expect(fused.length).toBeGreaterThan(12);
      expect(fused).toStrictEqual(general);
    }
  });
});
