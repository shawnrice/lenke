// A pattern whose start is bound already, in every place a subquery or a second MATCH can stand (item 3779). A condition
// written on that start again, as in `EXISTS { (a:Admin)-[:E]->() }`, was dropped by the TypeScript engine's fast paths,
// and so was a hop back to the start itself. The full grid has 53,856 queries; this runs an even share of it.
import { describe, expect, test } from 'bun:test';

import { NATIVE_LIB, nativeReady } from '../../conformance-harness.js';
import { comparer, rowsIn } from './both-engines.js';

if (!nativeReady) {
  console.warn(`[bound start] skipping: ${NATIVE_LIB} not found`);
}

const suite = nativeReady ? describe : describe.skip;

const HEADS = ['MATCH (a)', 'MATCH (a:P)', 'MATCH (a:P) WITH a', 'MATCH (c)-[:KNOWS]->(a)'];
const STARTS = [
  'a',
  'a:A',
  'a:Nope',
  'a {k: 1}',
  'a WHERE a.n > 1',
  'a:P {n: 2}',
  'a:!A',
  'a {n: a.k}',
];
const RELS = [
  '-[:E]->',
  '<-[:E]-',
  '-[:E]-',
  '-[]->',
  '-[:E|R]->',
  '-[:E|E]->',
  '-[:!E]->',
  '-[:E]->{1,2}',
  '-[:E {w: 1}]->',
  '-[e:E WHERE e.w > 1]->',
  '-[:E]->(:P)-[:E]->',
  '-[:E]->()<-[:R]-',
];
const ENDS = [
  '()',
  '(z)',
  '(z:P)',
  '(z:B)',
  '(z {k: 1})',
  '(z WHERE z.n > a.n)',
  '(z {k: a.k})',
  '(a)',
  '(z:Post)',
];
const USES: readonly ((body: string) => string)[] = [
  (b) => `WHERE EXISTS { ${b} } RETURN a.id AS x`,
  (b) => `WHERE NOT EXISTS { MATCH ${b} } RETURN a.id AS x`,
  (b) => `WHERE EXISTS { ${b} } RETURN count(*) AS x`,
  (b) => `WHERE EXISTS { ${b} } RETURN a.k AS x, count(*) AS c`,
  (b) => `WHERE COUNT { ${b} } > 1 RETURN a.id AS x`,
  (b) => `WHERE COUNT { ${b} } = 0 RETURN count(*) AS x`,
  (b) => `RETURN a.id AS x, COUNT { ${b} } AS c`,
  (b) => `RETURN sum(COUNT { ${b} }) AS c`,
  (b) => `RETURN a.k AS x, sum(COUNT { ${b} }) AS c`,
  (b) => `RETURN a.id AS x, VALUE { MATCH ${b} RETURN count(*) } AS c`,
  (b) => `RETURN a.id AS x, VALUE { MATCH ${b} RETURN max(a.n) } AS c`,
  (b) => `OPTIONAL MATCH ${b} RETURN a.id AS x, count(*) AS c`,
  (b) => `OPTIONAL MATCH ${b} RETURN count(*) AS c`,
  (b) => `OPTIONAL MATCH ${b} WITH a, count(*) AS c WHERE c > 1 RETURN a.id AS x, c`,
  (b) => `MATCH ${b} RETURN a.id AS x, count(*) AS c`,
  (b) => `MATCH ${b} RETURN count(*) AS c`,
  (b) => `CALL (a) { MATCH ${b} RETURN count(*) AS c } RETURN a.id AS x, c`,
];

const grid = function* (): Generator<string> {
  for (const use of USES) {
    for (const start of STARTS) {
      for (const rel of RELS) {
        for (const end of ENDS) {
          for (const head of HEADS) {
            yield `${head} ${use(`(${start})${rel}${end}`)}`;
          }
        }
      }
    }
  }
};

/** Not a multiple of any of the list lengths, so that every value of every list is met. */
const STEP = 7;

suite('a bound start, in both engines', () => {
  test('the same rows', () => {
    const { compare, free } = comparer();
    const differ: string[] = [];
    let i = 0;

    for (const q of grid()) {
      i += 1;
      const found = i % STEP === 0 ? compare(q) : undefined;

      if (found !== undefined) {
        differ.push(`${q}\n  ${found.what}`);
      }
    }

    free();
    expect(i).toBe(HEADS.length * USES.length * STARTS.length * RELS.length * ENDS.length);
    expect(differ.slice(0, 10)).toEqual([]);
  }, 60_000);

  for (const [q, rows] of Object.entries({
    'MATCH (a) WHERE EXISTS { (a:A)-[:E]->() } RETURN a.id AS x': [{ x: 1 }],
    'MATCH (a:P) RETURN sum(COUNT { (a:A)-[:E]->() }) AS x': [{ x: 1 }],
    'MATCH (a:P) RETURN sum(COUNT { (a)-[:E]->(a) }) AS x': [{ x: 0 }],
    'MATCH (a:A) RETURN COUNT { (a)-[:E|E]->() } AS x': [{ x: 1 }],
  })) {
    test(q, () => {
      expect(rowsIn([q])).toEqual({ ts: rows, native: rows });
    });
  }
});
