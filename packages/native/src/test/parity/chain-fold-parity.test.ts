// TS-vs-native parity for the CHAIN FOLD FAMILY (items 2918-2936), which no fuzzer generates (item 2937).
//
// WHY THIS FILE EXISTS. Items 2918-2936 added or widened ten level-walk rungs in the TS engine: grouped and
// ungrouped folds keyed on the start, a middle or the far node, with DISTINCT, WHERE gates, ORDER BY and windows.
// Item 2935 then found a WRONG ANSWER that item 2926 had shipped — `RETURN sum(z.n) AS s, count(*) AS c` answered
// as a GROUP BY on `s` — while `bun run fuzz` stayed green throughout: no generator pairs a second aggregate with
// `count(*)` over a chain, or puts a key on a middle node, or gates a fold with a start conjunct. A green sweep
// over shapes nobody generates says nothing (`fuzzer-blind-to-one-column-group`).
//
// So the family gets an explicit MATRIX, enumerated rather than sampled: chain length x key position x aggregate
// set x WHERE gate x order / window. Native is the oracle the TS rungs must agree with, whatever rung answers.
// Rows compare as MULTISETS (row order is unspecified), floats to item 2401's precision contract (1e-9 relative),
// COLUMN order and ROW COUNT exactly. Every RETURN item is aliased: unaliased names are item 2919's open question.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { columnOrderOf, nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

// ---- the fixture: deterministic, branching, with every value a fold might treat differently ----

const NODES = 41;
const KS: unknown[] = [0, 1, 2, 3, '2', [1, 2], '[n1,n2,]', true, null];

const nodeLine = (i: number): string => {
  const properties: Record<string, unknown> = { n: (i * 13) % 17, f: ((i * 7) % 11) / 4 };
  const k = KS[i % KS.length];

  // 1 in 6 has no `k` at all (ABSENT), distinct from the stored null in KS.
  if (i % 6 !== 5) {
    properties.k = k;
  }

  if (i % 10 === 3) {
    properties.n = null;
  }

  return JSON.stringify({
    type: 'node',
    id: `v${i}`,
    labels: i % 4 === 0 ? ['P', 'Q'] : ['P'],
    properties,
  });
};

const edgeLines = (): string[] => {
  const out: string[] = [];

  for (let i = 0; i < NODES; i += 1) {
    // 5 and 11 are coprime with 41, so the targets spread (CLAUDE.md: count the distinct endpoints).
    for (const [m, c] of [
      [5, 3],
      [11, 7],
    ]) {
      out.push(
        JSON.stringify({
          type: 'edge',
          id: `e${i}-${m}`,
          labels: ['E'],
          from: `v${i}`,
          to: `v${(i * m + c) % NODES}`,
          // Item 2973's edge weight (no existing shape reads an edge): integers, a stored null on some.
          properties: { w: (i * m) % 13 === 4 ? null : ((i * m) % 5) - 1 },
        }),
      );
    }
  }

  return out;
};

const NDJSON = [...Array.from({ length: NODES }, (_, i) => nodeLine(i)), ...edgeLines()].join('\n');

// ---- the matrix ----

const CHAINS: [name: string, match: string, middles: string[]][] = [
  ['1 hop', 'MATCH (a:P)-[:E]->(z:P)', []],
  ['2 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', ['b']],
  ['3 hops', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P)', ['b', 'c']],
  ['3 hops, labelled middle', 'MATCH (a:P)-[:E]->(b:Q)-[:E]->(c:P)-[:E]->(z:P)', ['b', 'c']],
];

const keysFor = (middles: string[]): (string | undefined)[] => [
  undefined,
  'a.k',
  'z.k',
  'a.n % 3',
  'z.n % 4',
  ...middles.slice(0, 1).map((m) => `${m}.k`),
];

const AGGS = [
  'count(*) AS c',
  'sum(z.n) AS s',
  'sum(z.n) AS s, count(*) AS c',
  'count(z.k) AS ck, avg(z.f) AS m',
  'min(z.n) AS lo, max(z.f) AS hi',
  'count(DISTINCT z.k) AS d',
  'sum(DISTINCT z.n) AS sd, avg(DISTINCT z.f) AS ad',
  'max(a.n) AS m, count(*) AS c',
];

