import { describe, expect, test } from 'bun:test';

/**
 * Item 3393: `MATCH <chain of 1+ hops to b> WHERE [NOT] EXISTS { <chain from b> } [AND <start-only>] RETURN count(*)` from
 * the outer chain's forward walk counts times each far vertex's EXISTS test. ORACLE: a vacuous conjunct over the FAR
 * node (it reads neither the start alone nor is the EXISTS), which the rung refuses, so the general path answers.
 */
import { Graph } from '@lenke/core';

import { compileClause, compileLinear } from '../../executor/rewrites.js';
import { detectChainExistsFarCount } from '../../executor/subquery/chain-exists-far.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const route = (text: string) => {
  const parsed = parse(text) as never as { parts: readonly { clauses: readonly never[] }[] };
  const [{ clauses }] = parsed.parts;

  return detectChainExistsFarCount(clauses, clauses.map(compileClause));
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4;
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
    edge(i, (i * 3 + 1) % 26, ['E']);
    edge(i, (i * 7 + 2) % 26, i % 2 === 0 ? ['E'] : ['F']);
  }

  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const g = build();
const VACUOUS_FAR = '(b.n IS NULL OR b.n IS NOT NULL)';

const CASES: [string, string][] = [
  ['MATCH (a:Q)-[:E]->(b)', 'EXISTS { MATCH (b)-[:E]->(c) WHERE c.k = 3 }'],
  ['MATCH (a:Q)-[:E]->(b)', 'NOT EXISTS { MATCH (b)-[:E]->(c) WHERE c.k = 3 }'],
  ['MATCH (a)-[:E]->(b:Q)', 'EXISTS { (b)-[:F]->(c) }'],
  ['MATCH (a:P)-[:E]->(m)-[:E]->(b)', 'EXISTS { MATCH (b)-[:E]->(c)-[:E]->(d) WHERE d.n > 10 }'],
  ['MATCH (a:Q)-[:E]->(b)', 'a.k < 2 AND EXISTS { MATCH (b)-[:E]->(c {k: 1}) }'],
  ['MATCH (a)-[:F]->(b)', 'EXISTS { MATCH (b)-[:E]->(c) WHERE c.k IS NULL } AND a.n > 3'],
];

describe('a hop chain before a far-node EXISTS, under count(*) (item 3393)', () => {
  for (const [match, where] of CASES) {
    const text = `${match} WHERE ${where} RETURN count(*) AS c`;

    test(text, () => {
      const oracle = `${match} WHERE ${where} AND ${VACUOUS_FAR} RETURN count(*) AS c`;

      expect(route(text)).not.toBeNull();
      expect(route(oracle)).toBeNull();
      expect(query(g, text)).toEqual(query(g, oracle));
    });
  }

  test('the inline start spelling (item 3390 lifts it) answers the same', () => {
    expect(
      query(
        g,
        'MATCH (a:Q WHERE a.k < 2)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c) WHERE c.k = 3 } RETURN count(*) AS c',
      ),
    ).toEqual(
      query(
        g,
        `MATCH (a:Q)-[:E]->(b) WHERE a.k < 2 AND EXISTS { MATCH (b)-[:E]->(c) WHERE c.k = 3 } AND ${VACUOUS_FAR} RETURN count(*) AS c`,
      ),
    );
  });

  test('declines: an inner name that is an OUTER variable, two EXISTS, a grouped RETURN', () => {
    for (const text of [
      // `a` inside is the OUTER `a`: an equality the walk counts cannot see.
      'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(a) } RETURN count(*) AS c',
      'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c) } AND EXISTS { MATCH (b)-[:F]->(d) } RETURN count(*) AS c',
      'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c) } RETURN a.k AS k, count(*) AS c',
    ]) {
      expect(`${text} ${route(text) === null}`).toBe(`${text} true`);
    }

    // Item 3445: an EXISTS from the START is now taken, as the reversed chain's far-gated count (no longer a decline).
    const fromStart =
      'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { MATCH (a)-[:E]->(c) } RETURN count(*) AS c';

    expect(route(fromStart)).not.toBeNull();
    expect(query(g, fromStart)).toEqual(
      query(
        g,
        `MATCH (a:Q)-[:E]->(b) WHERE (false OR EXISTS { MATCH (a)-[:E]->(c) }) RETURN count(*) AS c`,
      ),
    );

    // The correlated one still answers, through the general path.
    expect(
      query(g, 'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(a) } RETURN count(*) AS c'),
    ).toEqual(
      query(
        g,
        `MATCH (a:Q)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(a) } AND ${VACUOUS_FAR} RETURN count(*) AS c`,
      ),
    );
  });

  test('WIRED into the chainStarCount slot (consulted before countShortcut, which ran the EXISTS per row)', () => {
    const text =
      'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c) WHERE c.k = 3 } RETURN count(*) AS c';
    const parsed = parse(text) as never as { parts: readonly unknown[] };
    const linear = compileLinear(parsed.parts[0] as never);

    expect(linear.chainStarCount).not.toBeNull();
    expect(linear.chainStarCount?.(g, {})).toEqual(query(g, text));
  });

  test('not vacuous: the EXISTS changes the count, and NOT EXISTS is its complement', () => {
    const [{ c: all }] = query(g, 'MATCH (a:Q)-[:E]->(b) RETURN count(*) AS c');
    const [{ c: yes }] = query(
      g,
      'MATCH (a:Q)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c) WHERE c.k = 3 } RETURN count(*) AS c',
    );
    const [{ c: no }] = query(
      g,
      'MATCH (a:Q)-[:E]->(b) WHERE NOT EXISTS { MATCH (b)-[:E]->(c) WHERE c.k = 3 } RETURN count(*) AS c',
    );

    expect((yes as number) > 0 && (no as number) > 0).toBe(true);
    expect((yes as number) + (no as number)).toBe(all as number);
  });
});
