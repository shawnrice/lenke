import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { dropPassThroughWith } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2603: the SHAPE of `dropPassThroughWith`, a 35x lever with no test of its own.
 *
 * Item 2601's unwiring census found eight clause rewrites that could be deleted from `PASSES` with
 * the whole suite staying green. This is the most valuable of the eight: a `WITH` that projects only
 * already-bound variables blocks every hop shortcut behind it, and eliding it measured **261.28 ms
 * against 7.36** for the same question spelled with two adjacent `MATCH` clauses (item 2203). `NEXT`
 * is the same mechanism, because `parseNextChain` desugars each pre-`NEXT` `RETURN` into a `WITH`.
 *
 * Item 2601 pinned that the pass is WIRED. Nothing pinned WHAT IT DOES — the function had zero test
 * mentions, and its refusal set is the whole correctness argument: a `WITH` that NARROWS scope, or
 * carries a `WHERE`, or dedupes, or pages, or renames, or computes, is NOT a no-op, and eliding one
 * would change the answer. So these rows read the CLAUSE LIST, which is the only way to tell "the
 * rewrite fired" from "both spellings happen to agree".
 *
 * Measured first, then asserted (the probe printed each shape's before -> after kinds).
 */
type Clause = { kind?: string };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

const kinds = (cs: readonly Clause[]): string => cs.map((c) => c?.kind ?? '?').join(',');

const after = (q: string): string => kinds(dropPassThroughWith(clausesOf(q) as never));

describe('item 2603: dropPassThroughWith, read structurally', () => {
  test('it ELIDES a pass-through WITH, including the `WITH *` spelling', () => {
    expect(after('MATCH (a:P) WITH a MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toBe(
      'match,match,return',
    );
    expect(after('MATCH (a:P) WITH * MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toBe(
      'match,match,return',
    );

    // TWO pass-through `WITH`s in one query both go, and the second one is the harder case: its
    // bound set has grown to {a, b} by the time the pass reaches it.
    expect(after('MATCH (a:P) WITH a MATCH (a)-[:T]->(b) WITH a, b RETURN count(*) AS c')).toBe(
      'match,match,return',
    );
  });

  test('every clause in the refusal set keeps its WITH', () => {
    const kept = 'match,with,match,return';

    // NARROWING is the dangerous one the docstring singles out: `b` is bound before the `WITH a`,
    // so eliding it would leave `b` visible to the later clause.
    expect(after('MATCH (a:P)-[:T]->(b) WITH a MATCH (a)-[:T]->(c) RETURN count(*) AS c')).toBe(
      kept,
    );
    // A `WHERE` on the `WITH` filters the carried rows — four existing tests caught the first
    // version of this gate, which never read the field.
    expect(after('MATCH (a:P) WITH a WHERE a.n > 1 MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toBe(
      kept,
    );
    expect(after('MATCH (a:P) WITH DISTINCT a MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toBe(
      kept,
    );
    expect(after('MATCH (a:P) WITH a ORDER BY a.n MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toBe(
      kept,
    );
    expect(after('MATCH (a:P) WITH a LIMIT 3 MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toBe(kept);
    expect(after('MATCH (a:P) WITH a SKIP 1 MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toBe(kept);
    // An ALIAS renames a column; a non-`var` expression computes a value.
    expect(after('MATCH (a:P) WITH a AS z MATCH (z)-[:T]->(b) RETURN count(*) AS c')).toBe(kept);
    expect(after('MATCH (a:P) WITH a.n AS n RETURN n')).toBe('match,with,return');
  });

  test('on the FIRST refusal it stops, and a later pass-through WITH is kept too', () => {
    // After an unknown projection the bound set is no longer derivable from the `MATCH` clauses, so
    // the pass hands back everything from the refusal onward — including a `WITH a` it would
    // otherwise have elided.
    expect(
      after('MATCH (a:P) WITH a WHERE a.n > 1 WITH a MATCH (a)-[:T]->(b) RETURN count(*) AS c'),
    ).toBe('match,with,with,match,return');
  });

  test('the TRAILING-WITH guard rests on the PARSER, and both halves are asserted', () => {
    // The guard exists because eliding a trailing `WITH` would leave no clause to carry the output.
    // Through the parser that shape is unreachable — which makes the guard defence in depth rather
    // than load-bearing, and THAT is the claim worth pinning (a parser change would make it
    // load-bearing again).
    expect(() => parse('MATCH (a:P) WITH a')).toThrow(/must end in RETURN or FINISH/);

    // Reached by slicing the `RETURN` off a parsed list: the guard refuses, as it must.
    const trailing = clausesOf('MATCH (a:P) WITH a RETURN a').slice(0, 2);

    expect(kinds(trailing)).toBe('match,with');
    expect(after('MATCH (a:P) WITH a RETURN a')).toBe('match,return');
    expect(kinds(dropPassThroughWith(trailing as never))).toBe('match,with');
  });

  test('the NARROWING refusal is a WRONG-ANSWER guard, with a witness', () => {
    /*
     * The clause-level rows above catch a lost refusal, but this one is observable in the ANSWER,
     * and item 2603 measured it: `WITH a` RELEASES `b`, so a later `(b)` is a FRESH variable that
     * scans every node. Elide the `WITH` and `b` is still bound, which CONSTRAINS the later pattern
     * — 9 rows become 1. Nothing in the suite's 5682 rows covered this before (the narrowing mutant
     * failed 0 of them), and that is the whole reason this test exists.
     */
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['P'], properties: { n: 1 } });
    const b = g.addVertex({ id: 'b', labels: ['P'], properties: { n: 2 } });
    const c = g.addVertex({ id: 'c', labels: ['P'], properties: { n: 3 } });

    g.addEdge({ id: 'e1', from: a, to: b, labels: ['T'], properties: {} });
    g.addEdge({ id: 'e2', from: a, to: c, labels: ['T'], properties: {} });
    g.addEdge({ id: 'e3', from: b, to: c, labels: ['T'], properties: {} });

    // Three rows from the first pattern, each paired with all three `T` edges: 3 x 3 = 9.
    expect(
      query(g, 'MATCH (a:P)-[:T]->(b) WITH a MATCH (b)-[:T]->(x) RETURN count(*) AS c'),
    ).toEqual([{ c: 9 }]);
    expect(
      query(g, 'MATCH (a:P)-[:T]->(b) WITH a MATCH (b)-[:T]->(x) RETURN x.n AS xn ORDER BY xn'),
    ).toHaveLength(9);

    // The CONTROL: where the `WITH` really is a no-op, the elided spelling must agree with it —
    // the equivalence the whole 35x lever rests on.
    expect(query(g, 'MATCH (a:P) WITH a MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toEqual(
      query(g, 'MATCH (a:P) MATCH (a)-[:T]->(b) RETURN count(*) AS c'),
    );

    // And the scope narrowing itself is still enforced: `b` is gone after `WITH a`.
    expect(() =>
      query(g, 'MATCH (a:P)-[:T]->(b) WITH a MATCH (a)-[:T]->(c) RETURN b.n AS bn'),
    ).toThrow(/`b` is not defined/);
  });
});
