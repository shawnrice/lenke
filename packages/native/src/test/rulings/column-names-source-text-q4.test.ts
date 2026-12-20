// Owner ruling Q4 (item 3712): an unaliased COMPUTED projection item is named by its source text as
// written, in both engines (TS used `expr`, native `col<i>`), and two items with the same name RAISE
// (both used to keep one column and drop the other silently). A variable keeps `n` and a property
// `n.k`. A set operation takes its first arm's names, positionally.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  '{"type":"node","id":"1","labels":["P"],"properties":{"k":1,"s":"a"}}',
  '{"type":"node","id":"2","labels":["P"],"properties":{"k":2,"s":"b"}}',
  '{"type":"edge","id":"e1","from":"1","to":"2","labels":["R"],"properties":{}}',
].join('\n');

const suite = nativeReady ? describe : describe.skip;

suite('column names come from the source text, in both engines', () => {
  const nativeGraph = graphFromNdjson(nativeBackend(), NDJSON);
  const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

  const keysOf = (rows: unknown): string[] =>
    Object.keys((rows as Record<string, unknown>[])[0] ?? {});

  const NAMED: readonly [string, readonly string[]][] = [
    ['MATCH (z:P) RETURN z.k + 1', ['z.k + 1']],
    // Spelling is the name: no normalization of whitespace.
    ['MATCH (z:P) RETURN z.k+1', ['z.k+1']],
    ['MATCH (z:P) RETURN  upper( z.s )  ', ['upper( z.s )']],
    ['MATCH (z:P) RETURN z.k\n  + 1', ['z.k\n  + 1']],
    ['MATCH (z:P) RETURN labels(z)', ['labels(z)']],
    ['MATCH (z:P) RETURN count(*)', ['count(*)']],
    ['MATCH (z:P) RETURN count(*), count(z)', ['count(*)', 'count(z)']],
    ['MATCH (z:P) RETURN count(*) + 1, max(z.k)', ['count(*) + 1', 'max(z.k)']],
    ['MATCH (z:P) RETURN z.k AS k, z.k + 1', ['k', 'z.k + 1']],
    ['MATCH (z:P) RETURN DISTINCT z.k + 1', ['z.k + 1']],
    ['MATCH (z:P) RETURN z.k * 2 ORDER BY z.k * 2', ['z.k * 2']],
    ['MATCH (z:P) RETURN {a: z.k}', ['{a: z.k}']],
    ['MATCH (z:P) RETURN property_exists(z, k)', ['property_exists(z, k)']],
    ['MATCH (z:P) RETURN z.k IS NULL', ['z.k IS NULL']],
    // A trailing comment is not part of the name.
    ['MATCH (z:P) RETURN z.k + 1 -- note\n', ['z.k + 1']],
    ['MATCH (z:P) RETURN z.k + 1 /* note */', ['z.k + 1']],
    ['MATCH (a)-[r:R]->(b) RETURN r, type(r)', ['r', 'type(r)']],
    ['RETURN 1 + 2', ['1 + 2']],
    ["RETURN 'x'", ["'x'"]],
    ['SELECT 1 + 1', ['1 + 1']],
    // Unchanged: a variable and a property.
    ['MATCH (z:P) RETURN z.k', ['z.k']],
    ['MATCH (z:P) RETURN z', ['z']],
    // A literal the TS engine would auto-parameterize is still named as written.
    [
      'MATCH (z:P) RETURN CASE WHEN z.k > 1 THEN 1 ELSE 0 END',
      ['CASE WHEN z.k > 1 THEN 1 ELSE 0 END'],
    ],
    // A set operation takes the first arm's names.
    ['RETURN 1 + 1 UNION RETURN 3', ['1 + 1']],
    ['RETURN 1 AS a UNION RETURN 2 AS b', ['a']],
  ];

  for (const [q, want] of NAMED) {
    test(JSON.stringify(q), () => {
      const ts = tsQuery(tsGraph, q);
      const nat = nativeGraph.query(q);

      expect(keysOf(ts)).toEqual([...want]);
      expect(JSON.stringify(nat)).toBe(JSON.stringify(ts));
    });
  }

  test('every row of a set operation carries the first arm names', () => {
    const q = 'RETURN 1 AS a UNION RETURN 2 AS b';

    for (const rows of [tsQuery(tsGraph, q), nativeGraph.query(q)]) {
      expect((rows as Record<string, unknown>[]).map((r) => Object.keys(r))).toEqual([
        ['a'],
        ['a'],
      ]);
    }
  });

  const DUPLICATES: readonly [string, string][] = [
    ['MATCH (z:P) RETURN z.k, z.k', 'z.k'],
    ['MATCH (z:P) RETURN z.k AS a, z.s AS a', 'a'],
    ['RETURN 1, 1', '1'],
    ['MATCH (z:P) RETURN count(*), count(*)', 'count(*)'],
    ['MATCH (z:P) RETURN z, z.k AS z', 'z'],
    ['MATCH (z:P) WITH z.k AS a, z.k AS a RETURN a', 'a'],
  ];

  for (const [q, name] of DUPLICATES) {
    test(`raises: ${q}`, () => {
      const msg = `Multiple result columns named '${name}'; rename one with AS`;

      expect(() => tsQuery(tsGraph, q)).toThrow(msg);
      expect(() => nativeGraph.query(q)).toThrow(msg);
    });
  }

  test('two spellings of one expression are two names, so they do not collide', () => {
    const q = 'MATCH (z:P) RETURN z.k + 1, z.k+1';

    expect(keysOf(tsQuery(tsGraph, q))).toEqual(['z.k + 1', 'z.k+1']);
    expect(JSON.stringify(nativeGraph.query(q))).toBe(JSON.stringify(tsQuery(tsGraph, q)));
  });
});
