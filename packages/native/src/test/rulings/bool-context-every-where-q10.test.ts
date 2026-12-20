// Owner ruling Q10 (item 3713): the STATIC boolean-context check applies to EVERY WHERE in both
// engines — clause and inline (node, edge, quantified sub-path, quantified endpoint, subquery
// bodies, `_ON_UPDATE`, HAVING). A statically non-boolean predicate raises E_INVALID_VALUE at plan
// time, so it raises over an EMPTY match too. Before this, native checked an inline WHERE only where
// it lowered to a `Plan::Filter` (a quantified endpoint) and TS checked none, which the fuzzer
// registered as `static-bool-check-misses-inline-pattern-predicates` (~1 per 120,000 queries).
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  '{"type":"node","id":"1","labels":["T"],"properties":{"n":1,"s":"a"}}',
  '{"type":"node","id":"2","labels":["T"],"properties":{"n":2,"s":"b"}}',
  '{"type":"edge","id":"e1","from":"1","to":"2","labels":["E"],"properties":{"w":1}}',
].join('\n');

const suite = nativeReady ? describe : describe.skip;

const outcome = (f: () => unknown): string => {
  try {
    return `ok ${JSON.stringify(f())}`;
  } catch (error) {
    return `err ${(error as { code?: string }).code ?? (error as Error).message}`;
  }
};

suite('a statically non-boolean predicate raises in EVERY WHERE, in both engines', () => {
  const nativeGraph = graphFromNdjson(nativeBackend(), NDJSON);
  const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

  // Each predicate is statically non-boolean: an arithmetic, a number, a string, a list, a CAST to
  // a non-boolean type, an `OR` over literal operands.
  const RAISES: readonly string[] = [
    // the registry's own shape
    "MATCH (n:T WHERE (n.n IS NULL) AND ((3.14 OR 'a') < 3)) RETURN n.n AS x",
    "MATCH p = ANY SHORTEST (a:T)-[:E]->*(n:T WHERE (n.n IS NULL) AND ((3.14 OR 'a') < 3)) RETURN count(*) AS c",
    // the two shapes that made the TS-only attempt diverge
    'MATCH (n:T WHERE CAST(n.n AS STRING)) RETURN n.n AS x',
    'MATCH (n:T WHERE n.n - 1) RETURN n.n AS x',
    // node, edge, far node
    'MATCH (n:T WHERE 1) RETURN n.n AS x',
    "MATCH (a:T)-[e:E WHERE 'x']->(b) RETURN count(*) AS c",
    'MATCH (a:T)-[:E]->(b:T WHERE [1]) RETURN count(*) AS c',
    // quantified: edge, endpoint, sub-path
    'MATCH (a:T)-[e:E WHERE e.w + 1]->{1,2}(b) RETURN count(*) AS c',
    'MATCH (a:T)-[:E]->{1,2}(b:T WHERE 2) RETURN count(*) AS c',
    'MATCH (a:T) ((x)-[e:E]->(y) WHERE 3){1,2} (b) RETURN count(*) AS c',
    // subquery bodies, in a WHERE and in a RETURN
    'MATCH (a:T) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE 1 } RETURN count(*) AS c',
    'MATCH (a:T) RETURN COUNT { MATCH (a)-[:E]->(b WHERE 1) } AS c',
    // an OPTIONAL MATCH's inline WHERE
    'MATCH (a:T) OPTIONAL MATCH (a)-[:E]->(b:T WHERE 1) RETURN count(*) AS c',
    // a VALUE subquery body, and HAVING
    'MATCH (a:T) RETURN VALUE { MATCH (b:T) WHERE 1 RETURN count(*) } AS v',
    'SELECT count(*) AS c FROM MATCH (n:T) HAVING 1',
  ];

  for (const q of RAISES) {
    test(`raises: ${q}`, () => {
      expect(outcome(() => tsQuery(tsGraph, q))).toBe('err E_INVALID_VALUE');
      expect(outcome(() => nativeGraph.query(q))).toBe('err E_INVALID_VALUE');
    });

    test(`raises over an EMPTY match too: ${q}`, () => {
      const empty = q.replaceAll(':T', ':Nope');

      expect(outcome(() => tsQuery(tsGraph, empty))).toBe('err E_INVALID_VALUE');
      expect(outcome(() => nativeGraph.query(empty))).toBe('err E_INVALID_VALUE');
    });
  }

  // Dynamic or boolean predicates are not touched: the same answer in both engines.
  const ANSWERS: readonly string[] = [
    'MATCH (n:T WHERE n.n > 1) RETURN n.n AS x',
    'MATCH (n:T WHERE n.s) RETURN count(*) AS c',
    'MATCH (a:T)-[e:E WHERE e.w = 1]->(b) RETURN count(*) AS c',
    'MATCH (a:T)-[:E]->{1,2}(b:T WHERE b.n = 2) RETURN count(*) AS c',
    'MATCH (n:T WHERE CAST(n.n AS BOOLEAN)) RETURN count(*) AS c',
    'MATCH (a:T) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE b.n = 2 } RETURN count(*) AS c',
  ];

  for (const q of ANSWERS) {
    test(`answers alike: ${q}`, () => {
      const ts = outcome(() => tsQuery(tsGraph, q));

      expect(ts).toBe(outcome(() => nativeGraph.query(q)));
    });
  }
});
