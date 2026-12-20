import { describe, expect, test } from 'bun:test';

/**
 * Item 3473: a one-hop `count(*)` whose WHERE reads each end only through one property is evaluated once per distinct
 * VALUE PAIR (`detectHopPairMemoCount`). ANSWERS against the same query with a READ path variable (`p = …`,
 * `path_length(p) >= 0`), which the rung refuses, so the general path answers. The fixture has a self-loop, parallel
 * edges, null and absent values, `0` beside `-0` (which `Map` equates and `1 / x` does not), a list value and a string
 * value. The detector is pinned directly.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import type { CClause } from '../../executor/core.js';
import { compileLinear } from '../../executor/rewrites.js';
import { detectHopPairMemoCount } from '../../executor/routes/hop-pair-memo-count.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/** k cycles 0..6, with -0 at 3, null at 4, absent at 5, a list at 13 and a string at 17. */
const kOf = (i: number): Record<string, unknown> => {
  const special: Record<number, unknown> = { 3: -0, 4: null, 13: [1, 2], 17: 'x' };

  if (i === 5) {
    return { s: `s${i % 3}` };
  }

  return { k: i in special ? special[i] : i % 7, s: `s${i % 3}` };
};

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: kOf(i) });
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
  edge(i, (i * 7 + 3) % 30, 'E');
  edge(i, (i * i + 5) % 30, i % 4 === 0 ? 'F' : 'E');
}

edge(6, 6, 'E');
edge(9, 12, 'E');
edge(9, 12, 'E');
edge(0, 3, 'E');
edge(3, 0, 'E');
// Collisions under SameValueZero: v0 (k = 0) and v3 (k = -0) both reach v7 (k = 0); v9 reaches both v0 and v3.
edge(0, 7, 'E');
edge(3, 7, 'E');
edge(9, 0, 'E');
edge(9, 3, 'E');

const oracleOf = (text: string): string =>
  text
    .replace('MATCH (', 'MATCH p = (')
    .replace(') WHERE ', ') WHERE path_length(p) >= 0 AND (')
    .replace(' RETURN', ') RETURN');

const detected = (text: string): boolean => {
  const [part] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;
  const linear = compileLinear(part) as unknown as { clauses: readonly CClause[] };

  return detectHopPairMemoCount(part.clauses, linear.clauses) !== null;
};

const outcome = (graph: Graph, text: string, params: Record<string, unknown> = {}): string => {
  try {
    return JSON.stringify(query(graph, text, params));
  } catch (error) {
    return `throws ${String(error)}`;
  }
};

const CASES: [string, Record<string, unknown>][] = [
  ['MATCH (a:Q)-[:E]->(b) WHERE abs(a.k - b.k) < 2 RETURN count(*) AS c', {}],
  ['MATCH (a)-[:E]->(b:Q) WHERE a.k - b.k < $d RETURN count(*) AS c', { d: 1 }],
  ['MATCH (a:Q)<-[:E]-(b) WHERE a.k - b.k > 1 RETURN count(*) AS c', {}],
  ['MATCH (a)-[:E]->(b) WHERE CASE WHEN a.k > 3 THEN b.k ELSE 0 END = 0 RETURN count(*) AS c', {}],
  ['MATCH (a)-[:E]->(b) WHERE a.k * b.k > 6 RETURN count(*) AS c', {}],
  ['MATCH (a)-[:E]->(b) WHERE a.s + b.s = $t RETURN count(*) AS c', { t: 's0s1' }],
  ['MATCH (a)-[:F]->(b) WHERE a.k <> b.k RETURN count(*) AS c', {}],
  // `count(a)` over a non-optional MATCH is `count(*)` (`a` is never null), which `loneCountStar` admits.
  ['MATCH (a)-[:E]->(b) WHERE abs(a.k - b.k) < 3 RETURN count(a) AS c', {}],
];

describe('a one-hop count whose WHERE reads one property per end, memoized per value pair (item 3473)', () => {
  for (const [text, params] of CASES) {
    test(text, () => {
      expect(detected(text)).toBe(true);

      const want = outcome(g, oracleOf(text), params);

      expect(want).not.toContain('"c":0}');
      expect(outcome(g, text, params)).toBe(want);
    });
  }

  test('a pair that RAISES raises as on the general path (a string and a list in arithmetic)', () => {
    const text = 'MATCH (a)-[:E]->(b) WHERE a.k - b.k > 0 RETURN count(*) AS c';
    const want = outcome(g, oracleOf(text));

    expect(want).toStartWith('throws');
    expect(outcome(g, text)).toBe(want);
  });

  test('declines: two properties of one end, a bare end variable, a subquery, two hops, an undirected hop', () => {
    for (const text of [
      'MATCH (a)-[:E]->(b) WHERE a.k + a.s = b.k RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b) WHERE a <> b RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b) WHERE EXISTS { (b)-[:F]->() } AND a.k = b.k RETURN count(*) AS c',
      'MATCH (a)-[:E]->(b)-[:E]->(c) WHERE a.k = c.k RETURN count(*) AS c',
      'MATCH (a)-[:E]-(b) WHERE a.k < b.k RETURN count(*) AS c',
    ]) {
      expect(`${text} ${detected(text)}`).toBe(`${text} false`);
    }
  });
});
