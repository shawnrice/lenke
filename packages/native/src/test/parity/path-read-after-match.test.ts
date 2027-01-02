// A condition on a named path, `p = (a)-[:E]->(b)`, in a query that goes on matching after it, under every kind of
// `RETURN`. The native engine's routes for counts and sums ran the part with the path in it without recording the walk, so
// the path was null there and they gave 0 or null (item 3779).
import { describe, expect, test } from 'bun:test';

import { NATIVE_LIB, nativeReady } from '../../conformance-harness.js';
import { comparer, rowsIn } from './both-engines.js';

if (!nativeReady) {
  console.warn(`[path read after match] skipping: ${NATIVE_LIB} not found`);
}

const suite = nativeReady ? describe : describe.skip;

const PATHS = [
  ['(a)-[:E]->(b)', 'path_length(p) = 1'],
  ['(b:P)', 'path_length(p) < 1'],
  ['(a)-[:E]->{1,2}(b)', 'path_length(p) = 2'],
] as const;

const NEXT = [
  '(c)',
  '(c:B)',
  '(b)-[:E]->(c)',
  '(b)-[:E]->{1,2}(c)',
  '(b)((x)-[:R]->(y)){1,2}(c)',
  '(b)(((x)-[:R]->(y)){1,2}){1,2}(c)',
  '(b)-[:E]->(c)-[:R]-(d)',
  '(c)-[:R]->(b)',
];

const RETURNS = [
  'count(*) AS x',
  'count(DISTINCT c.n) AS x',
  'count(c.n) AS x',
  'sum(c.n) AS x',
  'max(c.n) AS x',
  'avg(DISTINCT c.n) AS x',
  'c.n AS x, count(*) AS y',
  'DISTINCT c.n AS x',
  'EXISTS { (c)-[:E]->() } AS x',
  'c.n AS x ORDER BY x DESC LIMIT 2',
  'c AS x',
  '{x: c.n} AS x',
];

const QUERIES = PATHS.flatMap(([path, where]) =>
  NEXT.flatMap((next) =>
    [',', ' MATCH'].flatMap((join) =>
      RETURNS.map((ret) => `MATCH p = ${path}${join} ${next} WHERE ${where} RETURN ${ret}`),
    ),
  ),
);

suite('a path read after further matching, in both engines', () => {
  test('the same rows', () => {
    const { compare, free } = comparer();
    const differ = QUERIES.flatMap((q) => {
      const found = compare(q);

      return found === undefined ? [] : [`${q}\n  ${found.what}`];
    });

    free();
    expect(differ.slice(0, 10)).toEqual([]);
  }, 60_000);

  for (const [q, x] of Object.entries({
    'MATCH p = (:Post), () WHERE path_length(p) < 1 RETURN count(*) AS x': 4,
    'MATCH p = (a)-[:E]->(b) MATCH (c) WHERE path_length(p) = 1 RETURN count(*) AS x': 12,
    'MATCH p = (a)-[:E]->(b), (b)-[:E]->{1,2}(c) WHERE path_length(p) = 1 RETURN sum(c.n) AS x': 11,
  })) {
    test(q, () => {
      expect(rowsIn([q])).toEqual({ ts: [{ x }], native: [{ x }] });
    });
  }
});
