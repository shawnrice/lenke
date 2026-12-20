import { describe, expect, test } from 'bun:test';

/**
 * Item 3140: item 3116's `WITH <end>, count(*) AS c [WHERE …] RETURN <fold of c>` takes `count(<pattern node>)` in
 * the WITH and `count(<WITH key>)` in the RETURN as `count(*)`: a non-optional chain binds every node variable on
 * every row, and the key is a bound vertex. ORACLE: the same text with `WHERE a IS NOT NULL` on the MATCH, which the
 * fold's `chainShapeOf` refuses, so the general path answers. `count(DISTINCT z)` is NOT `count(*)` and must still
 * agree with the general path (it declines). The fixture has dead ends, self-loops, two edge types and two labels.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectWithCountFold } from '../../executor/aggregate/with-count-fold.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/**
 * Does item 3116's fold ANSWER this text, on a FRESH graph? (The slot holds other rungs, so the fold is asked
 * directly.) It sits behind the second-ask policy (item 3140): the first call must DECLINE, the second decides.
 */
const foldAnswers = (text: string): boolean => {
  const parsed = parse(text) as { parts?: readonly { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parsed.parts!;
  const rung = detectWithCountFold(clauses, clauses.map(compileClause));

  if (rung === null) {
    return false;
  }

  const g = build();

  expect(rung(g, {})).toBeNull();

  return rung(g, {}) !== null;
};

const N = 30;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < i % 5; j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 3 ? `v${i}` : `v${(i * 7 + j * 4 + 1) % (N - 3)}`)!,
        labels: [j === 2 ? 'F' : 'E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

/** [MATCH pattern, the rest, does the fold answer] — the oracle inserts `WHERE a IS NOT NULL` between them. */
const CASES: [string, string, boolean][] = [
  ['MATCH (a:P)-[:E]->(z)', 'WITH a, count(z) AS d WHERE d > 1 RETURN count(a) AS c', true],
  ['MATCH (a:P)-[:E]->(z)', 'WITH a, count(z) AS d RETURN sum(d) AS c', true],
  ['MATCH (a)-[:E]->(z:Q)', 'WITH z, count(a) AS d WHERE d >= 2 RETURN count(z) AS c', true],
  ['MATCH (a)-[:E]->(z:Q)', 'WITH z, count(a) AS d RETURN max(d) AS c', true],
  [
    'MATCH (a:P)-[:E]->(b)-[:E]->(z)',
    'WITH a, count(b) AS d WHERE d > 3 RETURN count(a) AS c',
    true,
  ],
  ['MATCH (a:P)-[:E]->(b)-[:F]->(z)', 'WITH a, count(z) AS d RETURN avg(d) AS c', true],
  [
    'MATCH (a:P)-[:E]->(z)',
    'WITH a, count(DISTINCT z) AS d WHERE d > 1 RETURN count(a) AS c',
    false,
  ],
  [
    'MATCH (a:P)-[:E]->(z)',
    'WITH a, count(z) AS d WHERE d > 1 RETURN count(DISTINCT a) AS c',
    false,
  ],
];

describe('WITH count(<node>) as count(*) in the with-count fold (item 3140)', () => {
  const g = build();

  for (const [match, rest, answers] of CASES) {
    test(`${match} ${rest}`, () => {
      expect(foldAnswers(`${match} ${rest}`)).toBe(answers);
      expect(query(g, `${match} ${rest}`)).toEqual(
        query(g, `${match} WHERE a IS NOT NULL ${rest}`),
      );
    });
  }
});
