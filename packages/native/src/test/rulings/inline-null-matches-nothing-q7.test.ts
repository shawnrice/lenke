// Owner ruling Q7 (item 3711): an inline `{k: null}` matches NOTHING in both engines, exactly like
// `WHERE n.k = null`. It used to be IS NULL in both (stored null AND absent key), so the old
// behaviour was not a divergence and no fuzzer could see it; this pins the new reading in both
// engines on nodes, edges, literals, params, evaluated values and an indexed key.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

// Nodes 1-9: `note` stored null for i % 3 === 1, valued for i % 3 === 2, absent for i % 3 === 0.
// Edges i -> i+1 carry `note` the same way.
const lines: string[] = [];

for (let i = 1; i <= 9; i += 1) {
  const props: Record<string, unknown> = { k: i % 2, n: i };

  if (i % 3 === 1) {
    props.note = null;
  } else if (i % 3 === 2) {
    props.note = `x${i}`;
  }

  lines.push(JSON.stringify({ type: 'node', id: `${i}`, labels: ['P'], properties: props }));
}

for (let i = 1; i <= 8; i += 1) {
  const props: Record<string, unknown> = { w: i };

  if (i % 3 === 1) {
    props.note = null;
  } else if (i % 3 === 2) {
    props.note = `e${i}`;
  }

  lines.push(
    JSON.stringify({
      type: 'edge',
      id: `e${i}`,
      from: `${i}`,
      to: `${i + 1}`,
      labels: ['R'],
      properties: props,
    }),
  );
}

const NDJSON = lines.join('\n');

const suite = nativeReady ? describe : describe.skip;

const sorted = (rows: unknown): string =>
  JSON.stringify((rows as unknown[]).map((r) => JSON.stringify(r)).toSorted());

for (const indexed of [false, true]) {
  suite(
    `an inline null matches nothing, TS and native (${indexed ? 'indexed' : 'unindexed'})`,
    () => {
      const backend = nativeBackend();
      const nativeGraph = graphFromNdjson(backend, NDJSON);
      const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

      if (indexed) {
        for (const g of [tsGraph, nativeGraph]) {
          g.createIndex({ on: 'vertex', kind: 'hash', keys: ['note'] });
        }
      }

      const both = (text: string, params: Record<string, unknown> = {}): [string, string] => [
        sorted(tsQuery(tsGraph, text, params)),
        sorted(nativeGraph.query(text, params)),
      ];

      const NOTHING: readonly [string, Record<string, unknown>][] = [
        ['MATCH (u:P {note: null}) RETURN u.n AS n', {}],
        ['MATCH (u:P {note: $v}) RETURN u.n AS n', { v: null }],
        ['MATCH (u:P {k: 1, note: null}) RETURN u.n AS n', {}],
        ['MATCH (u:P {note: u.missing}) RETURN u.n AS n', {}],
        ['MATCH (a:P)-[:R]->(b:P {note: null}) RETURN a.n AS n', {}],
        ['MATCH (a:P {note: null})-[:R]->(b) RETURN b.n AS n', {}],
        ['MATCH ()-[e:R {note: null}]->() RETURN e.w AS w', {}],
        ['MATCH ()-[e:R {note: $v}]->() RETURN e.w AS w', { v: null }],
        ['MATCH (a:P)-[:R]->{1,2}(b:P {note: null}) RETURN a.n AS n', {}],
      ];

      for (const [text, params] of NOTHING) {
        test(text, () => {
          const [ts, nat] = both(text, params);

          expect(ts).toBe('[]');
          expect(nat).toBe('[]');
        });
      }

      test('count(*) answers 0 in both', () => {
        const [ts, nat] = both('MATCH (u:P {note: null}) RETURN count(*) AS c');

        expect(ts).toBe(sorted([{ c: 0 }]));
        expect(nat).toBe(ts);
      });

      test('the inline form IS the clause form, for every value, in both engines', () => {
        for (const v of [null, 'x2', 'x5', 'nope', 0, 1]) {
          const inline = both('MATCH (u:P {note: $v}) RETURN u.n AS n', { v });
          const clause = both('MATCH (u:P) WHERE u.note = $v RETURN u.n AS n', { v });

          expect(inline[0]).toBe(clause[0]);
          expect(inline[1]).toBe(clause[1]);
          expect(inline[0]).toBe(inline[1]);
        }
      });

      test('the old reading is still spelled IS NULL, and the controls still match', () => {
        const cases: readonly [string, number][] = [
          ['MATCH (u:P) WHERE u.note IS NULL RETURN count(*) AS c', 6],
          ['MATCH (u:P) WHERE property_exists(u, note) AND u.note IS NULL RETURN count(*) AS c', 3],
          ["MATCH (u:P {note: 'x5'}) RETURN count(*) AS c", 1],
          ['MATCH ()-[e:R]->() WHERE e.note IS NULL RETURN count(*) AS c', 5],
        ];

        for (const [text, want] of cases) {
          const [ts, nat] = both(text);

          expect(ts).toBe(sorted([{ c: want }]));
          expect(nat).toBe(ts);
        }
      });
    },
  );
}
