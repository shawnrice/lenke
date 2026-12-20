/**
 * Item 3367: `foldPassThroughWithFilter` — a pass-through WITH's filter moves onto the preceding non-optional MATCH, so
 * `dropPassThroughWith` can remove the bare WITH. ORACLE: the same query with a computed item added to the WITH
 * (`abs(1) AS one`), which the pass refuses, so the WITH and its filter run as written.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { foldPassThroughWithFilter } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();
const N = 50;

for (let i = 0; i < N; i += 1) {
  const properties: Record<string, unknown> = { n: i, s: i % 4 === 0 ? i : `s${i}` };

  if (i % 6 !== 5) {
    properties.k = i % 5;
  }

  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let i = 0; i < N; i += 1) {
  for (const d of [1, 2]) {
    g.addEdge({
      id: `e${i}-${d}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + d * 11) % N}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

type Row = Record<string, unknown>;

const settle = (text: string): string[] | string => {
  try {
    return query(g, text)
      .map((r: Row) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b))))
      .sort();
  } catch (error) {
    return String(error);
  }
};

/** `{W}` is the WITH's projection: the pass's form, and the oracle's (one computed item more). */
const SHAPES = [
  'MATCH (a:Q) WITH {W} WHERE a.k < 3 MATCH (a)-[:E]->(b) RETURN sum(b.n) AS s',
  'MATCH (a:Q) WITH {W} WHERE a.k < 3 MATCH (a)-[:E]->(b) RETURN count(*) AS c',
  'MATCH (a:Q) WITH {W} WHERE a.k < 3 MATCH (a)-[:E]->(b) RETURN a.n AS x, b.n AS y',
  // An existing MATCH WHERE: the two become `existing AND moved`.
  'MATCH (a:P) WHERE a.n > 10 WITH {W} WHERE a.k = 2 MATCH (a)-[:E]->(b) RETURN count(*) AS c',
  // Two variables carried, a filter reading both.
  'MATCH (a:Q)-[:E]->(b) WITH {W2} WHERE a.k <> b.k MATCH (b)-[:E]->(c) RETURN count(*) AS c',
  // The filter is the last word before the RETURN (item 3209's shape).
  'MATCH (a:Q)-[:E]->(b) WITH {W2} WHERE b.k IS NULL RETURN count(*) AS c',
  // EVALUATION ORDER: the moved filter would RAISE on the rows the MATCH's own WHERE removes (a non-string `s`).
  "MATCH (a:P) WHERE a.n % 4 <> 0 WITH {W} WHERE a.s STARTS WITH 's' MATCH (a)-[:E]->(b) RETURN count(*) AS c",
];

const fill = (shape: string, oracle: boolean): string =>
  shape
    .replace('{W}', oracle ? 'a, abs(1) AS one' : 'a')
    .replace('{W2}', oracle ? 'a, b, abs(1) AS one' : 'a, b');

describe('a pass-through WITH filter moves onto the preceding MATCH (item 3367)', () => {
  for (const shape of SHAPES) {
    test(fill(shape, false), () => {
      expect(settle(fill(shape, false))).toEqual(settle(fill(shape, true)));
    });
  }

  test('not vacuous: the filter filters, and the evaluation-order row would raise on its own', () => {
    const all = settle('MATCH (a:Q) MATCH (a)-[:E]->(b) RETURN count(*) AS c');
    const some = settle(fill(SHAPES[1], false));

    expect(some).not.toEqual(all);
    expect(
      String(settle("MATCH (a:P) WITH a WHERE a.s STARTS WITH 's' RETURN count(*) AS c")),
    ).toContain('Error');
  });

  test('the pass folds the filter and refuses OPTIONAL, a narrowing WITH, DISTINCT, a page, an alias, a foreign variable', () => {
    const clausesOf = (q: string) =>
      (parse(q) as never as { parts: readonly { clauses: readonly unknown[] }[] }).parts[0].clauses;
    const folds = (q: string): boolean => {
      const before = clausesOf(q) as never;

      return foldPassThroughWithFilter(before) !== before;
    };

    expect(folds('MATCH (a:Q) WITH a WHERE a.k < 3 MATCH (a)-[:E]->(b) RETURN count(*) AS c')).toBe(
      true,
    );

    for (const q of [
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) WITH a, b WHERE b.k < 3 MATCH (b)-[:E]->(c) RETURN count(*) AS c',
      'MATCH (a:Q)-[:E]->(b) WITH a WHERE a.k < 3 MATCH (a)-[:E]->(c) RETURN count(*) AS c',
      'MATCH (a:Q) WITH DISTINCT a WHERE a.k < 3 MATCH (a)-[:E]->(b) RETURN count(*) AS c',
      'MATCH (a:Q) WITH a ORDER BY a.n LIMIT 5 WHERE a.k < 3 MATCH (a)-[:E]->(b) RETURN count(*) AS c',
      'MATCH (a:Q) WITH a AS z WHERE z.k < 3 MATCH (z)-[:E]->(b) RETURN count(*) AS c',
      'MATCH (a:Q) WITH a, abs(1) AS one WHERE a.k < 3 MATCH (a)-[:E]->(b) RETURN count(*) AS c',
    ]) {
      let result: boolean | string;

      try {
        result = folds(q);
      } catch (error) {
        result = `parse: ${String(error).slice(0, 40)}`;
      }

      expect(`${q} ${result}`).not.toBe(`${q} true`);
    }
  });
});
