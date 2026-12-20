// A one-hop start-keyed `collect` of the far end, TS against the Rust engine (item 3546).
//
// The TS rung (`detectStartKeyedCollect`) claims the general path's own list order, because the differential fuzzers
// compare lists POSITIONALLY (`canonValue`); item 2404 made the order unspecified as a contract, but not in the
// harness. This file checks the claim against native directly: rows as a multiset, each list positionally, over a
// fixture with a self-loop, a parallel pair, a group merging two starts and a null value.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  '{"type":"node","id":"a","labels":["P","Q"],"properties":{"n":1,"k":0}}',
  '{"type":"node","id":"b","labels":["P"],"properties":{"n":2,"k":1}}',
  '{"type":"node","id":"c","labels":["P","Q"],"properties":{"n":3,"k":0}}',
  '{"type":"node","id":"d","labels":["P"],"properties":{"k":1}}',
  '{"type":"edge","id":"e1","labels":["E"],"from":"a","to":"b","properties":{}}',
  '{"type":"edge","id":"e2","labels":["E"],"from":"a","to":"c","properties":{}}',
  '{"type":"edge","id":"e3","labels":["E"],"from":"a","to":"b","properties":{}}',
  '{"type":"edge","id":"e4","labels":["E"],"from":"c","to":"c","properties":{}}',
  '{"type":"edge","id":"e5","labels":["E"],"from":"c","to":"d","properties":{}}',
  '{"type":"edge","id":"e6","labels":["E"],"from":"b","to":"a","properties":{}}',
  '{"type":"edge","id":"e7","labels":["F"],"from":"d","to":"a","properties":{}}',
].join('\n');

const QUERIES = [
  'MATCH (a:Q)-[:E]->(b) RETURN a.n AS n, collect(b.n) AS f',
  'MATCH (a)-[:E]->(b) RETURN a.k AS k, collect(b.n) AS f',
  'MATCH (a)<-[:E]-(b) RETURN a.k AS k, collect(b.n) AS f',
  'MATCH (a)-[:E]->(b) RETURN a.k AS k, collect(b.k) AS ks, collect(b.n) AS ns',
];

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();

describe('a one-hop start-keyed collect: TS against native (item 3546)', () => {
  for (const text of QUERIES) {
    test(text, () => {
      if (!nativeReady) {
        return;
      }

      const tsRows = [...tsQuery(tsDeserialize(NDJSON, 'ndjson', new Graph()), text, {})];
      const nativeGraph = graphFromNdjson(nativeBackend(), NDJSON);
      const nativeRows = (() => {
        try {
          return nativeGraph.query(text);
        } finally {
          nativeGraph.free();
        }
      })();

      expect(bag(tsRows)).toStrictEqual(bag(nativeRows));
    });
  }
});
