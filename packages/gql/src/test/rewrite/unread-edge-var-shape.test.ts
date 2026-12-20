import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { dropUnreadEdgeVar } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2604: `dropUnreadEdgeVar`'s refusal set, SIX conjuncts of which nothing asserted — and one
 * of those six is a WRONG ANSWER that drops a whole pattern.
 *
 * The function carries the note "EXPORTED FOR ITS OWN TEST … a route choice is answer-equivalent",
 * and it has one (`drop-unread-edge-var.test.ts`), plus an optional-match variant. Item 2601 still
 * found it unwiring from `PASSES` with zero failures, and dropping its thirteen refusal conjuncts
 * one at a time shows the same shape from the inside. Left column: the three focused files. Right:
 * the whole 5687-row suite.
 *
 *   conjunct                                           focused   full suite
 *   the core `nameIsUnread` check                         6          -
 *   the item-487 rel-var/node-name COLLISION guard        2          -
 *   the `rel.where` gate                                  2          -
 *   the item-2498 NODE-LEVEL `WHERE` guard                1          -
 *   the un-quantified multi-segment gate                  1          -
 *   the `hopFrom` gate                                     1          -
 *   the rel-properties gate                                1          -
 *   the `nested` gate                                      0          0
 *   the `subpathWhere` gate                                0          0
 *   the `innerQ` gate                                      0          0
 *   the `unitRest` gate                                    0          0
 *   the SINGLE-PATTERN gate                                0          0   <-- WRONG ANSWER
 *   the NON-EMPTY-TAIL gate                                0          0
 *
 * **THE SINGLE-PATTERN GATE IS NOT A ROUTE CHOICE.** The rewrite rebuilds the clause as
 * `patterns: [pattern]` — ONE pattern, the first. With the gate gone, a comma-separated second
 * pattern is silently DISCARDED:
 *
 *   MATCH (x:P)-[e:T]->(y), (z:P) RETURN count(*)      6 pristine, 2 with the gate dropped
 *
 * Three vertices and two `T` edges: two hops times three `(z:P)` rows is 6, and losing the second
 * pattern leaves the two hops alone. Nothing in the suite saw it.
 *
 * **THE OTHER FIVE ZEROES ARE REDUNDANT, AND EACH RESTS ON A DIFFERENT CLAIM (rule cv).** Printed
 * from the AST: `((x)-[e:T]->{1,2}(y)){1,2}` carries `hopFrom` AND `innerQ`, so the `hopFrom` gate
 * (which IS guarded) refuses first — the same chain item 2600 found for `unitRest`/`subpathWhere`.
 * A doubly-parenthesized `( ((x)-[e:T]->(y)){1,2} ){1,2}` sets `nested` and leaves the OUTER
 * segment's `rel.variable` UNDEFINED, so the first conjunct refuses instead. And the non-empty-tail
 * gate is unreachable through the parser, exactly like item 2603's trailing-`WITH` guard.
 */
type Seg = { rel: { variable?: string }; hopFrom?: unknown; nested?: unknown; innerQ?: unknown };
type Clause = { kind?: string; patterns?: { segments: Seg[] }[] };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

const patternsOf = (cs: readonly Clause[]): { segments: Seg[] }[] =>
  cs.filter((c) => c?.kind === 'match').flatMap((c) => c.patterns ?? []);

const relVars = (cs: readonly Clause[]): string =>
  patternsOf(cs)
    .map((p) => p.segments.map((s) => s.rel.variable ?? '-').join('/'))
    .join(' | ');

const fixture = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { n: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: { n: 2 } });
  const c = g.addVertex({ id: 'c', labels: ['P'], properties: { n: 3 } });

  g.addEdge({ id: 'e1', from: a, to: b, labels: ['T'], properties: {} });
  g.addEdge({ id: 'e2', from: b, to: c, labels: ['T'], properties: {} });

  return g;
};

describe('item 2604: dropUnreadEdgeVar keeps every pattern', () => {
  test('it drops an unread rel variable on the single-pattern shape', () => {
    const cs = clausesOf('MATCH (x:P)-[e:T]->(y) RETURN count(*) AS c');

    expect(relVars(cs)).toBe('e');
    expect(relVars(dropUnreadEdgeVar(cs as never) as never)).toBe('-');
  });

  test('a SECOND comma pattern is never discarded — the wrong answer, with a witness', () => {
    const q = 'MATCH (x:P)-[e:T]->(y), (z:P) RETURN count(*) AS c';
    const cs = clausesOf(q);

    // The clause-level claim: the rewrite must REFUSE, because it rebuilds `patterns` as a
    // single-element list and would otherwise lose everything after the first pattern.
    expect(patternsOf(cs)).toHaveLength(2);
    expect(patternsOf(dropUnreadEdgeVar(cs as never) as never)).toHaveLength(2);
    expect(relVars(dropUnreadEdgeVar(cs as never) as never)).toBe('e | ');

    // And the answer-level witness: two hops times three `(z:P)` rows.
    expect(query(fixture(), q)).toEqual([{ c: 6 }]);
  });

  test('the five redundant gates rest on OTHER conjuncts, and those claims are asserted here', () => {
    // `innerQ` comes with `hopFrom`, so the guarded `hopFrom` conjunct refuses first.
    const inner = patternsOf(clausesOf('MATCH ((x)-[e:T]->{1,2}(y)){1,2} RETURN count(*) AS c'));

    expect(inner).toHaveLength(1);
    expect(inner[0].segments[0].innerQ).toBeDefined();
    expect(inner[0].segments[0].hopFrom).toBeDefined();

    // A NESTED subpath leaves the outer segment's rel variable undefined, so the FIRST conjunct
    // refuses — `hopFrom` is explicitly unused on that shape (see `ast.ts`).
    const nested = patternsOf(
      clausesOf('MATCH ( ((x)-[e:T]->(y)){1,2} ){1,2} RETURN count(*) AS c'),
    );

    expect(nested[0].segments[0].nested).toBeDefined();
    expect(nested[0].segments[0].rel.variable).toBeUndefined();
    expect(nested[0].segments[0].hopFrom).toBeUndefined();
  });

  test('the NON-EMPTY-TAIL gate rests on the parser, and both halves are asserted', () => {
    // A `MATCH` with nothing after it does not parse, so the gate is defence in depth.
    expect(() => parse('MATCH (x:P)-[e:T]->(y)')).toThrow(/must end in RETURN or FINISH/);

    // Reached by slicing the `RETURN` off: the gate refuses, as it must — with no tail there is no
    // clause whose reads could prove the variable unread.
    const headless = clausesOf('MATCH (x:P)-[e:T]->(y) RETURN count(*) AS c').slice(0, 1);

    expect(relVars(dropUnreadEdgeVar(headless as never) as never)).toBe('e');
  });
});
