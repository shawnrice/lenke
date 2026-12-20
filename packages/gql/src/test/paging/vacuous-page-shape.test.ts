import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { dropVacuousPage } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2609: `dropVacuousPage` — seven mutants, all unguarded, and TWO of its four gates are
 * correctness guards rather than cost ones.
 *
 * The pass removes a `page` clause that pages NOTHING (no `LIMIT`, no non-zero `OFFSET`) when the
 * sort it carries cannot be observed, which puts the query back on the clause shapes the detectors
 * recognize. It is the sixth of item 2601's eight unwired-in-silence passes; now exported.
 * Disabling the WHOLE body failed ZERO of the suite's 5712 rows (rule cxiii), so all seven
 * conjuncts were unguarded by construction.
 *
 * **ITS TWO INTERESTING GATES, AND WHAT EACH COSTS.** The fixture inserts `k` as 3, 1, 4, 2, so the
 * scan order and the sorted order differ — without that, the row-order witness is invisible.
 *
 *   gate                  query                                            pristine → mutant
 *   oneOrderFreeRow       MATCH (n:T) ORDER BY n.k RETURN n.k AS c         [1,2,3,4] → [3,1,4,2]
 *   faultFreeSortKey      MATCH (n:T) ORDER BY 1/(n.k-3) RETURN count(*)   RAISES    → [{c:4}]
 *
 * The first is the ROW-ORDER CONTRACT: an unordered result is a multiset in this engine, but row
 * order under an EXPLICIT `ORDER BY` is contracted, so dropping the sort before a multi-row
 * projection returns the rows in scan order — the one thing the query asked not to happen.
 *
 * The second is a WRONG ANSWER in the error direction: the sort key is evaluated even though its
 * order cannot be seen, so a key that divides by zero must still raise. Drop the check and the
 * query answers 4 where it should fail — the same shape of hazard as `foldPageIntoReturn`'s fault
 * refusal (item 1056), in the opposite direction: there folding made a query raise that should
 * answer, here dropping makes a query answer that should raise.
 */
type Clause = { kind?: string };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

const kinds = (cs: readonly Clause[]): string => cs.map((c) => c?.kind ?? '?').join(',');

const after = (q: string): string => kinds(dropVacuousPage(clausesOf(q) as never));

/** `k` inserted 3, 1, 4, 2 — scan order and sorted order DIFFER, which the order witness needs. */
const fixture = (): Graph => {
  const g = new Graph();

  for (const n of [3, 1, 4, 2]) {
    g.addVertex({ id: `v${n}`, labels: ['T'], properties: { k: n } });
  }

  return g;
};

describe('item 2609: dropVacuousPage', () => {
  test('it drops a page that pages nothing before a single-row aggregate', () => {
    expect(after('MATCH (n:T) ORDER BY n.k RETURN count(*) AS c')).toBe('match,return');
    // An explicit `OFFSET 0` pages nothing either — the zero half of the skip test.
    expect(after('MATCH (n:T) ORDER BY n.k OFFSET 0 RETURN count(*) AS c')).toBe('match,return');
    expect(query(fixture(), 'MATCH (n:T) ORDER BY n.k RETURN count(*) AS c')).toEqual([{ c: 4 }]);
  });

  test('a LIMIT or a NON-ZERO OFFSET means the page is not vacuous', () => {
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN count(*) AS c')).toBe(
      'match,page,return',
    );
    expect(after('MATCH (n:T) ORDER BY n.k OFFSET 1 RETURN count(*) AS c')).toBe(
      'match,page,return',
    );
    expect(query(fixture(), 'MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN count(*) AS c')).toEqual([
      { c: 2 },
    ]);
    expect(query(fixture(), 'MATCH (n:T) ORDER BY n.k OFFSET 1 RETURN count(*) AS c')).toEqual([
      { c: 3 },
    ]);
  });

  test('THE ROW-ORDER CONTRACT: a multi-row projection keeps its sort', () => {
    const rows = 'MATCH (n:T) ORDER BY n.k RETURN n.k AS c';

    expect(after(rows)).toBe('match,page,return');
    // Sorted, not scan order — the fixture inserts 3, 1, 4, 2.
    expect(query(fixture(), rows)).toEqual([{ c: 1 }, { c: 2 }, { c: 3 }, { c: 4 }]);

    // DISTINCT and a grouped projection are multi-row too.
    expect(after('MATCH (n:T) ORDER BY n.k RETURN DISTINCT n.k AS c')).toBe('match,page,return');
    expect(after('MATCH (n:T) ORDER BY n.k RETURN count(*) AS c GROUP BY n.k')).toBe(
      'match,page,return',
    );
    expect(query(fixture(), 'MATCH (n:T) ORDER BY n.k RETURN DISTINCT n.k AS c')).toEqual([
      { c: 1 },
      { c: 2 },
      { c: 3 },
      { c: 4 },
    ]);
  });

  test('THE FAULT GUARD: a sort key that raises must still raise', () => {
    const faulting = 'MATCH (n:T) ORDER BY 1 / (n.k - 3) RETURN count(*) AS c';

    expect(after(faulting)).toBe('match,page,return');
    expect(() => query(fixture(), faulting)).toThrow(/division by zero/);

    // THE ANTI-VACUITY ROW, and it measured something I had assumed wrong: `faultFreeSortKey` is
    // CONSERVATIVE — even `n.k + 1` is kept, so only the plainest keys (a bare property read, as in
    // the first test) qualify. The gate is therefore not vacuous in either direction: a property
    // read drops, arithmetic does not.
    expect(after('MATCH (n:T) ORDER BY n.k + 1 RETURN count(*) AS c')).toBe('match,page,return');
    expect(query(fixture(), 'MATCH (n:T) ORDER BY n.k + 1 RETURN count(*) AS c')).toEqual([
      { c: 4 },
    ]);
    expect(after('MATCH (n:T) ORDER BY n.k RETURN count(*) AS c')).toBe('match,return');
  });

  test('a page with NO sort keys is dropped, and a non-page clause passes through', () => {
    // No sorts, and an `OFFSET 0` that pages nothing: the clause carries no information at all, so
    // it goes regardless of what follows. (`LIMIT 0` is a different clause — it pages.)
    //
    // THE EARLY `continue` FOR AN EMPTY SORT LIST IS REDUNDANT, and no row can isolate it (rule
    // cx): with it removed the clause falls through to the gates below, where `[].every(…)` is
    // VACUOUSLY TRUE and `oneOrderFreeRow` holds for a bare aggregate, so it is dropped on that
    // path instead. It is an early exit, not a guard.
    expect(after('MATCH (n:T) OFFSET 0 RETURN count(*) AS c')).toBe('match,return');
    expect(after('MATCH (n:T) LIMIT 0 RETURN count(*) AS c')).toBe('match,page,return');

    // A vacuous page NOT followed by a `RETURN` is kept — the pass only reasons about the
    // projection that immediately follows, and a `WITH` or a `FILTER` in between is a shape it
    // does not analyse.
    expect(after('MATCH (n:T) ORDER BY n.k WITH n AS m RETURN count(*) AS c')).toBe(
      'match,page,with,return',
    );
    expect(after('MATCH (n:T) ORDER BY n.k FILTER n.k > 0 RETURN count(*) AS c')).toBe(
      'match,page,filter,return',
    );

    // And the pass is a filter over the clause list, so everything else is untouched.
    expect(after('MATCH (n:T) RETURN count(*) AS c')).toBe('match,return');
    expect(after('MATCH (n:T) WITH n AS m MATCH (m) RETURN count(*) AS c')).toBe(
      'match,with,match,return',
    );
  });
});
