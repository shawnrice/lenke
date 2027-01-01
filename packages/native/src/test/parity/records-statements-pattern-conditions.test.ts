// Item 3778, in both engines: reading a field of a record held in a variable, starting a query with any statement, and
// conditions inside a pattern that read another element. Each query runs on the TS engine and on the native one, and
// both must give the rows written here.
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { graphFromNdjson } from '../../graph.js';

const LIB_EXTENSIONS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'dylib', win32: 'dll' };
const LIB = new URL(
  `../../../../../crates/lenke-engine/target/release/liblenke_engine.${LIB_EXTENSIONS[process.platform] ?? 'so'}`,
  import.meta.url,
).pathname;
const hasLib = existsSync(LIB);

if (!hasLib) {
  console.warn(
    `[records, statements] skipping: ${LIB} not found — run \`bun run build:rust\` first.`,
  );
}

const suite = hasLib ? describe : describe.skip;

/** 1 -> 2 -> 3 -> 4, `k` 1 1 2 2, `w` 1 2 3; node 1 holds a record. */
const SETUP = [
  'INSERT (:P {id: 1, k: 1, m: {a: 4, b: {c: 7}}})-[:E {w: 1}]->(:P {id: 2, k: 1})' +
    '-[:E {w: 2}]->(:P {id: 3, k: 2})-[:E {w: 3}]->(:P {id: 4, k: 2})',
];

/** Run the steps on a fresh graph in each engine; the last step's rows, or the message it was refused with. */
const both = (steps: readonly string[]): { ts: unknown; native: unknown } => {
  const graph = new Graph();
  const native = graphFromNdjson(createFfiEngineBackend(LIB), '');
  const last = (q: (text: string) => unknown): unknown => {
    try {
      // oxlint-disable-next-line unicorn/prefer-structured-clone -- a TS record is an object of its own class; JSON makes it plain
      return JSON.parse(JSON.stringify([...SETUP, ...steps].map((s) => q(s)).at(-1)));
    } catch (e) {
      return (e as Error).message;
    }
  };

  try {
    return {
      ts: last((t) => [...(query(graph, t) as Iterable<unknown>)]),
      native: last((t) => native.query(t)),
    };
  } finally {
    native.free();
  }
};

const rowsOf = (values: readonly unknown[]): unknown[] => values.map((x) => ({ x }));

const agree = (cases: Record<string, readonly unknown[]>): void => {
  for (const [q, values] of Object.entries(cases)) {
    test(q, () => {
      expect(both([q])).toEqual({ ts: rowsOf(values), native: rowsOf(values) });
    });
  }
};

suite('a field of a record held in a variable', () => {
  agree({
    'FOR r IN [{a: 4}, {a: 5}, {b: 1}, null] RETURN r.a AS x': [4, 5, null, null],
    "FOR r IN [1, 'text', [1]] RETURN r.a AS x": [null, null, null],
    'FOR r IN [{a: {b: {c: 7}}}] RETURN r.a.b.c AS x': [7],
    'FOR r IN [{a: 4}, {a: 5}] FILTER r.a > 4 RETURN r.a AS x': [5],
    'FOR r IN [{a: 4}, {a: 5}] RETURN r.a AS x ORDER BY r.a DESC': [5, 4],
    'FOR r IN [{a: 4}, {a: 5}] RETURN sum(r.a) AS x': [9],
    'FOR r IN [{a: 4}, {a: 4}] RETURN DISTINCT r.a AS x': [4],
    'FOR r IN [{a: 4}, {a: 5}] RETURN CASE WHEN r.a = 4 THEN 1 ELSE 0 END AS x': [1, 0],
    'FOR r IN [{a: 1}, {a: 2}] MATCH (n:P) WHERE n.k = r.a RETURN n.id AS x ORDER BY x': [
      1, 2, 3, 4,
    ],
    'FOR r IN [{a: 2}] MATCH (n:P {k: r.a}) RETURN n.id AS x ORDER BY x': [3, 4],
    'MATCH (n:P {id: 1}) LET r = n.m RETURN r.b.c AS x': [7],
    'MATCH (n:P {id: 1}) WITH n.m AS r RETURN r.a AS x': [4],
    'MATCH (n:P) LET r = {a: n.k} RETURN count(*) AS x GROUP BY r.a ORDER BY x': [2, 2],
    'MATCH (n:P) LET q = {a: n.id}, r = q.a RETURN r AS x ORDER BY x': [1, 2, 3, 4],
    'MATCH (n:P) LET m = n, r = m.id RETURN r AS x ORDER BY x': [1, 2, 3, 4],
    'RETURN LET q = {a: [4, 5]} IN q.a[1] END AS x': [5],
    'MATCH (n:P) WITH n ORDER BY n.id DESC LIMIT 2 RETURN n.id AS x': [4, 3],
    'FOR r IN [{a: 5}, {a: 4}] WITH r ORDER BY r.a LIMIT 1 RETURN r.a AS x': [4],
  });

  test('a write stores the field', () => {
    const steps = [
      'FOR r IN [{a: 41}] INSERT (:N {v: r.a})',
      'FOR r IN [{a: 42}] MATCH (n:N) SET n.w = r.a',
      'MATCH (n:N) RETURN n.v + n.w AS x',
    ];
    expect(both(steps)).toEqual({ ts: [{ x: 83 }], native: [{ x: 83 }] });
  });
});

