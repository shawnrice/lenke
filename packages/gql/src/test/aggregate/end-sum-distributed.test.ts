import { describe, expect, test } from 'bun:test';

/**
 * Item 3089: `sum(a.p ± z.q)` over a plain chain, distributed over the walks. ORACLE: the same query with a vacuous
 * conjunct on a MIDDLE node (item 2998's), which both this rung and the pair rung refuse. Fixtures: integers with
 * nulls and absent keys (the rung answers), a fractional value, a string, and a value whose total passes 2^53 (each
 * must decline to the pair walk / general path, with the same answer or raise).
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectChainEndSum } from '../../executor/aggregate/end-sum-distributed.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Mode = 'int' | 'fraction' | 'string' | 'huge';

const build = (mode: Mode): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { k: i % 4 };

    if (i % 11 !== 4) {
      properties.n = i % 9 === 2 ? null : ((i * 7) % 13) - 5;
    }

    if (mode === 'fraction' && i === 7) {
      properties.n = 2.5;
    }

    if (mode === 'string' && i === 7) {
      properties.n = 'x';
    }

    if (mode === 'huge' && i === 7) {
      properties.n = 2 ** 52;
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

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(27, 28, ['E']);
  edge(27, 29, ['E']);
  edge(28, 29, ['E']);
  edge(29, 7, ['E']);
  edge(7, 27, ['E']);

  return g;
};

const outcome = (g: Graph, text: string): unknown => {
  try {
    return [...query(g, text)];
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

const VACUOUS_MIDDLE = '(b.n IS NULL OR b.n IS NOT NULL)';

describe('sum(a.p ± z.q) distributed over the walks (item 3089)', () => {
  const chains = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)-[:E]->(b)<-[:E]-(z)',
    'MATCH (a)-[:F]->(b)-[:E]->(c:Q)-[:E]->(z:P)',
  ];
  const sums = [
    'sum(a.n + z.n)',
    'sum(z.n - a.n)',
    'sum(a.n - z.k)',
    'sum(z.k + a.n)',
    'sum(a.k - z.k)',
  ];

  for (const mode of ['int', 'fraction', 'string', 'huge'] as const) {
    const g = build(mode);

    for (const chain of chains) {
      for (const agg of sums) {
        test(`[${mode}] ${chain} RETURN ${agg}`, () => {
          const fast = `${chain} RETURN ${agg} AS x`;
          const slow = `${chain} WHERE ${VACUOUS_MIDDLE} RETURN ${agg} AS x`;

          if (mode === 'huge') {
            // Past 2^53 this rung DECLINES; item 2998's pair walk then answers, and it differs from the general path in
            // the last digits there (a PRE-EXISTING re-association, recorded in item 3089's entry). So compare to item
            // 2401's precision contract, not bit-identity.
            const [f] = outcome(g, fast) as { x: number }[];
            const [o] = outcome(g, slow) as { x: number }[];

            expect(Math.abs(f.x - o.x) / Math.max(1, Math.abs(o.x))).toBeLessThan(1e-9);
          } else {
            expect(outcome(g, fast)).toStrictEqual(outcome(g, slow));
          }
        });
      }
    }
  }

  test('THE ROUTE: answers on integers, declines (null) on a fraction; the detector refuses other shapes', () => {
    const fnOf = (text: string) => {
      const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
      const [{ clauses }] = parsed.parts;

      return detectChainEndSum(clauses, clauses.map(compileClause));
    };
    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';
    const fn = fnOf(`${chain} RETURN sum(a.n + z.n) AS x`);

    expect(fn).not.toBeNull();
    expect(fn!(build('int'), {})).not.toBeNull();
    expect(fn!(build('fraction'), {})).toBeNull();
    expect(fn!(build('huge'), {})).toBeNull();
    expect(fnOf(`${chain} RETURN sum(a.n + b.n) AS x`)).toBeNull();
    expect(fnOf(`${chain} RETURN sum(a.n * z.n) AS x`)).toBeNull();
    expect(fnOf(`${chain} RETURN sum(DISTINCT a.n + z.n) AS x`)).toBeNull();
    expect(fnOf(`${chain} WHERE a.k = 1 RETURN sum(a.n + z.n) AS x`)).toBeNull();
  });
});
