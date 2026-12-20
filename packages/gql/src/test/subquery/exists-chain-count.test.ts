import { describe, expect, test } from 'bun:test';

/**
 * Item 2985: `MATCH (a[:L]) WHERE [NOT] EXISTS { <chain of 2+ hops from a> } RETURN count(*)` from the chain's backward
 * walk counts. Each shape must equal the general path, reached by a vacuous `WHERE` INSIDE the subquery, which this
 * rung and the one-hop closed form both refuse.
 */
import { Graph } from '@lenke/core';

import { existsChainNodeCount } from '../../executor/subquery/exists-chain-count.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const labelsOf = (i: number): string[] => {
  if (i % 3 === 0) {
    return ['P', 'Q'];
  }

  return i % 7 === 1 ? ['R'] : ['P'];
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 34; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: labelsOf(i),
      properties: { n: i },
    });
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

  // Sparse and uneven, so EXISTS is TRUE for some starts and FALSE for others: every fourth vertex has no E edge.
  for (let i = 0; i < 30; i += 1) {
    if (i % 4 !== 0) {
      edge(i, (i * 7 + 3) % 30, ['E']);
    }

    if (i % 3 === 1) {
      edge(i, (i * i + 5) % 30, ['F']);
    }
  }

  edge(4, 4, ['E']);
  edge(10, 11, ['E', 'F']);

  return g;
};

const one = (g: Graph, text: string): number => ([...query(g, text)][0] as { c: number }).c;

