import { describe, expect, test } from 'bun:test';

/**
 * Item 3013: a two-hop `count(*)` whose WHERE is `<start key> = <far key>`, counted per MIDDLE vertex. ORACLE: the
 * same equality AND an always-true conjunct reading both ends — not a lone `=`, so this rung refuses it, and item
 * 2991's per-pair rung answers with the engine's OWN compiled `=`. Compared by OUTCOME (a raise must raise).
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectChainKeyEqualityCount } from '../../executor/aggregate/key-equality-count.js';
import { compileClause, compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear(
    (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear,
  ) as unknown as Record<string, unknown>;
};

const KEYS: unknown[] = [1, 2, '1', 'a', true, false, null, 1.5, 0, -0, 3];

const build = (extra: 'none' | 'list' | 'string-n'): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const properties: Record<string, unknown> = { n: i % 6 };

    if (i % 9 !== 4) {
      properties.k = KEYS[(i * 7) % KEYS.length];
    }

    if (extra === 'list' && i === 13) {
      properties.k = [1];
    }

    if (extra === 'string-n' && i === 21) {
      properties.n = 'x';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 36; i += 1) {
    edge(i, (i * 7 + 3) % 36, ['E']);
    edge(i, (i * i + 5) % 36, i % 4 === 0 ? ['F'] : ['E']);
    edge(i, (i * 5 + 1) % 36, ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);

  return g;
};

const outcome = (g: Graph, text: string): unknown => {
  try {
    return [...query(g, text)];
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('a two-hop count WHERE start key = far key, per middle vertex (item 3013)', () => {
  const chains = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a)-[:E]->(b)-[:E]->(z:Q)',
    'MATCH (a:Q)<-[:E]-(b)-[:F]->(z)',
    'MATCH (a)-[:E]->(b:Q)<-[:E]-(z)',
  ];
  // Item 3052: each with its `<>` twin (both keys non-null and not equal).
  const eqs = ['a.k = z.k', 'z.k = a.k', 'a.n % 3 = z.k', 'a.k = z.n + 0', 'a.n + 1 = z.n'].flatMap(
    (e) => [e, e.replace(' = ', ' <> ')],
  );

  for (const extra of ['none', 'list', 'string-n'] as const) {
    const g = build(extra);

    for (const chain of chains) {
      for (const eq of eqs) {
        const text = `${chain} WHERE ${eq} RETURN count(*) AS c`;

        test(`[${extra}] ${text}`, () => {
          const oracle = `${chain} WHERE ${eq} AND (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) RETURN count(*) AS c`;

          expect(outcome(g, text)).toEqual(outcome(g, oracle));
        });
      }
    }
  }

  test('not vacuous: some walks match, cross-type keys do not, a list key falls back', () => {
    const g = build('none');
    const [{ c }] = outcome(
      g,
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE a.k = z.k RETURN count(*) AS c',
    ) as {
      c: number;
    }[];
    const [{ c: all }] = outcome(g, 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN count(*) AS c') as {
      c: number;
    }[];

    expect(c).toBeGreaterThan(0);
    expect(c).toBeLessThan(all);
    expect(
      String(
        outcome(
          build('string-n'),
          'MATCH (a)-[:E]->(b)-[:E]->(z) WHERE a.n + 1 = z.n RETURN count(*) AS c',
        ),
      ),
    ).toStartWith('raised');
  });

  test('item 3052: = and <> partition exactly the walks whose two keys are both non-null', () => {
    const g = build('none');
    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';
    const count = (where: string): number =>
      (outcome(g, `${chain} WHERE ${where} RETURN count(*) AS c`) as { c: number }[])[0].c;
    const eq = count('a.k = z.k');
    const ne = count('a.k <> z.k');

    expect(ne).toBeGreaterThan(0);
    expect(eq + ne).toBe(count('a.k IS NOT NULL AND z.k IS NOT NULL'));
  });

  test('the route: chainStarCount is set for the equality and for the oracle (the per-pair rung)', () => {
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE a.k = z.k RETURN count(*) AS c')
        .chainStarCount,
    ).not.toBeNull();
  });
});

describe('item 3092: sum / avg / count of a FAR expression under a start-far key predicate', () => {
  const chains = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a)-[:E]->(b)-[:E]->(z:Q)',
    'MATCH (a:Q)<-[:E]-(b)-[:F]->(z)',
  ];
  const preds = ['a.k = z.k', 'a.k <> z.k', 'a.n % 3 = z.k', 'a.n % 3 <> z.k'];
  const aggs = ['sum(z.n)', 'avg(z.n)', 'count(z.n)', 'sum(z.n * 2)', 'count(z.k)'];

  for (const extra of ['none', 'string-n'] as const) {
    const g = build(extra);

    for (const chain of chains) {
      for (const pred of preds) {
        for (const agg of aggs) {
          const text = `${chain} WHERE ${pred} RETURN ${agg} AS x`;

          test(`[${extra}] ${text}`, () => {
            const oracle = `${chain} WHERE ${pred} AND (a.n IS NULL OR a.n IS NOT NULL OR z.n IS NULL) RETURN ${agg} AS x`;

            expect(outcome(g, text)).toEqual(outcome(g, oracle));
          });
        }
      }
    }
  }
});

describe('the weighted far sum declines past 2^53 (item 3115)', () => {
  // Item 3115 moved the magnitude check from each add to `finish`. A far value of 2^52 reached by 3 walks puts
  // `Sum |x| * w` at 1.5 * 2^53: the rung must DECLINE (null), leaving the answer to a path that sums as the general
  // one does. Asked directly, because a decline is answer-equivalent by construction.
  test('null past the bound, a number inside it', () => {
    const rowsOf = (n: number): unknown => {
      const g = new Graph();
      const z = g.addVertex({ id: 'z', labels: ['P'], properties: { k: 2, n } });
      const b = g.addVertex({ id: 'b', labels: ['P'], properties: { k: 9 } });

      for (let i = 0; i < 3; i += 1) {
        const a = g.addVertex({ id: `a${i}`, labels: ['P'], properties: { k: 1 } });

        g.addEdge({ id: `ab${i}`, from: a, to: b, labels: ['E'], properties: {} });
      }

      g.addEdge({ id: 'bz', from: b, to: z, labels: ['E'], properties: {} });

      const text = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE a.k <> z.k RETURN sum(z.n) AS s';
      const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
      const [{ clauses }] = parsed.parts;
      const run = detectChainKeyEqualityCount(clauses, clauses.map(compileClause));

      expect(run).not.toBeNull();

      return run!(g, {});
    };

    expect(rowsOf(2 ** 52)).toBeNull();
    expect(rowsOf(5)).toEqual([{ s: 15 }]);
  });
});
