// An undirected one-hop that READS its edge, TS against the Rust engine (item 3538).
//
// TS's `undirectedHopWalk` never binds the edge, and only a carried rel predicate declined there, so
// `MATCH ()-[e:E]-() RETURN e.n` returned a null per row on TS, sorted or not. The differential fuzzers did not
// generate a typed undirected hop with a rel-reading projection, so nothing compared the two engines on it. This file
// does, as a MULTISET (row order is unspecified, `order-is-unspecified`), over a self-loop, a parallel pair and a
// second type.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  '{"type":"node","id":"a","labels":["P"],"properties":{"n":1}}',
  '{"type":"node","id":"b","labels":["P","Q"],"properties":{"n":2}}',
  '{"type":"node","id":"c","labels":["P"],"properties":{"n":3}}',
  '{"type":"edge","id":"e1","labels":["E"],"from":"a","to":"b","properties":{"n":10}}',
  '{"type":"edge","id":"e2","labels":["E"],"from":"b","to":"c","properties":{"n":20}}',
  '{"type":"edge","id":"e3","labels":["E"],"from":"c","to":"c","properties":{"n":30}}',
  '{"type":"edge","id":"e4","labels":["E"],"from":"a","to":"b","properties":{"n":40}}',
  '{"type":"edge","id":"e5","labels":["F"],"from":"b","to":"a","properties":{"n":50}}',
].join('\n');

const QUERIES = [
  'MATCH ()-[e:E]-() RETURN e.n AS n',
  'MATCH (a)-[e:E]-(b) RETURN a.n AS a, e.n AS n, b.n AS b',
  'MATCH (a:Q)-[e:E]-(b) RETURN e.n AS n, b.n AS b',
  'MATCH ()-[e:E]-() RETURN e.n AS n ORDER BY n DESC LIMIT 3',
  'MATCH ()-[e:F]-() RETURN e.n AS n',
];

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();

describe('an undirected hop that reads its edge: TS against native (item 3538)', () => {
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
      expect(bag(tsRows).some((r) => r.includes('null'))).toBe(false);
    });
  }
});
