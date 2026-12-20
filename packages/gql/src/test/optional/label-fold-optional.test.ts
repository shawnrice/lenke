import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { foldLabelTestsIntoPatterns } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2611: `foldLabelTestsIntoPatterns`' OPTIONAL exclusion — written twice, and EACH COPY ALONE
 * IS INVISIBLE because the other refuses first.
 *
 * The pass folds `WHERE n IS LABELED A` into the pattern as `(n:A)`, which is what lets the rungs
 * select on `pred.fn === alwaysTrue`. It excludes `OPTIONAL MATCH`, and the code says why: "the one
 * exclusion that is about a question rather than a mechanism: moving a filter into an OPTIONAL
 * pattern changes which rows are PRESERVED with nulls, and item 1226's `OPTIONAL MATCH` conformance
 * decision is still open. An optimization must not be the thing that settles it."
 *
 * **TWO MEASUREMENTS THAT DISAGREED, AND THE DIFFERENCE IS THE POINT.** Item 2601 unwired this pass
 * from `PASSES` and 1 row failed; item 2611 disabled its BODY and 7 failed. Both are correct: six of
 * the seven are in `label-test-fold.test.ts`, which calls the pass DIRECTLY, so the body-disable
 * measures BEHAVIOUR + WIRING while the unwiring measures WIRING ALONE. Their difference is the
 * direct-call coverage, and the gap between them is rule (cvii) quantified for one pass.
 *
 * **THE EXCLUSION IS WRITTEN TWICE — a pre-scan and the map — AND EACH MUTANT ALONE FAILS NOTHING:**
 *
 *   drop it from the map only          0 of 5723   (the pre-scan still refuses, so nothing folds)
 *   drop it from the pre-scan only     0           (the map still refuses)
 *   drop BOTH                          1           (the fold happens, one row notices)
 *
 * So the pair guarded itself and neither copy was individually asserted — the mutual-masking shape
 * of rule (cx). **The two copies are NOT equally testable, and measuring that is this file's result:**
 * the MAP copy is load-bearing and the row below now catches its removal (a clause list that passes
 * the pre-scan leaves the map as the only thing that can refuse), while **the PRE-SCAN copy is a pure
 * EARLY EXIT and cannot be isolated at all** — delete its exclusion and the pre-scan merely says
 * "foldable", after which the map refuses the optional clause anyway. Same shape as item 2609's
 * empty-sort `continue`: an optimization, not a guard.
 *
 * On the shapes tried, folding into an OPTIONAL was answer-EQUIVALENT (the label test and the
 * pattern label both apply inside the optional), which is consistent with the comment: the exclusion
 * exists because item 1226's question is open, not because a divergence was measured. These rows
 * therefore assert the CLAUSE SHAPE, which is the only place the decision is visible.
 */
type Clause = { kind?: string; optional?: boolean; where?: unknown };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

/** Which clauses still carry a `WHERE` — the fold's whole observable. */
const wheres = (cs: readonly Clause[]): string =>
  cs
    .map((c) =>
      c?.kind === 'match'
        ? `match${c.optional === true ? '?' : ''}:where=${c.where !== undefined}`
        : (c?.kind ?? '?'),
    )
    .join(',');

const after = (q: string): string => wheres(foldLabelTestsIntoPatterns(clausesOf(q) as never));

const fixture = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { n: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['R'], properties: { n: 2 } });
  const q = g.addVertex({ id: 'q', labels: ['P', 'Q'], properties: { n: 3 } });

  g.addVertex({ id: 'lone', labels: ['P'], properties: { n: 4 } });
  // `a`'s only neighbour is NOT `:Q`; `q`'s is.
  g.addEdge({ id: 'e1', from: a, to: b, labels: ['E'], properties: {} });
  g.addEdge({ id: 'e2', from: q, to: q, labels: ['E'], properties: {} });

  return g;
};

describe('item 2611: the OPTIONAL exclusion, both copies', () => {
  test('the CONTROL: a non-optional clause folds its label test away', () => {
    expect(after('MATCH (a:P)-[:E]->(b) WHERE b IS LABELED Q RETURN count(*) AS c')).toBe(
      'match:where=false,return',
    );
    expect(
      query(fixture(), 'MATCH (a:P)-[:E]->(b) WHERE b IS LABELED Q RETURN count(*) AS c'),
    ).toEqual([{ c: 1 }]);
  });

  test('an OPTIONAL-only list folds nothing — the pre-scan exits early, the map would refuse anyway', () => {
    // No non-optional clause carries a `WHERE`, so the pre-scan returns the list untouched. Dropping
    // its exclusion changes nothing (the map still refuses), which is why this row is a behaviour
    // assertion rather than a guard for that copy.
    const q = 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) WHERE b IS LABELED Q RETURN count(*) AS c';

    expect(after(q)).toBe('match:where=false,match?:where=true,return');
    expect(query(fixture(), q)).toEqual([{ c: 3 }]);
  });

  test('THE MAP copy: a list that passes the pre-scan still refuses the optional clause', () => {
    // The FIRST match is non-optional and foldable, so the pre-scan says yes and every clause is
    // handed to the map — which must still leave the optional one alone. Without this row the map's
    // exclusion can be deleted and nothing fails.
    const q =
      'MATCH (a:P)-[:E]->(x) WHERE x IS LABELED Q OPTIONAL MATCH (a)-[:E]->(b) WHERE b IS LABELED R RETURN count(*) AS c';
    const folded = after(q);

    expect(folded).toBe('match:where=false,match?:where=true,return');
    // And the answer is unchanged by the fold that DID happen on the first clause.
    expect(query(fixture(), q)).toEqual([{ c: 1 }]);
  });

  test('the ANTI-VACUITY row: an optional clause with a NON-label WHERE is also left alone', () => {
    // Not a label test at all, so this one would be kept even without the exclusion — it is here so
    // the two rows above cannot be satisfied by a pass that refuses everything.
    const q = 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) WHERE b.n > 1 RETURN count(*) AS c';

    expect(after(q)).toBe('match:where=false,match?:where=true,return');
    expect(query(fixture(), q)).toEqual([{ c: 3 }]);
  });
});
