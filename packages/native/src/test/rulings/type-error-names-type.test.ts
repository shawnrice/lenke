/**
 * A GQL type error NAMES THE ARGUMENT'S ACTUAL TYPE, and both engines name it identically (owner ruling 2026-12-13,
 * Q6). The messages used to be hardcoded — `upper([1])` said "a number is not coerced" about a list, and every
 * numeric function said "a string is not coerced" whatever it got.
 *
 * Each row runs on BOTH engines and asserts the full message text, so a type added to one engine's `typeName` /
 * `type_name` and not the other fails here rather than in a user's error log. The two are kept in lockstep by hand
 * (`packages/gql/src/executor/scalars.ts`, `crates/lenke-engine/src/exec/scalar.rs`).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { query as tsQuery } from '@lenke/gql';
import { deserialize as tsDeserialize } from '@lenke/serialization';

import { nativeBackend, nativeReady } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

const NDJSON = [
  '{"type":"node","id":"1","labels":["T"],"properties":{"n":3}}',
  '{"type":"node","id":"2","labels":["T"],"properties":{"n":7}}',
  '{"type":"edge","id":"e1","labels":["E"],"from":"1","to":"2","properties":{}}',
].join('\n');

/** [query, the exact message both engines must raise]. */
const ROWS: Array<[string, string]> = [
  ['RETURN upper(1) AS x', 'upper() requires a string (got a number)'],
  ['RETURN upper([1]) AS x', 'upper() requires a string (got a list)'],
  ['RETURN upper(true) AS x', 'upper() requires a string (got a boolean)'],
  ['RETURN upper({a: 1}) AS x', 'upper() requires a string (got a map)'],
  ["RETURN upper(date('2020-01-01')) AS x", 'upper() requires a string (got a date)'],
  ["RETURN upper(local_time('08:30:00')) AS x", 'upper() requires a string (got a local time)'],
  [
    "RETURN upper(local_datetime('2020-01-01T08:30:00')) AS x",
    'upper() requires a string (got a local datetime)',
  ],
  ["RETURN upper(duration('P1D')) AS x", 'upper() requires a string (got a duration)'],
  ["RETURN replace(1, 'a', 'b') AS x", 'replace() requires a string (got a number)'],
  ["RETURN starts_with('a', [1]) AS x", 'starts_with() requires a string (got a list)'],
  ["RETURN left('abc', 'x') AS x", 'left() requires a number (got a string)'],
  ["RETURN substring('abc', 1, true) AS x", 'substring() requires a number (got a boolean)'],
  ["RETURN sqrt('x') AS x", 'sqrt() requires a number (got a string)'],
  ['RETURN abs([1]) AS x', 'abs() requires a number (got a list)'],
  ['RETURN size(1) AS x', 'size() requires a string or list (got a number)'],
  // ELEMENTS (item 3708): natively an element used to reach a scalar function as its dense id, a NUMBER.
  ['MATCH (t:T {n: 3}) RETURN upper(t) AS x', 'upper() requires a string (got a node)'],
  ['MATCH ()-[e:E]->() RETURN upper(e) AS x', 'upper() requires a string (got an edge)'],
  ['MATCH (t:T {n: 3}) RETURN abs(t) AS x', 'abs() requires a number (got a node)'],
  ['MATCH (t:T {n: 3}) RETURN power(t, 2) AS x', 'power() requires a number (got a node)'],
  ['MATCH ()-[e:E]->() RETURN sqrt(e) AS x', 'sqrt() requires a number (got an edge)'],
  ['MATCH (t:T {n: 3}) RETURN t + 1 AS x', 'arithmetic requires a number, got a node'],
  ['MATCH (t:T {n: 3}) RETURN 1 - t AS x', 'arithmetic requires a number, got a node'],
];

/**
 * [query, the rows both engines must return]. Item 3708: these ANSWERED natively with the element's internal dense
 * id — `to_string(n)` was "0", `coalesce(n, 1)` was 0, `to_integer(n)` was 0 — where TS gives the element id, the
 * element, and null. They are wrong answers, not messages, so they are compared as values.
 */
const VALUE_ROWS: Array<[string, Array<Record<string, unknown>>]> = [
  ['MATCH (t:T {n: 3}) RETURN to_string(t) AS x', [{ x: '1' }]],
  ['MATCH ()-[e:E]->() RETURN to_string(e) AS x', [{ x: 'e1' }]],
  ['MATCH (t:T {n: 3}) RETURN element_id(coalesce(t, 1)) AS x', [{ x: '1' }]],
  ['MATCH (t:T {n: 3}) RETURN element_id(coalesce(null, t)) AS x', [{ x: '1' }]],
  ['MATCH (t:T {n: 3}) RETURN to_integer(t) AS x', [{ x: null }]],
  ['MATCH (t:T {n: 3}) RETURN to_float(t) AS x', [{ x: null }]],
];

const suite = nativeReady ? describe : describe.skip;

const messageOf = (f: () => unknown): string => {
  try {
    f();
  } catch (error) {
    return (error as Error).message;
  }

  return '(no error)';
};

suite('a type error names the actual type, identically in both engines (Q6)', () => {
  const nativeGraph = graphFromNdjson(nativeBackend(), NDJSON);
  const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

  for (const [text, message] of ROWS) {
    test(text, () => {
      const ts = messageOf(() => tsQuery(tsGraph, text));
      const native = messageOf(() => nativeGraph.query(text));

      expect(ts).toContain(message);
      expect(native).toContain(message);
    });
  }
});

suite('an element passed to a scalar function is an element, in both engines (item 3708)', () => {
  const nativeGraph = graphFromNdjson(nativeBackend(), NDJSON);
  const tsGraph = tsDeserialize(NDJSON, 'ndjson', new Graph());

  for (const [text, rows] of VALUE_ROWS) {
    test(text, () => {
      expect(tsQuery(tsGraph, text)).toEqual(rows);
      expect(nativeGraph.query(text)).toEqual(rows);
    });
  }
});
