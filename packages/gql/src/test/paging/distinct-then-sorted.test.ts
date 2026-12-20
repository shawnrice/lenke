import { describe, expect, test } from 'bun:test';

/**
 * Item 3326: `RETURN DISTINCT <far key> ORDER BY … [SKIP] [LIMIT]` takes `chainDistinctLevels` (the unordered rung) and
 * sorts its deduped rows with the engine's own column sort. ORACLE: the same query through `WITH <vars>, abs(1) AS one`
 * (three clauses, so the rung declines), compared POSITIONALLY: distinct keys are unique, so the order is the answer.
 * 30 random graphs with numbers, strings, nulls and missing keys mixed; the route is checked to be taken.
 */
import { Graph } from '@lenke/core';

import { detectChainDistinctLevels } from '../../executor/aggregate/chain-fold-levels.js';
import { withoutSortOrWindow } from '../../executor/ordered-rows.js';
import { compileClause, type compileLinear, distinctThenSorted } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

/** Whether the UNORDERED rung takes the shape once its sort and window are stripped (what item 3326 wraps). */
const takenUnordered = (text: string): boolean => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;
  const fast = clauses.map(withoutSortOrWindow);

  return detectChainDistinctLevels(fast, fast.map(compileClause)) !== null;
};

const wrapped = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };
  const { clauses } = (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear;

  return distinctThenSorted(detectChainDistinctLevels, clauses, clauses.map(compileClause));
};

const KEYS: unknown[] = [3, 1, 2, null, 'a', 7, 'b', 0, -4, 'aa', 12];

const randomGraph = (seed: number): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (rnd(5) !== 0) {
      properties.k = KEYS[rnd(KEYS.length)];
    }

    g.addVertex({ id: `v${i}`, labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let e = 0; e < 90; e += 1) {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${rnd(40)}`)!,
      to: g.getVertexById(`v${rnd(40)}`)!,
      labels: [rnd(4) === 0 ? 'F' : 'E'],
      properties: {},
    });
  }

  return g;
};

const SHAPES: [string, string, string][] = [
  ['MATCH (a:Q)-[:E]->(b)', 'b', 'DISTINCT b.k AS k ORDER BY k LIMIT 4'],
  ['MATCH (a:Q)-[:E]->(b)', 'b', 'DISTINCT b.k AS k ORDER BY k DESC'],
  ['MATCH (a:Q)-[:E]->(b)', 'b', 'DISTINCT b.k AS k ORDER BY k NULLS FIRST SKIP 1 LIMIT 3'],
  ['MATCH (a:P)<-[:E]-(b)', 'b', 'DISTINCT b.k AS k ORDER BY b.k DESC LIMIT 5'],
  ['MATCH (a:Q)-[:E]->(m)-[:F]->(b)', 'b', 'DISTINCT b.k AS k ORDER BY k LIMIT 3'],
];

describe('a DISTINCT far key under ORDER BY takes the unordered rung, sorted after (item 3326)', () => {
  for (const [head, v, ret] of SHAPES) {
    const text = `${head} RETURN ${ret}`;

    test(text, () => {
      expect(takenUnordered(text)).toBe(true);
      // The WRAPPER takes the ordered shape (a route pin: handing the rung the sorted clause declines it, and the slow
      // `distinctProjection` still answers correctly, so only this can see it).
      expect(wrapped(text)).not.toBeNull();

      for (let seed = 1; seed <= 30; seed += 1) {
        const g = randomGraph(seed);
        const want = query(g, `${head} WITH ${v}, abs(1) AS one RETURN ${ret}`);

        expect(query(g, text), `seed ${seed}`).toEqual(want);
      }
    });
  }

  test('a PARAMETERIZED page', () => {
    for (let seed = 1; seed <= 10; seed += 1) {
      const g = randomGraph(seed);

      for (const n of [0, 2, 50]) {
        expect(
          query(g, 'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.k AS k ORDER BY k DESC LIMIT $n', {
            n,
          }),
        ).toEqual(
          query(
            g,
            'MATCH (a:Q)-[:E]->(b) WITH b, abs(1) AS one RETURN DISTINCT b.k AS k ORDER BY k DESC LIMIT $n',
            {
              n,
            },
          ),
        );
      }
    }
  });

  test('not vacuous: the page cuts inside a mixed-kind key set with a null', () => {
    const all = query(randomGraph(4), 'MATCH (a:Q)-[:E]->(b) RETURN DISTINCT b.k AS k ORDER BY k');

    expect(all.length).toBeGreaterThan(5);
    expect(all.some((r) => r.k === null)).toBe(true);
    expect(all.some((r) => typeof r.k === 'string')).toBe(true);
  });
});