describe('EXISTS over a chain, counted from walk counts (item 2985)', () => {
  const g = build();
  const starts = ['(a)', '(a:P)', '(a:Q)', '(a:R)'];
  const chains = [
    // Item 2986: ONE hop with a labelled far end (the closed form keeps the unlabelled one), and an unlabelled one.
    '(a)-[:E]->(z:Q)',
    '(a)<-[:F]-(z:R)',
    '(a)-[:E]->(z)',
    '(a)-[:E]->()-[:E]->(z:Q)',
    '(a)-[:E]->(b:P)-[:E]->(z)',
    '(a)<-[:E]-()-[:F]->(z)',
    '(a)-[:E]->()-[:E]->()-[:E]->(z:Q)',
    '(a:Q)-[:E]->(b)<-[:E]-(z:R)',
  ];

  for (const start of starts) {
    for (const chain of chains) {
      for (const not of ['', 'NOT ']) {
        const text = `MATCH ${start} WHERE ${not}EXISTS { ${chain} } RETURN count(*) AS c`;

        test(text, () => {
          const oracle = `MATCH ${start} WHERE ${not}EXISTS { ${chain} WHERE z.n IS NULL OR z.n IS NOT NULL } RETURN count(*) AS c`;

          expect(one(g, text)).toBe(one(g, oracle));
        });
      }
    }
  }

  test('not vacuous: EXISTS is true for some starts and false for others', () => {
    const yes = one(
      g,
      'MATCH (a:P) WHERE EXISTS { (a)-[:E]->()-[:E]->(z:Q) } RETURN count(*) AS c',
    );
    const no = one(
      g,
      'MATCH (a:P) WHERE NOT EXISTS { (a)-[:E]->()-[:E]->(z:Q) } RETURN count(*) AS c',
    );

    expect(yes).toBeGreaterThan(0);
    expect(no).toBeGreaterThan(0);
    expect(yes + no).toBe(one(g, 'MATCH (a:P) RETURN count(*) AS c'));
  });

  // UNCORRELATED (the subquery does not start at `a`): true for every `a` or for none, so not a per-start mask.
  test('an EXISTS that does not start at the outer variable', () => {
    for (const chain of ['(x)-[:E]->(b)-[:E]->(z:Q)', '(x:R)-[:F]->()-[:F]->(z)']) {
      for (const not of ['', 'NOT ']) {
        const text = `MATCH (a:P) WHERE ${not}EXISTS { ${chain} } RETURN count(*) AS c`;
        const oracle = `MATCH (a:P) WHERE ${not}EXISTS { ${chain} WHERE z.n IS NULL OR z.n IS NOT NULL } RETURN count(*) AS c`;

        expect(`${text} ${one(g, text)}`).toBe(`${text} ${one(g, oracle)}`);
      }
    }
  });

  test('a variable repeated inside, or naming the start, is an equality the walk count cannot see', () => {
    for (const chain of ['(a)-[:E]->(b)-[:E]->(b)', '(a)-[:E]->(b)-[:E]->(a)']) {
      const text = `MATCH (a:P) WHERE EXISTS { ${chain} } RETURN count(*) AS c`;
      const oracle = `MATCH (a:P) WHERE EXISTS { ${chain} WHERE b.n IS NULL OR b.n IS NOT NULL } RETURN count(*) AS c`;

      expect(one(g, text)).toBe(one(g, oracle));
    }
  });

  // THE ROUTE (item 2986): a route choice is answer-equivalent, so only a direct ask can pin it. The rung must ACCEPT
  // a one-hop labelled far end and the multi-hop chains, and refuse a subquery WHERE.
  test('the rung admits one hop and up, and a far-only subquery WHERE (item 3145) but no other', () => {
    const admits = (text: string): boolean => {
      const parsed = parse(text) as unknown as {
        parts: readonly {
          clauses: readonly { patterns: readonly { start: never }[]; where: never }[];
        }[];
      };
      const [m] = parsed.parts[0].clauses;

      return (
        existsChainNodeCount(
          m.patterns[0].start,
          m.where,
          (n) => n,
          undefined,
          () => 0,
        ) !== undefined
      );
    };

    expect(admits('MATCH (a:P) WHERE EXISTS { (a)-[:E]->(:Q) } RETURN count(*) AS c')).toBe(true);
    expect(
      admits('MATCH (a:P) WHERE NOT EXISTS { (a)-[:E]->()-[:E]->(:Q) } RETURN count(*) AS c'),
    ).toBe(true);
    // Item 3145: a FAR-ONLY inner WHERE is now admitted (it seeds the walk); a middle-node or correlated one is not.
    expect(
      admits('MATCH (a:P) WHERE EXISTS { (a)-[:E]->(z:Q) WHERE z.n > 1 } RETURN count(*) AS c'),
    ).toBe(true);
    expect(
      admits(
        'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(b)-[:E]->(z) WHERE b.n > 1 } RETURN count(*) AS c',
      ),
    ).toBe(false);
    expect(
      admits('MATCH (a:P) WHERE EXISTS { (a)-[:E]->(z:Q) WHERE z.n > a.n } RETURN count(*) AS c'),
    ).toBe(false);
  });
});

describe('[NOT] EXISTS { <chain> } as a group key (item 3002)', () => {
  const g = build();
  const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

  for (const start of ['(a)', '(a:P)', '(a:Q)', '(a:R)']) {
    for (const chain of [
      '(a)-[:E]->(z:Q)',
      '(a)-[:E]->()-[:E]->(z:Q)',
      '(a)<-[:E]-()-[:F]->(z)',
      '(a)-[:E]->(z)',
    ]) {
      for (const not of ['', 'NOT ']) {
        for (const [key, ret] of [
          ['e', `${not}EXISTS { ${chain} } AS e, count(*) AS c`],
          ['e', `count(*) AS c, ${not}EXISTS { ${chain} } AS e`],
        ] as const) {
          const text = `MATCH ${start} RETURN ${ret}`;

          test(text, () => {
            const oracle = `MATCH ${start} RETURN ${ret.replace(`${chain} }`, `${chain} WHERE z.n IS NULL OR z.n IS NOT NULL }`)}`;

            expect(key).toBe('e');
            expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
          });
        }
      }
    }
  }

  test('not vacuous: both groups occur', () => {
    const rows = [
      ...query(g, 'MATCH (a:P) RETURN EXISTS { (a)-[:E]->()-[:E]->(z:Q) } AS e, count(*) AS c'),
    ];

    expect(rows).toHaveLength(2);
  });
});
