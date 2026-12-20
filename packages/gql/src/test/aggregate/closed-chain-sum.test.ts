/**
 * Item 3494: `sum` / `count` / `avg` of one chain node's property over a chain CLOSED on its start
 * (`detectClosedChainSum`). ORACLE: the same query with a READ path variable (`MATCH p = … WHERE path_length(p) >= 0`),
 * which no rung admits, so the general matcher answers it. The fixture has closed triangles (`a -E-> a+1 -E-> a+2` and
 * `a -F-> a+2` for every `Q` start), a parallel E edge (multiplicity 2), a self-loop, vertices WITHOUT `n`, and a STRING
 * `n` on v29 — which lies on a closed row only as `c` (start v27), so a `c` aggregate must decline and raise as the
 * general path does, while a `b` aggregate must not see it.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { openClosedChainClauses } from '../../executor/aggregate/chain-fold-levels.js';
import { detectClosedChainSum } from '../../executor/aggregate/closed-chain-sum.js';
import type { CClause } from '../../executor/core.js';
import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();

/** `n` is the vertex's index, absent on every fifth (from v2), and a STRING on v29. */
const nOf = (i: number): Record<string, unknown> => {
  if (i === 29) {
    return { n: 'x' };
  }

  return i % 5 === 2 ? {} : { n: i };
};

for (let i = 0; i < 30; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: nOf(i) });
}

let e = 0;
const edge = (a: number, b: number, label: string): void => {
  e += 1;
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${a}`)!,
    to: g.getVertexById(`v${b}`)!,
    labels: [label],
    properties: {},
  });
};

for (let i = 0; i < 30; i += 1) {
  edge(i, (i + 1) % 30, 'E');
  edge(i, (i * 7 + 3) % 30, 'E');

  if (i % 3 === 0) {
    edge(i, (i + 2) % 30, 'F');
  }
}

edge(3, 4, 'E');
// A triangle closed from a NON-Q start (v1), so a far label on the written `z` excludes it.
edge(1, 3, 'F');
edge(6, 6, 'E');
edge(6, 6, 'F');
// A `Q` start holding a STRING with NO closed walk, through a string-valued middle: neither is on a closed row, so the
// rung must ANSWER (its `r !== 0` guards), not decline.
g.addVertex({ id: 'v30', labels: ['P', 'Q'], properties: { n: 'y' } });
g.addVertex({ id: 'v31', labels: ['P'], properties: { n: 'z' } });
edge(30, 31, 'E');
edge(31, 1, 'E');

const oracleOf = (text: string): string =>
  text.includes(' WHERE ')
    ? text.replace('MATCH (', 'MATCH p = (').replace(' WHERE ', ' WHERE path_length(p) >= 0 AND ')
    : text
        .replace('MATCH (', 'MATCH p = (')
        .replace(' RETURN', ' WHERE path_length(p) >= 0 RETURN');

const detected = (text: string): boolean => {
  const [part] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;
  const linear = compileLinear(part) as unknown as { clauses: readonly CClause[] };

  return (
    detectClosedChainSum(openClosedChainClauses(part.clauses) ?? part.clauses, linear.clauses) !==
    null
  );
};

/** The rung's closure run directly: rows, or `undefined` when it declines at run time. */
const answered = (text: string): unknown => {
  const [part] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;
  const linear = compileLinear(part) as unknown as { clauses: readonly CClause[] };

  return detectClosedChainSum(
    openClosedChainClauses(part.clauses) ?? part.clauses,
    linear.clauses,
  )?.(g, {});
};

const outcome = (text: string): string => {
  try {
    return JSON.stringify(query(g, text));
  } catch (error) {
    return `raised ${(error as Error).name}`;
  }
};

const TAKEN = [
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN sum(b.n) AS s',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN sum(a.n) AS s',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN count(b.n) AS s',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN avg(b.n) AS s',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN sum(c.n) AS s',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(z) WHERE a = z RETURN sum(b.n) AS s',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(z) WHERE a = z RETURN sum(z.n) AS s',
  'MATCH (a)-[:E]->(b:Q)-[:E]->(c)-[:E]->(a) RETURN sum(b.n) AS s',
  'MATCH (a)-[:E]->(b)-[:E]->(c)<-[:F]-(z:Q) WHERE a = z RETURN sum(a.n) AS s',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN sum(b.n)',
];

describe('an aggregate of one node property over a closed chain (item 3494)', () => {
  for (const text of TAKEN) {
    test(text, () => {
      expect(detected(text)).toBe(true);
      expect(detected(oracleOf(text))).toBe(false);

      const want = outcome(oracleOf(text));

      expect(outcome(text)).toBe(want);
    });
  }

  test('the closed rows carry real values: the sum is non-zero, and closing changes it', () => {
    const closed = query(g, TAKEN[0]) as { s: number }[];
    const open = query(g, 'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(z) RETURN sum(b.n) AS s') as {
      s: number;
    }[];

    expect(closed[0].s).toBeGreaterThan(0);
    expect(closed[0].s).not.toBe(open[0].s);
  });

  test('the string on v29 raises through the general path for c, and is never read for b', () => {
    expect(outcome(TAKEN[4])).toStartWith('raised');
    expect(outcome(TAKEN[0])).not.toStartWith('raised');
    // The c aggregate DECLINES (a closed row holds the string); the start and b aggregates ANSWER, although v30 / v31
    // hold strings on walks that never close.
    expect(answered(TAKEN[4])).toBeUndefined();
    expect(answered(TAKEN[0])).toBeDefined();
    expect(answered(TAKEN[1])).toBeDefined();
  });

  test('the comma spelling (census D9) answers as its oracle does', () => {
    const text = 'MATCH (a:Q)-[:E]->(b)-[:E]->(c), (a)-[:F]->(c) RETURN sum(b.n) AS s';

    expect(outcome(text)).toBe(outcome(oracleOf(text)));
  });

  test('over no closed rows (an absent edge type) an avg is null and a sum 0, as the oracle answers', () => {
    const avg = 'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:G]-(a) RETURN avg(b.n) AS s';
    const sum = 'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:G]-(a) RETURN sum(b.n) AS s';

    expect(detected(avg)).toBe(true);
    expect(query(g, avg)).toEqual([{ s: null }]);
    expect(query(g, sum)).toEqual([{ s: 0 }]);
    expect(outcome(avg)).toBe(outcome(oracleOf(avg)));
    expect(outcome(sum)).toBe(outcome(oracleOf(sum)));
  });

  test('declines: a start gate, an open chain, DISTINCT, an expression argument, a grouping', () => {
    for (const text of [
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(z) WHERE a = z AND a.n > 3 RETURN sum(b.n) AS s',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(z) RETURN sum(b.n) AS s',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN sum(DISTINCT b.n) AS s',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN sum(b.n + 1) AS s',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c)<-[:F]-(a) RETURN a.n AS k, sum(b.n) AS s',
    ]) {
      expect(detected(text)).toBe(false);
    }
  });
});
