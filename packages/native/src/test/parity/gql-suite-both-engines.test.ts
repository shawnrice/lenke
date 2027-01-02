// Every query the TypeScript engine's own test suite parses, run in both engines (item 3779).
//
// That suite has 12,000 tests and none of them loads the native engine, and the fuzzer makes only the queries it was
// taught. So the native engine refused 1,265 queries that TypeScript answered, and nothing said so. This runs that suite
// with a hook that records each query (`tools/capture-gql-queries.ts`), so it covers what is added there by itself.
//
// Both engines start from the same small graph. They must both answer, with the same rows, and leave the same graph, or
// both refuse. `KNOWN` has the exceptions, each with its reason; one that no longer happens fails the test too.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NATIVE_LIB, nativeReady } from '../../conformance-harness.js';
import { TRANSACTION, comparer } from './both-engines.js';

if (!nativeReady) {
  console.warn(`[gql suite, both engines] skipping: ${NATIVE_LIB} not found`);
}

const suite = nativeReady ? describe : describe.skip;

type Known = { why: string; query?: RegExp; error?: RegExp };

const KNOWN: readonly Known[] = [
  // TypeScript answers what it should refuse.
  {
    why: 'after grouping, a value that is not a key has no one answer; TypeScript gives that of some row',
    error: /after grouping, an expression can only read the group keys/,
  },
  {
    why: 'the same, for the ORDER BY of a DISTINCT list',
    error: /ORDER BY after DISTINCT can only read what the list returns/,
  },
  {
    why: 'an aggregate in the ORDER BY of a list that has none and is not grouped',
    error: /an aggregate in ORDER BY needs one in the list/,
  },
  { why: 'an aggregate in FILTER, which has no groups', query: /FILTER count\(\*\)/ },
  { why: 'CALL (m), where nothing binds m', error: /CALL scope variable `m` is not bound/ },
  { why: 'max() of nodes, which have no order', error: /over graph elements is not supported/ },
  { why: 'nodes() of a node', error: /nodes\(\) takes a path variable/ },
  // Native answers what TypeScript has not built.
  {
    why: 'selectors over more kinds of pattern',
    error: /(?:SHORTEST|ANY \/ SHORTEST k) currently support/,
  },
  { why: 'a path over fixed and repeated hops', error: /a named path variable currently supports/ },
  { why: 'a parameter in SKIP', error: /after SKIP\/OFFSET, got 'n'/ },
  { why: 'a limit of TypeScript on range()', error: /range\(\) would materialize more than/ },
  // Neither is wrong.
  {
    why: 'an empty name in an INSERT that has no row: native refuses the text, TypeScript the write',
    query: /y\.k IS NULL INSERT \(x\)-\[:``\]/,
  },
  {
    why: 'an error in the ORDER BY of rows that SKIP drops anyway, which only one engine computes',
    query: /ORDER BY a\.n \+ a\.m SKIP 3/,
  },
  // Open.
  {
    why: 'set operators over sides with different columns: the owner has yet to decide (CLOSED.md)',
    query: /RETURN n\.k AS a(?:, n\.s AS b)? (?:UNION|EXCEPT|INTERSECT)/,
  },
];

suite('the queries of the TypeScript suite, in both engines', () => {
  let folder = '';
  let queries: string[] = [];

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'lenke-queries-'));
    const file = join(folder, 'queries.jsonl');
    const at = (path: string): string => new URL(path, import.meta.url).pathname;
    // A test that fails there is reported there; what it parsed still counts here.
    Bun.spawnSync(['bun', 'test', '--preload', at('../../../tools/capture-gql-queries.ts')], {
      cwd: at('../../../../gql'),
      env: { ...process.env, LENKE_CAPTURE_QUERIES: file },
      stdout: 'ignore',
      stderr: 'ignore',
    });

    queries = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string)
      .filter((q) => !TRANSACTION.test(q));
  }, 120_000);

  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  test('both answer the same, or both refuse', () => {
    // It recorded 34,529 when this was written.
    expect(queries.length).toBeGreaterThan(25_000);

    const { compare, free } = comparer();
    const met = new Set<Known>();
    const problems: string[] = [];

    for (const q of queries) {
      const found = compare(q);

      if (found === undefined) {
        continue;
      }

      const known = KNOWN.find(
        (k) => (k.query?.test(q) ?? true) && (k.error?.test(found.error) ?? true),
      );

      if (known === undefined) {
        problems.push(`${q}\n  ${found.what}`);
      } else {
        met.add(known);
      }
    }

    free();
    expect(problems.slice(0, 20)).toEqual([]);
    expect(KNOWN.filter((k) => !met.has(k)).map((k) => k.why)).toEqual([]);
  }, 300_000);
});
