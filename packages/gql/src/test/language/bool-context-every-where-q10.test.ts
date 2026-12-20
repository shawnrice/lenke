import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

/**
 * Owner ruling Q10 (item 3713), the TS half: a statically non-boolean predicate raises
 * `E_INVALID_VALUE` at plan time in EVERY WHERE position, inline as well as clause-level, so it
 * raises over an empty match too. The cross-engine twin is `native/src/bool-context-every-where-q10`.
 */
const g = new Graph();
const a = g.addVertex({ id: 'a', labels: ['T'], properties: { n: 1, s: 'x' } });
const b = g.addVertex({ id: 'b', labels: ['T'], properties: { n: 2 } });

g.addEdge({ id: 'e', from: a, to: b, labels: ['E'], properties: { w: 1 } });

const code = (q: string): string | undefined => {
  try {
    query(g, q);

    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

describe('every WHERE position is checked', () => {
  for (const q of [
    'MATCH (n:T WHERE 1) RETURN n.n AS x',
    'MATCH (n:Nope WHERE 1) RETURN n.n AS x',
    'MATCH (n:T WHERE n.n - 1) RETURN n.n AS x',
    "MATCH (x:T)-[e:E WHERE 'x']->(y) RETURN count(*) AS c",
    'MATCH (x:T)-[:E]->(y:T WHERE [1]) RETURN count(*) AS c',
    'MATCH (x:T)-[:E]->{1,2}(y:T WHERE 2) RETURN count(*) AS c',
    'MATCH (x:T) ((p)-[e:E]->(q) WHERE 3){1,2} (y) RETURN count(*) AS c',
    'MATCH (x:T) (((p)-[e:E]->(q)){1,1} WHERE 3){1,2} (y) RETURN count(*) AS c',
    'MATCH (x:T) RETURN COUNT { MATCH (x)-[:E]->(y WHERE 1) } AS c',
    'MATCH (x:T) RETURN EXISTS { MATCH (x)-[:E]->(y) WHERE 1 } AS c',
    'MATCH (x:T) RETURN VALUE { MATCH (y:T) WHERE 1 RETURN count(*) } AS v',
    'SELECT count(*) AS c FROM MATCH (n:T) HAVING 1',
    'SELECT n.n AS k FROM MATCH (n:T) GROUP BY n.n HAVING 1',
    'MATCH ((x:T)-[:E]->(y) WHERE 1) RETURN count(*) AS c',
  ]) {
    test(q, () => {
      expect(code(q)).toBe('E_INVALID_VALUE');
    });

    // Over an EMPTY match nothing is evaluated per row, so only the STATIC check can raise. This
    // is the form that tells the two apart: every TS-side mutant of a single site survived the
    // populated form above.
    const empty = q.replaceAll(':T', ':Nope');

    test(`empty: ${empty}`, () => {
      expect(code(empty)).toBe('E_INVALID_VALUE');
    });
  }

  test('an _ON_UPDATE SET … WHERE is checked too, before anything is written', () => {
    const m = new Graph();

    m.createUniqueConstraint('Acct', 'email');
    query(m, "INSERT (:Acct {email: 'a', name: 'old'})");

    let raised: string | undefined;

    try {
      query(m, "_MERGE (u:Acct {email: 'a'}) _ON_UPDATE SET u.name = 'new' WHERE 1");
    } catch (error) {
      raised = (error as { code?: string }).code;
    }

    expect(raised).toBe('E_INVALID_VALUE');
    expect(query(m, 'MATCH (u:Acct) RETURN u.name AS n')).toStrictEqual([{ n: 'old' }]);

    // The CREATE path never evaluates the update WHERE, so only the static check can raise here.
    raised = undefined;

    try {
      query(m, "_MERGE (u:Acct {email: 'b'}) _ON_UPDATE SET u.name = 'new' WHERE 1");
    } catch (error) {
      raised = (error as { code?: string }).code;
    }

    expect(raised).toBe('E_INVALID_VALUE');
    expect(query(m, 'MATCH (u:Acct) RETURN count(*) AS c')).toStrictEqual([{ c: 1 }]);
  });

  test('a dynamic or boolean inline WHERE answers', () => {
    expect(query(g, 'MATCH (n:T WHERE n.n > 1) RETURN n.n AS x')).toStrictEqual([{ x: 2 }]);
    expect(query(g, 'MATCH (n:T WHERE CAST(n.n AS BOOLEAN)) RETURN count(*) AS c')).toStrictEqual([
      { c: 2 },
    ]);
    expect(query(g, 'MATCH (x:T)-[:E]->(y {n: x.n + 1}) RETURN y.n AS n')).toStrictEqual([
      { n: 2 },
    ]);
  });
});
