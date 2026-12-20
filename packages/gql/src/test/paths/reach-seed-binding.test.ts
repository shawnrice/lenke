import { describe, expect, test } from 'bun:test';

/**
 * Item 3661: the reach rung (`runReach`) filters its seeds through ONE reused binding (`seedsPassing`) instead of
 * `matchNode` with a fresh empty binding and `withBinding`'s copy per candidate. ORACLE: the same pattern with a `WITH b,
 * abs(1) AS one` before the RETURN, which the reach rung refuses, so the general path matches the start node itself.
 * The cases cover what `matchNode` decided: an inline `WHERE`, inline properties, a parameter, a label filter, an
 * unlabelled start, an anonymous start, and a clause `WHERE` beside them (the seed gate after the node test).
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();

for (let i = 0; i < 60; i += 1) {
  const properties: Record<string, unknown> = { k: i % 4 };

  if (i % 9 !== 5) {
    properties.n = (i * 17) % 50;
  }

  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let e = 0; e < 150; e += 1) {
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 60}`)!,
    to: g.getVertexById(`v${(e * 7 + Math.floor(e / 60) * 13 + 1) % 60}`)!,
    labels: [e % 5 === 0 ? 'F' : 'E'],
    properties: { w: e % 6 },
  });
}

const reaches = (text: string): boolean => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const linear = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Parameters<
    typeof compileLinear
  >[0];

  return compileLinear(linear).reachShortcut !== null;
};

const STARTS = [
  '(a:Q WHERE a.n < 20)',
  // Arithmetic: not an element-direct compare, so it reads `a` THROUGH the binding.
  '(a:Q WHERE a.n + a.k < 20)',
  '(a:Q {k: 1})',
  '(a:P WHERE a.n > $p)',
  '(a WHERE a.k = 2)',
  '(a:Q)',
  '(:Q)',
];

describe('reach seeds through one reused binding (item 3661)', () => {
  for (const start of STARTS) {
    for (const ret of ['count(DISTINCT b)', 'count(*)']) {
      const text = `MATCH ${start}-[:E]->{1,3}(b) RETURN ${ret} AS c`;

      test(text, () => {
        const params = { p: 30 };

        // `count(*)` over a quantifier is `varLengthCount`'s; only the DISTINCT form is the reach rung's.
        expect(reaches(text)).toBe(ret === 'count(DISTINCT b)');
        expect(query(g, text, params)).toEqual(
          query(
            g,
            `MATCH ${start}-[:E]->{1,3}(b) WITH b, abs(1) AS one RETURN ${ret} AS c`,
            params,
          ),
        );
      });
    }
  }

  // Item 3662: the same seed filter, shared by the level-sum (`trail-sum.ts`) and the edge-exists DISTINCT
  // (`edge-exists-distinct.ts`) rungs.
  for (const start of STARTS) {
    for (const [body, ret] of [
      ['-[:F]->{1,2}(b)', 'sum(b.n)'],
      ['-[r:E]->(b) WHERE r.w > 2', 'count(DISTINCT a)'],
    ] as const) {
      if (start === '(:Q)' && ret.includes('a)')) {
        continue;
      }

      const text = `MATCH ${start}${body} RETURN ${ret} AS c`;

      test(text, () => {
        const params = { p: 30 };

        expect(query(g, text, params)).toEqual(
          query(
            g,
            `MATCH ${start}${body} WITH ${ret.includes('(b') ? 'b' : 'a'}, abs(1) AS one RETURN ${ret} AS c`,
            params,
          ),
        );
      });
    }
  }

  test('a clause WHERE beside an inline one (the seed gate runs after the node test)', () => {
    const text =
      'MATCH (a:Q WHERE a.n < 40)-[:E]->{1,2}(b) WHERE a.k <> 0 RETURN count(DISTINCT b) AS c';
    const oracle =
      'MATCH (a:Q WHERE a.n < 40)-[:E]->{1,2}(b) WHERE a.k <> 0 WITH b, abs(1) AS one RETURN count(DISTINCT b) AS c';

    expect(query(g, text)).toEqual(query(g, oracle));
  });

  test('not vacuous: the inline WHERE narrows the reached set', () => {
    // F edges are sparse (one in five), so the reached set is not the whole graph.
    const all = query(g, 'MATCH (a:Q)-[:F]->{1,2}(b) RETURN count(DISTINCT b) AS c')[0].c as number;
    const some = query(
      g,
      'MATCH (a:Q WHERE a.n < 8)-[:F]->{1,2}(b) RETURN count(DISTINCT b) AS c',
    )[0].c as number;

    expect(some).toBeGreaterThan(0);
    expect(some).toBeLessThan(all);
  });
});
