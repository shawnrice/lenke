import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

/*
 * Item 3047: item 2977's `withPrefix` now takes a DISTINCT `WITH` of PROPERTY reads. Its rows are the rows of
 * `MATCH … RETURN DISTINCT <the same items>`, which a DISTINCT rung answers; the clauses after the `WITH` then read
 * those rows. `MATCH (a:P) WITH DISTINCT a.k AS k RETURN count(*)` was 122 ms against `RETURN DISTINCT a.k`'s 3, and
 * 1346 ms against 28 over one hop, at 200,000 nodes.
 *
 * THE ORACLE adds a LITERAL item (`abs(1) AS one`): not a property read, so `withPrefix` declines and the general path
 * answers, with the same distinct tuples (one constant column more) and so the same row count. The fixture's `k`
 * values are chosen to split every equivalence the DISTINCT must keep: `1` and `'1'`, `0` and `-0` (one value), `NaN`,
 * a boolean, two EQUAL lists, an absent key and a stored-absent one.
 */
const fixture = (): Graph => {
  const g = new Graph();
  const ks: unknown[] = [
    1,
    '1',
    1,
    0,
    -0,
    Number.NaN,
    Number.NaN,
    true,
    [1, 2],
    [1, 2],
    'x',
    undefined,
    2,
  ];

  ks.forEach((k, i) => {
    g.addVertex({
      id: `v${String(i)}`,
      labels: i % 4 === 3 ? ['P', 'Q'] : ['P'],
      properties: k === undefined ? { n: i } : { k, n: i },
    });
  });

  for (let i = 0; i < ks.length; i += 1) {
    for (const j of [(i * 5 + 1) % ks.length, (i * 3 + 2) % ks.length]) {
      g.addEdge({
        id: `e${String(i)}-${String(j)}`,
        from: g.getVertexById(`v${String(i)}`)!,
        to: g.getVertexById(`v${String(j)}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const prefixed = (text: string): boolean => {
  const q = parse(text) as never as { parts: readonly never[] };

  return (compileLinear(q.parts[0]) as unknown as { withPrefix: unknown }).withPrefix !== null;
};

const bag = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r, (_k, v: unknown) => (Number.isNaN(v) ? 'NaN' : v))).sort();

describe('a DISTINCT WITH of property reads rides the RETURN DISTINCT prefix (item 3047)', () => {
  const g = fixture();
  const shapes: [string, string][] = [
    ['MATCH (a:P) WITH DISTINCT a.k AS k', 'RETURN count(*) AS c'],
    ['MATCH (a:Q) WITH DISTINCT a.k AS k', 'RETURN count(*) AS c'],
    ['MATCH (a:P) WITH DISTINCT a.k AS k, a.n AS n', 'RETURN count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:P) WITH DISTINCT z.k AS k', 'RETURN count(*) AS c'],
    ['MATCH (a:P)-[:E]->(z:P) WITH DISTINCT a.k AS j, z.k AS k', 'RETURN count(*) AS c'],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P) WITH DISTINCT z.k AS k', 'RETURN count(*) AS c'],
    ['MATCH (a:P) WITH DISTINCT a.k AS k', 'RETURN k'],
    ['MATCH (a:P) WITH DISTINCT a.k AS k WHERE k IS NOT NULL', 'RETURN count(*) AS c'],
    ['MATCH (a:P) WHERE a.n > 3 WITH DISTINCT a.k AS k', 'RETURN count(*) AS c'],
  ];

  for (const [head, tail] of shapes) {
    const text = `${head} ${tail}`;
    const oracle = text.replace(' AS k', ' AS k, abs(1) AS one');

    test(text, () => {
      expect(prefixed(text)).toBe(true);
      expect(prefixed(oracle)).toBe(false);
      expect(bag(query(g, text))).toStrictEqual(bag(query(g, oracle)));
    });
  }

  test('the counts are the DISTINCT values, NULL counted once, as WITH DISTINCT does', () => {
    // 1, '1', 0 (with -0), NaN, true, [1, 2], 'x', 2, and the one null: nine.
    expect(query(g, 'MATCH (a:P) WITH DISTINCT a.k AS k RETURN count(*) AS c')).toEqual([{ c: 9 }]);
    // count(DISTINCT) skips the null; item 3026's list spelling does not.
    expect(query(g, 'MATCH (a:P) RETURN count(DISTINCT a.k) AS c')).toEqual([{ c: 8 }]);
    expect(query(g, 'MATCH (a:P) RETURN count(DISTINCT [a.k]) AS c')).toEqual([{ c: 9 }]);
  });

  test('declines: a non-property item, an element item, an AGGREGATING distinct WITH', () => {
    for (const text of [
      // A DISTINCT that also aggregates is unmeasured here; it stays on the general path deliberately.
      'MATCH (a:P) WITH DISTINCT a.k AS k, count(*) AS n RETURN count(*) AS c',
      'MATCH (a:P) WITH DISTINCT a.n % 3 AS m RETURN count(*) AS c',
      'MATCH (a:P) WITH DISTINCT a RETURN count(*) AS c',
      'MATCH (a:P)-[:E]->(z) WITH DISTINCT z RETURN count(*) AS c',
    ]) {
      expect(prefixed(text)).toBe(false);
    }
  });
});