suite('any statement may come first, and in any order', () => {
  agree({
    'LET y = 3 RETURN y + 1 AS x': [4],
    'LET y = {a: 3}, z = y.a RETURN z AS x': [3],
    'LET y = 1 MATCH (n:P) WHERE n.k = y RETURN n.id AS x ORDER BY x': [1, 2],
    'LET y = 2 MATCH (n:P {k: y}) RETURN n.id AS x ORDER BY x': [3, 4],
    'LET y = 2 FOR z IN [1, 2, 3] FILTER z <= y RETURN z AS x': [1, 2],
    'FILTER 1 = 1 RETURN 5 AS x': [5],
    'FILTER 1 = 2 RETURN 5 AS x': [],
    'FILTER 1 = 1 MATCH (n:P) RETURN count(*) AS x': [4],
    'ORDER BY 1 LIMIT 1 RETURN 5 AS x': [5],
    'LIMIT 0 RETURN 5 AS x': [],
    'OFFSET 1 RETURN 5 AS x': [],
    'FOR y IN [1, 2] MATCH (n:P) WHERE n.k = y RETURN n.id AS x ORDER BY x': [1, 2, 3, 4],
    'MATCH (n:P) ORDER BY n.id LIMIT 2 MATCH (n)-[:E]->(m) RETURN m.id AS x ORDER BY x': [2, 3],
    'MATCH (n:P) ORDER BY n.id LIMIT 2 LET y = n.id FILTER y > 1 RETURN y AS x': [2],
  });

  test('a write may follow', () => {
    const steps = ['LET y = 9 INSERT (:N {v: y})', 'MATCH (n:N) RETURN n.v AS x'];
    expect(both(steps)).toEqual({ ts: [{ x: 9 }], native: [{ x: 9 }] });
  });
});

suite('a condition inside a pattern reads another element', () => {
  agree({
    'MATCH (a:P)-[:E]->(b {k: a.k}) RETURN a.id AS x ORDER BY x': [1, 3],
    'MATCH (a:P)-[:E]->(b WHERE b.k = a.k) RETURN a.id AS x ORDER BY x': [1, 3],
    'MATCH (b:P)-[:E]->(a {id: 2, k: b.k}) RETURN b.id AS x': [1],
    'MATCH (a:P)-[e:E]->(b {id: e.w + 1}) RETURN a.id AS x ORDER BY x': [1, 2, 3],
    'MATCH (a:P)-[e:E]->(c)-[:E]->(b {k: e.w}) RETURN a.id AS x ORDER BY x': [2],
    'MATCH (a:P)-[:E]->(c)-[:E]->(b {k: a.k + 1}) RETURN count(DISTINCT a) AS x': [2],
    'MATCH (a:P) MATCH (b:P {k: a.k}) RETURN count(*) AS x': [8],
    'MATCH (a:P) MATCH (b:P)-[:E]->(c {k: a.k}) RETURN count(*) AS x': [6],
    'MATCH (a:P) MATCH (b:P)-[e:E WHERE e.w = a.id]->(c) RETURN count(*) AS x': [3],
    'MATCH (a:P) MATCH (b:P)-[:E]->(a {k: b.k}) RETURN a.id AS x ORDER BY x': [2, 4],
    'MATCH (a:P WHERE EXISTS { (a)-[:E]->() }) RETURN a.id AS x ORDER BY x': [1, 2, 3],
    'MATCH (a:P WHERE COUNT { (a)-[:E]->() } = 0) RETURN a.id AS x': [4],
    'MATCH (a:P) WHERE EXISTS { (a)-[:E]->(b WHERE b.k = a.k) } RETURN a.id AS x ORDER BY x': [
      1, 3,
    ],
  });

  for (const q of [
    'MATCH (a:P {k: zz}) RETURN a.id AS x',
    'MATCH (a:P WHERE a.k = zz) RETURN a.id AS x',
    'MATCH (a:P) MATCH (b:P WHERE b.k = zz) RETURN a.id AS x',
  ]) {
    test(`an unknown name is refused: ${q}`, () => {
      const { ts, native } = both([q]);
      expect(ts).toContain('`zz`');
      expect(native).toContain('`zz`');
    });
  }
});

suite('a CALL with no scope list sees no outer name', () => {
  agree({
    'MATCH (a:P) CALL { MATCH (a:P) RETURN a.id AS i } RETURN count(i) AS x': [16],
    'MATCH (a:P {id: 1}) CALL (a) { MATCH (a)-[:E]->(b) RETURN b.id AS i } RETURN i AS x': [2],
  });

  test('reading one is refused', () => {
    const { ts, native } = both([
      'MATCH (a:P) CALL { MATCH (b:P) WHERE b.k = a.k RETURN b.id AS i } RETURN i AS x',
    ]);
    expect(ts).toContain('`a`');
    expect(native).toContain('`a`');
  });
});
