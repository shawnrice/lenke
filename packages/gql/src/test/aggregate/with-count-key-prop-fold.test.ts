import { describe, expect, test } from 'bun:test';

/**
 * Item 3440: item 3116's `WITH <end>, count(*) AS d [WHERE <test of d>] RETURN …` also folds an aggregate over a
 * PROPERTY of the `WITH` key (`sum(z.n)`), one read per surviving key vertex. ORACLE: the same text with `WHERE a IS
 * NOT NULL` on the MATCH, which the fold's `chainShapeOf` refuses. Compared by OUTCOME, so a raise must be handed back:
 * the second fixture holds a STRING `n`, which `sum` / `avg` reject on the general path. Values are absent, null,
 * integers and quarter-steps (exact in any order).
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectWithCountFold } from '../../executor/aggregate/with-count-fold.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const N = 30;

const build = (withString: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = { f: i / 4 };

    if (i % 7 !== 3) {
      properties.n = i % 5 === 1 ? null : (i * 11) % 17;
    }

    if (withString && i === 13) {
      properties.n = 'x';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < (i % 5) + 1; j += 1) {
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

/** Does the fold itself ANSWER on a fresh graph (second ask; the first declines by policy)? */
const foldAnswers = (text: string, withString: boolean): boolean => {
  const parsed = parse(text) as { parts?: readonly { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parsed.parts!;
  const rung = detectWithCountFold(clauses, clauses.map(compileClause));

  if (rung === null) {
    return false;
  }

  const g = build(withString);

  rung(g, {});

  return rung(g, {}) !== null;
};

const outcome = (g: Graph, text: string): unknown => {
  try {
    return query(g, text);
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

/** [MATCH, rest, does the fold answer on the plain fixture] */
const CASES: [string, string, boolean][] = [
  ['MATCH (a:P)-[:E]->(z)', 'WITH z, count(*) AS d WHERE d > 1 RETURN sum(z.n) AS s', true],
  ['MATCH (a:P)-[:E]->(z)', 'WITH a, count(*) AS d WHERE d >= 2 RETURN avg(a.n) AS s', true],
  ['MATCH (a:P)-[:E]->(z:Q)', 'WITH z, count(*) AS d RETURN min(z.n) AS s', true],
  ['MATCH (a)-[:E]->(b)-[:E]->(z)', 'WITH z, count(*) AS d WHERE d > 2 RETURN max(z.n) AS s', true],
  ['MATCH (a:Q)-[:E]->(z)', 'WITH a, count(*) AS d RETURN count(a.n) AS s', true],
  ['MATCH (a:P)-[:F]->(z)', 'WITH z, count(*) AS d WHERE d >= 1 RETURN sum(z.f) AS s', true],
  ['MATCH (a:P)-[:E]->(z)', 'WITH z, count(*) AS d WHERE d > 1 RETURN avg(z.f) AS s', true],
  // Empty: no group passes, so the non-count fold declines and the general path gives its own answer.
  ['MATCH (a:P)-[:E]->(z)', 'WITH z, count(*) AS d WHERE d > 1000 RETURN sum(z.n) AS s', false],
  ['MATCH (a:P)-[:E]->(z)', 'WITH z, count(*) AS d WHERE d > 1000 RETURN count(z.n) AS s', true],
  // Not the key's property: declines.
  ['MATCH (a:P)-[:E]->(z)', 'WITH z, count(*) AS d RETURN sum(a.n) AS s', false],
];

describe('an aggregate over the WITH key property (item 3440)', () => {
  for (const withString of [false, true]) {
    const g = build(withString);

    for (const [match, rest, answers] of CASES) {
      const text = `${match} ${rest}`;

      test(`${withString ? '[string n] ' : ''}${text}`, () => {
        if (!withString) {
          expect(foldAnswers(text, false)).toBe(answers);
        }

        const want = outcome(g, `${match} WHERE a IS NOT NULL ${rest}`);

        expect(outcome(g, text)).toEqual(want);
      });
    }
  }

  test('not vacuous: the string fixture raises on sum, and the filtered sum differs from the unfiltered', () => {
    const g = build(true);

    expect(
      String(outcome(g, 'MATCH (a:P)-[:E]->(z) WITH z, count(*) AS d RETURN sum(z.n) AS s')),
    ).toStartWith('raised');

    const plain = build(false);
    const one = (text: string): unknown => Object.values(query(plain, text)[0])[0];

    expect(
      one('MATCH (a:P)-[:E]->(z) WITH z, count(*) AS d WHERE d > 1 RETURN sum(z.n) AS s'),
    ).not.toBe(one('MATCH (a:P)-[:E]->(z) WITH z, count(*) AS d RETURN sum(z.n) AS s'));
  });
});
