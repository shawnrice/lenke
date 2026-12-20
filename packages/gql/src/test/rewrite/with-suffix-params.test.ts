import { describe, expect, test } from 'bun:test';

/**
 * Item 3604: `MATCH … WITH <global aggregates> [WHERE …] MATCH … WHERE <reads the columns> RETURN …` runs its suffix
 * on the fast paths with the ONE `WITH` row's columns as internal parameters (`withSuffixOf` / `withSuffixRows`).
 * ORACLE: see `oracleOf` (the prefix's values substituted into the suffix as literals). Rows compared as a multiset.
 * The fixture has missing keys, a stored null, and an empty label (`Z`), so an aggregate over nothing (`avg` -> null,
 * `count` -> 0) reaches the suffix too.
 */
import { Graph } from '@lenke/core';

import { withSuffixRunsForTest } from '../../executor/clauses.js';
import { query } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 80; i += 1) {
  const properties: Record<string, unknown> = { n: i };

  if (i % 7 !== 0) {
    properties.k = i % 5;
  } else if (i % 14 === 0) {
    properties.k = null;
  }

  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
}

const rows = (text: string): string => {
  try {
    return JSON.stringify([...query(g, text)].map((r) => JSON.stringify(r)).sort());
  } catch (error) {
    return `raised ${(error as Error).message}`;
  }
};

/**
 * The ORACLE, sharing nothing with the route: run the prefix on its own (`MATCH … WITH … [WHERE …] RETURN <columns>`)
 * and substitute its one row's values into the suffix as LITERALS. A prefix row rejected by the `WITH … WHERE` gives the
 * suffix zero bindings, which is the suffix with `WHERE false`. (An inserted `WITH x` is NOT an oracle: a rewrite pass
 * folds it away and the query takes the same route; the first draft of this test compared the route with itself.)
 */
const oracleOf = (text: string): string | undefined => {
  const at = text.indexOf(' MATCH (x');
  const head = text.slice(0, at);
  const tail = text.slice(at + 1);
  const names = [...head.matchAll(/ AS (\w+)/gu)].map((m) => m[1]);
  const prefix = [...query(g, `${head} RETURN ${names.join(', ')}`)] as Record<string, unknown>[];

  if (prefix.length > 1) {
    return undefined;
  }

  let out = tail;

  for (const name of names) {
    const value = prefix.length === 0 ? null : prefix[0][name];

    out = out.replaceAll(new RegExp(`\\b${name}\\b`, 'gu'), JSON.stringify(value) ?? 'null');
  }

  return prefix.length === 0 ? out.replace(' WHERE ', ' WHERE false AND ') : out;
};

const ROUTED = [
  'MATCH (n:P) WITH avg(n.n) AS m MATCH (x:Q) WHERE x.n > m RETURN count(*) AS c',
  'MATCH (n:P) WITH sum(n.n) AS s MATCH (x:Q) WHERE x.n * 100 > s RETURN count(*) AS c',
  'MATCH (n:P) WITH count(*) AS t MATCH (x:Q) WHERE x.n < t / 4 RETURN count(*) AS c',
  'MATCH (n:P) WITH min(n.n) AS lo, max(n.n) AS hi MATCH (x:Q) WHERE x.n > lo + 5 AND x.n < hi - 5 RETURN count(*) AS c',
  'MATCH (n:P) WITH avg(n.n) AS m MATCH (x:Q) WHERE x.n > m RETURN x.n AS v ORDER BY v LIMIT 4',
  'MATCH (n:P) WITH avg(n.n) AS m WHERE m > 10 MATCH (x:Q) WHERE x.n > m RETURN count(*) AS c',
  'MATCH (n:P) WITH collect(n.k) AS ks MATCH (x:Q) WHERE x.k IN ks RETURN count(*) AS c',
  'MATCH (n:Z) WITH avg(n.n) AS m MATCH (x:Q) WHERE x.n > m RETURN count(*) AS c',
  'MATCH (n:Z) WITH count(*) AS t MATCH (x:Q) WHERE x.n >= t RETURN count(*) AS c',
];

const DECLINED = [
  // The WITH row rejected by its WHERE: zero rows, the general loop answers.
  'MATCH (n:P) WITH avg(n.n) AS m WHERE m > 1000 MATCH (x:Q) WHERE x.n > m RETURN count(*) AS c',
  // A RETURN reading the column (it names an output column by it).
  'MATCH (n:P) WITH avg(n.n) AS m MATCH (x:Q) WHERE x.n > m RETURN m AS m2, count(*) AS c',
  // A pattern-level read.
  'MATCH (n:P) WITH max(n.k) AS m MATCH (x:Q {k: m}) WHERE x.n > 3 RETURN count(*) AS c',
  // A grouped WITH (not exactly one row).
  'MATCH (n:P) WITH n.k AS g, avg(n.n) AS m MATCH (x:Q) WHERE x.n > m RETURN count(*) AS c',
];

describe('a global-aggregate WITH feeds its suffix as parameters (item 3604)', () => {
  for (const text of ROUTED) {
    test(text, () => {
      const before = withSuffixRunsForTest();

      const got = rows(text);

      expect(withSuffixRunsForTest()).toBeGreaterThan(before);
      expect(got).toBe(rows(oracleOf(text)!));
    });
  }

  for (const text of DECLINED) {
    test(`declines: ${text}`, () => {
      const before = withSuffixRunsForTest();
      const got = rows(text);
      const oracle = oracleOf(text);

      expect(withSuffixRunsForTest()).toBe(before);

      // A grouped WITH has many rows: no literal substitution, the route assertion is the check.
      if (oracle !== undefined) {
        expect(got).toBe(rows(oracle));
      }
    });
  }

  test('not vacuous: the threshold changes the count', () => {
    expect(rows(ROUTED[0])).not.toBe(
      rows('MATCH (n:P) WITH avg(n.n) AS m MATCH (x:Q) WHERE x.n < m RETURN count(*) AS c'),
    );
  });
});
