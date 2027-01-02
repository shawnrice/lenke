// Runs one GQL text in both engines, on the same small graph, and says how they differ.
import { Graph } from '@lenke/core';
import { query } from '@lenke/gql';

import { createFfiEngineBackend } from '../../backend-ffi-engine.js';
import { NATIVE_LIB } from '../../conformance-harness.js';
import { graphFromNdjson } from '../../graph.js';

/** Four nodes that carry most of the labels and keys the suites use, and `Tag`, whose `k` is unique. */
const SETUP = `INSERT
  (a:Person&P&N&A&User {id: 1, n: 1, k: 1, x: 1, v: 1, w: 2, age: 30, name: 'ann', m: {a: 4}}),
  (b:Person&P&N&B {id: 2, n: 2, k: 1, x: 2, v: 2, age: 40, name: 'bob'}),
  (c:Person&P&N&C {id: 3, n: 3, k: 2, x: 3, age: 20, name: 'cat'}),
  (d:Post&T&M&D {id: 4, n: 4, k: 2, title: 't'}),
  (a)-[:KNOWS {w: 1, since: 1}]->(b), (b)-[:KNOWS {w: 2, since: 2}]->(c),
  (a)-[:E {w: 1}]->(b), (b)-[:E {w: 2}]->(c), (c)-[:E {w: 3}]->(d),
  (a)-[:R {w: 1}]->(b), (b)-[:R {w: 3}]->(c), (c)-[:R {w: 3}]->(a), (c)-[:LIKES {w: 5}]->(d)`;

type Row = Record<string, unknown>;

const isObject = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);

/** An element without the ids, which each engine makes up for itself, and every object's keys in one order. */
const plain = (_key: string, v: unknown): unknown => {
  if (!isObject(v)) {
    return v;
  }

  const element = 'labels' in v;
  const entries = Object.entries(v).filter(
    ([k]) => !(element && (k === 'id' || k === 'from' || k === 'to')),
  );

  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
};

/** The rows as a multiset. */
const canonical = (rows: Iterable<unknown>): string =>
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- JSON makes a row of either engine a plain object
  (JSON.parse(JSON.stringify([...rows])) as unknown[])
    .map((row) => JSON.stringify(row, plain))
    .sort()
    .join('\n');

type Run = (text: string, params?: Record<string, unknown>) => Iterable<unknown>;

const contents = (run: Run): string =>
  `${canonical(run('MATCH (n) RETURN n'))}\n${canonical(run('MATCH (a)-[e]->(b) RETURN e, a.id AS f, b.id AS t'))}`;

const WRITES = /\b(?:INSERT|SET|REMOVE|DELETE|_MERGE|writeProperty)\b/i;
/** What a run decides for itself: the clock, and ids. */
const OWN_VALUE = /\brand|current_|now\(|element_id|local_?time|zoned/i;
export const TRANSACTION = /^\s*(?:START|COMMIT|ROLLBACK)\b/i;

/** One line for how the two engines differ on `text`, or nothing. */
export type Compare = (text: string) => { what: string; error: string } | undefined;

export const comparer = (): {
  compare: Compare;
  /** How many texts both engines gave rows for, both gave none for, and both refused. */
  answered: () => { rows: number; nothing: number; refused: number };
  free: () => void;
} => {
  const counts = { rows: 0, nothing: 0, refused: 0 };
  const backend = createFfiEngineBackend(NATIVE_LIB);
  let ts: Run;
  let native: Run;
  let free: (() => void) | undefined;

  const reset = (): void => {
    free?.();
    const graph = new Graph();
    const handle = graphFromNdjson(backend, '');
    ts = (text, params) => query(graph, text, params) as Iterable<unknown>;
    native = (text, params) => handle.query(text, params);
    free = () => handle.free();
    graph.createUniqueConstraint('Tag', 'k');
    handle.createUniqueConstraint('Tag', 'k');
    Array.from(ts(SETUP));
    native(SETUP);
  };

  reset();

  const answer = (run: Run, text: string, params: Record<string, unknown>) => {
    try {
      return { rows: canonical(run(text, params)), error: '' };
    } catch (e) {
      return { rows: undefined, error: (e as Error).message };
    }
  };

  const compare: Compare = (text) => {
    const params = Object.fromEntries([...text.matchAll(/\$(\w+)/g)].map((m) => [m[1], 1]));
    const a = answer(ts, text, params);
    const b = answer(native, text, params);
    const error = a.error || b.error;
    let what = '';

    if (a.error !== '' && b.error !== '') {
      counts.refused += 1;
    } else {
      counts[a.rows === '' ? 'nothing' : 'rows'] += 1;
    }

    if (a.error === '' && b.error !== '') {
      what = `only native refuses: ${b.error}`;
    } else if (a.error !== '' && b.error === '') {
      what = `only TypeScript refuses: ${a.error}`;
    } else if (a.rows !== b.rows && !OWN_VALUE.test(text)) {
      what = `rows differ\n    ts     ${a.rows?.slice(0, 300)}\n    native ${b.rows?.slice(0, 300)}`;
    }

    if (WRITES.test(text)) {
      if (what === '' && !OWN_VALUE.test(text) && contents(ts) !== contents(native)) {
        what = 'the graphs differ afterwards';
      }

      reset();
    }

    return what === '' ? undefined : { what, error };
  };

  return { compare, answered: () => counts, free: () => free?.() };
};

/** The rows of the last of `steps`, in each engine, on a fresh graph. An earlier step may be refused. */
export const rowsIn = (steps: readonly string[]): { ts: unknown; native: unknown } => {
  const graph = new Graph();
  const handle = graphFromNdjson(createFfiEngineBackend(NATIVE_LIB), '');
  const last = (run: Run): unknown => {
    let out: unknown;

    for (const step of [SETUP, ...steps]) {
      try {
        // oxlint-disable-next-line unicorn/prefer-structured-clone -- JSON makes a row of either engine a plain object
        out = JSON.parse(JSON.stringify([...run(step)]));
      } catch (e) {
        out = (e as Error).message;
      }
    }

    return out;
  };

  try {
    return {
      ts: last((text) => query(graph, text) as Iterable<unknown>),
      native: last((text) => handle.query(text)),
    };
  } finally {
    handle.free();
  }
};
