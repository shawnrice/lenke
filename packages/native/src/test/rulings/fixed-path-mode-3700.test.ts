// Owner ruling 2026-12-09 (#3), item 3700: a plain `MATCH` counts WALKS on a fixed-length pattern (and keeps TRAIL on
// a variable-length one); a WRITTEN restrictive mode is enforced on a fixed-length pattern too, in BOTH engines.
//
// Before it, both engines ignored every mode on a fixed-length pattern: on one vertex with a self-loop,
// `MATCH TRAIL (x)-[:E]->(y)-[:E]->(z)` answered 1, and so did ACYCLIC and SIMPLE.
//
// The ORACLE is the mode written out by hand: a `WALK` pattern with named elements and the pairwise `<>` conjuncts
// the mode means (TRAIL: edges; ACYCLIC: nodes; SIMPLE: nodes, the closing pair excepted). The fixture holds a
// self-loop, a parallel pair and a 2-cycle, so every mode has something to exclude.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize } from '@lenke/serialization';

import { nativeBackend } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  '{"type":"node","id":"a","labels":["T"],"properties":{"n":1}}',
  '{"type":"node","id":"b","labels":["T"],"properties":{"n":2}}',
  '{"type":"node","id":"c","labels":["T"],"properties":{"n":3}}',
  '{"type":"edge","id":"e1","from":"a","to":"a","labels":["E"],"properties":{}}',
  '{"type":"edge","id":"e2","from":"a","to":"b","labels":["E"],"properties":{}}',
  '{"type":"edge","id":"e3","from":"a","to":"b","labels":["E"],"properties":{}}',
  '{"type":"edge","id":"e4","from":"b","to":"a","labels":["E"],"properties":{}}',
  '{"type":"edge","id":"e5","from":"b","to":"c","labels":["E"],"properties":{}}',
].join('\n');

const nat = graphFromNdjson(nativeBackend(), NDJSON);
const ts = deserialize(NDJSON, 'ndjson', new Graph());
const count = (rows: readonly Record<string, unknown>[]): number => Number(rows[0]?.c);

const PAIRS2 = 'x <> y AND y <> z AND x <> z';
const CASES: [string, string, string][] = [
  // [the written mode, the oracle WHERE (over named x,y,z / e1,e2 / w), the label]
  ['MATCH TRAIL (x)-[:E]->(y)-[:E]->(z)', 'e1 <> e2', 'TRAIL, two hops'],
  ['MATCH ACYCLIC (x)-[:E]->(y)-[:E]->(z)', PAIRS2, 'ACYCLIC, two hops'],
  [
    'MATCH SIMPLE (x)-[:E]->(y)-[:E]->(z)',
    'x <> y AND y <> z',
    'SIMPLE, two hops (a closed x = z is allowed)',
  ],
  ['MATCH DIFFERENT EDGES (x)-[:E]->(y)-[:E]->(z)', 'e1 <> e2', 'DIFFERENT EDGES match mode'],
  ['MATCH ACYCLIC (x)-[:E]->(y)', 'x <> y', 'ACYCLIC, one hop (drops the self-loop)'],
];

const oracleOf = (written: string, where: string): string => {
  const body = written.replace(/^MATCH (TRAIL|ACYCLIC|SIMPLE|DIFFERENT EDGES) /, '');
  const named = body.includes('(z)') ? '(x)-[e1:E]->(y)-[e2:E]->(z)' : '(x)-[e1:E]->(y)';

  return `MATCH WALK ${named} WHERE ${where} RETURN count(*) AS c`;
};

describe('a written path mode holds on a fixed-length pattern, in both engines (item 3700)', () => {
  for (const [written, where, label] of CASES) {
    test(`${label}: TS and native answer the hand-written oracle`, () => {
      const q = `${written} RETURN count(*) AS c`;
      const oracle = count(tsQuery(ts, oracleOf(written, where)));

      expect(count(tsQuery(ts, q))).toBe(oracle);
      expect(count(nat.query(q))).toBe(oracle);
    });
  }

  test('the oracle is not vacuous: each mode excludes something the plain walk keeps', () => {
    const walk2 = count(tsQuery(ts, 'MATCH (x)-[:E]->(y)-[:E]->(z) RETURN count(*) AS c'));

    for (const [written, where] of CASES.slice(0, 4)) {
      expect(count(tsQuery(ts, oracleOf(written, where)))).toBeLessThan(walk2);
    }
  });

  test('a PLAIN MATCH still counts walks on a fixed-length pattern (the rungs stay valid)', () => {
    const q = 'MATCH (x)-[:E]->(y)-[:E]->(z) RETURN count(*) AS c';
    const walk = count(tsQuery(ts, 'MATCH WALK (x)-[:E]->(y)-[:E]->(z) RETURN count(*) AS c'));

    expect(count(tsQuery(ts, q))).toBe(walk);
    expect(count(nat.query(q))).toBe(walk);
  });

  test('the rows agree too, and RETURN * shows only the written variables', () => {
    const rows =
      'MATCH TRAIL (x)-[:E]->(y)-[:E]->(z) RETURN x.n AS x, y.n AS y, z.n AS z ORDER BY x, y, z';

    expect(JSON.stringify(nat.query(rows))).toBe(JSON.stringify(tsQuery(ts, rows)));

    const star = tsQuery(ts, 'MATCH TRAIL (x)-[:E]->(y)-[:E]->(z) RETURN *');

    expect(star.length).toBeGreaterThan(0);
    expect(Object.keys(star[0]).toSorted()).toEqual(['x', 'y', 'z']);
  });

  test('a named edge is compared as written, and a variable-length pattern keeps its walker', () => {
    const named = 'MATCH TRAIL (x)-[r:E]->(y)-[s:E]->(z) RETURN count(*) AS c';
    const varLength = 'MATCH TRAIL (x)-[:E]->{2}(z) RETURN count(*) AS c';

    expect(count(nat.query(named))).toBe(count(tsQuery(ts, named)));
    expect(count(tsQuery(ts, named))).toBe(
      count(tsQuery(ts, oracleOf('MATCH TRAIL (x)-[:E]->(y)-[:E]->(z)', 'e1 <> e2'))),
    );
    expect(count(nat.query(varLength))).toBe(count(tsQuery(ts, varLength)));
  });
});