// `a <> z` / `a = z` since item 2972: the endpoint comparison the star count and the far fold read off closed walks.
const WHERES = [
  undefined,
  'a.n > 5',
  'z.n > 3',
  'a.n > 5 AND z.k IS NOT NULL',
  'z.f < 2',
  'a <> z',
  'a = z',
];

type Row = Record<string, unknown>;

/** Numbers to 9 significant digits (item 2401's contract), `-0` as `0`, so floats compare to precision. */
const canon = (rows: readonly Row[]): string[] =>
  rows
    .map((r) =>
      JSON.stringify(r, (_k, v: unknown) => {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          return v;
        }

        return v === 0 ? 0 : Number(v.toPrecision(9));
      }),
    )
    .sort();

const outcome = (run: () => unknown): { rows?: Row[]; error?: true } => {
  try {
    return { rows: run() as Row[] };
  } catch {
    return { error: true };
  }
};

const suite = nativeReady ? describe : describe.skip;

suite('chain fold family: TS vs native (item 2937)', () => {
  const nativeGraph = graphFromNdjson(nativeBackend(), NDJSON);
  const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

  test('the fixture branches: most vertices have an in-edge, and 3-hop chains are plentiful', () => {
    const [{ t }] = tsQuery(
      tsGraph,
      'MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT z) AS t',
    ) as Row[];
    const [{ c }] = tsQuery(
      tsGraph,
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) RETURN count(*) AS c',
    ) as Row[];

    expect(t).toBeGreaterThan(30);
    expect(c).toBeGreaterThan(200);
  });

  const queries: string[] = [];

  for (const [, match, middles] of CHAINS) {
    for (const key of keysFor(middles)) {
      for (const aggs of AGGS) {
        for (const where of WHERES) {
          const ret = key === undefined ? aggs : `${key} AS g, ${aggs}`;

          queries.push(`${match}${where === undefined ? '' : ` WHERE ${where}`} RETURN ${ret}`);
        }
      }

      // Ordered and windowed forms, once per key: sorted on the key (unique per group) so the page is total.
      if (key !== undefined) {
        queries.push(`${match} RETURN ${key} AS g, sum(z.n) AS s ORDER BY g`);
        queries.push(
          `${match} RETURN ${key} AS g, count(*) AS c, max(z.n) AS m ORDER BY g DESC LIMIT 3`,
        );
        queries.push(
          `${match} WHERE z.n > 2 RETURN ${key} AS g, sum(z.n) AS s ORDER BY g SKIP 1 LIMIT 2`,
        );
      }
    }

    // Projection pages over the far node (item 2920 / 2922), sorted on every output column.
    queries.push(`${match} RETURN z.n AS n ORDER BY n DESC LIMIT 6`);
    queries.push(`${match} WHERE a.n > 4 RETURN z.n AS n ORDER BY n LIMIT 9`);
  }

  // Item 3018: a chain count whose WHERE reads only the last hop.
  queries.push(
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE b.k <> z.k RETURN count(*) AS c',
    'MATCH (a)-[:E]->(b)<-[:E]-(z:Q) WHERE z.f > b.f RETURN count(*) AS c',
    'MATCH (a:Q)-[:E]->(b)-[:E]->(c)-[:E]->(z) WHERE c.k = z.k RETURN count(*) AS c',
  );

  // Item 3017: distinct middle vertices per far-key group.
  queries.push(
    'MATCH (a:P)-[:E]->(b)-[:E]->(z) RETURN z.k AS k, count(DISTINCT b) AS d',
    'MATCH (a:Q)<-[:E]-(b)-[:E]->(z:P) RETURN count(DISTINCT b) AS d, z.f AS k',
  );

  // Item 3014: a one-hop edge-property aggregate grouped by an end.
  queries.push(
    'MATCH (a:P)-[r:E]->(b:P) RETURN a.k AS k, count(r.w) AS s',
    'MATCH (a)-[r:E]->(b:Q) RETURN max(r.w) AS s, b.k AS k',
    'MATCH (a:Q)<-[r:E]-(b) RETURN a.f AS k, min(r.w) AS s',
  );

  // Item 3013: a two-hop count WHERE start key = far key.
  queries.push(
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE a.k = z.k RETURN count(*) AS c',
    'MATCH (a)-[:E]->(b)<-[:E]-(z:Q) WHERE z.f = a.f RETURN count(*) AS c',
    'MATCH (a:Q)<-[:E]-(b)-[:E]->(z) WHERE a.k = z.n % 4 RETURN count(*) AS c',
  );

  // Item 3012: several far-node aggregates in one RETURN.
  queries.push(
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN min(z.n) AS lo, max(z.n) AS hi, avg(z.n) AS m',
    'MATCH (a:Q)<-[:E]-(b)-[:E]->(z) WHERE z.k = 1 RETURN count(z.f) AS c, sum(z.f) AS s',
    'MATCH (a)-[:E]->(b)-[:E]->(z) WHERE a <> z RETURN sum(DISTINCT z.k) AS s, count(DISTINCT z.n) AS d',
  );

  // Item 3009: a depth-3 quantified hop grouped by the far node (trail and walk).
  for (const mode of ['', 'WALK ']) {
    queries.push(
      `MATCH ${mode}(a:Q)-[:E]->{1,3}(z:P) RETURN z.k AS g, count(*) AS c`,
      `MATCH ${mode}(a)<-[:E]-{3}(z) RETURN count(*) AS c, z.f AS g`,
    );
  }

  // Item 3007: a count grouped by a start key and a far key.
  for (const chain of [
    'MATCH (a:P)-[:E]->(z:P)',
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)<-[:E]-(b)-[:E]->(z)',
  ]) {
    queries.push(
      `${chain} RETURN a.k AS x, z.k AS y, count(*) AS c`,
      `${chain} RETURN count(*) AS c, z.n AS y, a.f AS x`,
    );
  }

  // Item 3003: distinct (start key, far key) value pairs.
  for (const chain of ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'MATCH (a:Q)<-[:E]-(b)-[:E]->(z)']) {
    for (const pair of ['a.k AS x, z.k AS y', 'z.n AS y, a.f AS x', 'a.n % 3 AS x, z.k AS y']) {
      queries.push(`${chain} WITH DISTINCT ${pair} RETURN count(*) AS c`);
    }
  }

  // Item 2998: one aggregate over an expression of BOTH ends.
  for (const chain of ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'MATCH (a:Q)<-[:E]-(b)-[:E]->(z)']) {
    for (const ret of [
      'sum(a.n + z.n)',
      'max(z.f - a.f)',
      'count(DISTINCT a.n * 3 + z.n)',
      'avg(a.n + z.n)',
    ]) {
      queries.push(`${chain} RETURN ${ret} AS x`, `${chain} WHERE a.n > 3 RETURN ${ret} AS x`);
    }
  }

  // Item 2997: one aggregate over a MIDDLE node.
  for (const chain of [
    'MATCH (a:P)-[:E]->(b:Q)-[:E]->(z:P)',
    'MATCH (a)<-[:E]-(b:P)-[:E]->(c)-[:E]->(z:Q)',
  ]) {
    for (const ret of [
      'count(DISTINCT b)',
      'sum(b.n)',
      'min(b.k)',
      'avg(b.f)',
      'count(DISTINCT b.k)',
    ]) {
      queries.push(`${chain} RETURN ${ret} AS x`);
    }
  }

  // Item 2992: a one-hop count grouped by the relationship.
  for (const pattern of ['(a)-[r:E]->(b)', '(a:Q)-[r:E]->(b)', '(a:P)<-[r:E]-(b:Q)']) {
    queries.push(
      `MATCH ${pattern} RETURN r.w AS w, count(*) AS c`,
      `MATCH ${pattern} RETURN count(*) AS c, r AS w`,
    );
  }

  // Item 2991: a chain count whose WHERE reads only its two ends.
  for (const chain of ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'MATCH (a:Q)<-[:E]-(b)-[:E]->(z)']) {
    for (const where of [
      'z.n > a.n',
      'a.n <= z.n',
      'a.k = z.k',
      'a.f + z.f > 3',
      'z.k IS NULL OR a.n < z.n',
    ]) {
      queries.push(`${chain} WHERE ${where} RETURN count(*) AS c`);
    }
  }

  // Item 2984: a quantified hop of depth <= 2 grouped by the far node, under TRAIL and WALK. The self-loop
  // correction itself is pinned by the TS suite's own fixture.
  for (const hop of ['(a:P)-[:E]->{1,2}(z)', '(a)<-[:E]-{2}(z:Q)', '(a:Q)-[:E]->{0,2}(z:P)']) {
    for (const mode of ['', 'WALK ']) {
      queries.push(`MATCH ${mode}${hop} RETURN z.k AS g, count(*) AS c`);
    }
  }

  // Item 2983: far-keyed groups over START values (the reversed chain's start-keyed fold).
  for (const chain of [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)<-[:E]-(b)-[:E]->(z)',
    'MATCH (a)-[:E]->(b:Q)-[:E]->(c)-[:E]->(z:P)',
  ]) {
    for (const ret of [
      'z.k AS g, min(a.n) AS m, max(a.f) AS x',
      'z.k AS g, sum(a.n) AS s, count(a.k) AS c',
      'z.n AS g, count(DISTINCT a) AS d, count(DISTINCT a.k) AS dk',
    ]) {
      queries.push(`${chain} RETURN ${ret}`);
    }
  }

  // Item 2982: distinct (start, far) pairs of a chain.
  for (const chain of [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)<-[:E]-(b)-[:E]->(z)',
    'MATCH (a)-[:E]->(b:Q)-[:E]->(c)-[:E]->(z:P)',
  ]) {
    queries.push(
      `${chain} WITH DISTINCT a, z RETURN count(*) AS c`,
      `${chain} WITH DISTINCT z, a RETURN count(*) AS c`,
    );
  }

  // Item 2973: chains whose RELATIONSHIP variables are read — aggregates over the last edge, and edge filters.
  for (const match of [
    'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(z:P)',
    'MATCH (a:P)-[r1:E]->(b:Q)-[r2:E]->(z:P)',
    'MATCH (a:P)<-[r1:E]-(b:P)-[r2:E]->(z:P)',
    'MATCH (a:P)-[r1:E]->(b:P)-[r2:E]->(c:P)-[r3:E]->(z:P)',
  ]) {
    const lastRel = match.includes('r3') ? 'r3' : 'r2';

    for (const where of [undefined, 'r1.w > 1', 'r1.w IS NOT NULL AND r2.w < 3']) {
      for (const ret of [
        'count(*) AS c',
        `sum(${lastRel}.w) AS s`,
        `min(${lastRel}.w) AS lo`,
        `max(${lastRel}.w) AS hi`,
        `avg(${lastRel}.w) AS m`,
        `count(DISTINCT ${lastRel}.w) AS d`,
        // Item 2981: grouped by a START key, count(*).
        `a.k AS g, count(*) AS c`,
        // Item 2976: grouped by a FAR-node key.
        `z.k AS g, count(*) AS c`,
        `z.k AS g, sum(${lastRel}.w) AS s, max(${lastRel}.w) AS hi`,
        `z.n % 3 AS g, avg(${lastRel}.w) AS m, count(DISTINCT ${lastRel}.w) AS d`,
      ]) {
        queries.push(`${match}${where === undefined ? '' : ` WHERE ${where}`} RETURN ${ret}`);
      }
    }
  }

  for (const q of queries) {
    test(q, () => {
      const ts = outcome(() => tsQuery(tsGraph, q));
      const nat = outcome(() => nativeGraph.query(q));

      // Both raise, or neither does.
      expect(ts.error === true).toBe(nat.error === true);

      if (ts.rows === undefined || nat.rows === undefined) {
        return;
      }

      expect(ts.rows.length).toBe(nat.rows.length);

      if (ts.rows.length > 0) {
        expect(columnOrderOf(JSON.stringify(ts.rows))).toEqual(
          columnOrderOf(JSON.stringify(nat.rows)),
        );
      }

      // An ORDER BY that covers the group key makes the order total: compare positionally then.
      if (q.includes('ORDER BY g') || q.includes('ORDER BY n')) {
        expect(canon(ts.rows).length).toBe(canon(nat.rows).length);
        expect(ts.rows.map((r) => canon([r])[0])).toEqual(nat.rows.map((r) => canon([r])[0]));
      } else {
        expect(canon(ts.rows)).toEqual(canon(nat.rows));
      }
    });
  }
});
