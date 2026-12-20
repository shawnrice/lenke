import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

/*
 * Item 2623: the var-length count's THREE implementations, checked against each other.
 *
 * Item 2622's instrument (rule cxxxi): when one rung holds two implementations of the same answer,
 * forcing the chooser makes each check the other, with no ground truth needed. `var-length-count.ts`
 * holds THREE — a `max <= 2` closed form, a level recurrence with trail corrections, and a
 * per-source frontier walk — behind two choosers, `takesTheLevelRecurrence` and
 * `perSourceAdmissible` (plus `perSourceBudget`, which abandons an attempt mid-flight).
 *
 * **WHAT THE ORACLE FOUND, on the twelve shapes below:**
 *
 * ```text
 *   chooser forced                                        counts that MOVED
 *   ---------------------------------------------------------------------------
 *   takesTheLevelRecurrence -> false (the max<=2 form)     EIGHT of twelve
 *   its `!spec.isTrail` clause dropped (caps walks at 4)   the two depth-5 WALKS
 *   its trail bound 4 -> 3                                 the {1,4} TRAIL
 *   perSourceAdmissible -> true, -> false, budget -> 0      NONE
 * ```
 *
 * **THE PER-SOURCE ROUTE AND THE RECURRENCE AGREE ON EVERY SHAPE**, including with the budget
 * forced to 0 so every attempt abandons mid-flight and falls back. That is the equivalence the
 * file's design rests on, and it was asserted nowhere. (The fixture has 5 vertices and one seeded
 * source, so `sources * 8 <= vertices` is naturally FALSE — forcing the gate TRUE is what makes the
 * per-source route run at all here.)
 *
 * **AND A STALE DOCSTRING, CORRECTED IN THIS ITEM.** `takesTheLevelRecurrence` described "THE
 * `spec.max === 3` CLAUSE" and stated "a TRAIL at 4 or more: still refused". The clause reads
 * `spec.max <= 4` and a depth-4 TRAIL *does* take the recurrence: lowering the bound to 3 moves the
 * `{1,4}` trail count from 21 to 13.
 *
 * **ONE ATTRIBUTION TRAP WORTH RECORDING.** That same docstring says a mutant dropping
 * `!spec.isTrail` SURVIVES. It does not — it caps walks at depth 4 and a depth-5 walk moves from 46
 * to 14. The survival claim is about the clause of the SAME TEXT in `varLengthDegreeCount`, a
 * different function in the same file. Two identical conditions, opposite coverage (rule cxi), and
 * the only way to tell was to mutate each separately.
 */

/** Five `:P` vertices: a self-loop, a 2-cycle and a branch, so walk and trail counts differ. */
const fixture = (): Graph => {
  const g = new Graph();
  const v: Record<string, ReturnType<Graph['addVertex']>> = {};

  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    v[id] = g.addVertex({ id, labels: ['P'], properties: { k: id } });
  }

  let n = 0;
  const link = (from: string, to: string): void => {
    n += 1;
    g.addEdge({ id: `e${n}`, from: v[from], to: v[to], labels: ['E'], properties: {} });
  };

  link('a', 'b');
  link('b', 'c');
  link('c', 'b'); // a 2-cycle b <-> c
  link('c', 'd');
  link('d', 'd'); // a self-loop
  link('b', 'e');

  return g;
};

const count = (q: string): unknown => query(fixture(), q);

describe('item 2623: the var-length count routes agree', () => {
  test('THE LEVEL RECURRENCE answers depth 3+, and the max<=2 closed form cannot', () => {
    // Forcing `takesTheLevelRecurrence` false moves every one of these to the number in the
    // comment — the `max <= 2` closed form applied to a depth it was never derived for.
    expect(count('MATCH (a:P)-[:E]->{1,3}(b) RETURN count(*) AS c')).toEqual([{ c: 18 }]); // 13
    expect(count('MATCH (a:P)-[:E]->{3}(b) RETURN count(*) AS c')).toEqual([{ c: 5 }]); // 7
    expect(count('MATCH (a:P)-[:E]->{1,4}(b) RETURN count(*) AS c')).toEqual([{ c: 21 }]); // 13
    expect(count('MATCH WALK (a:P)-[:E]->{1,3}(b) RETURN count(*) AS c')).toEqual([{ c: 23 }]); // 14
    expect(count('MATCH WALK (a:P)-[:E]->{1,4}(b) RETURN count(*) AS c')).toEqual([{ c: 34 }]); // 14
    expect(count("MATCH (a:P {k: 'a'})-[:E]->{1,3}(b) RETURN count(*) AS c")).toEqual([{ c: 5 }]); // 3
    expect(count("MATCH WALK (a:P {k: 'a'})-[:E]->{1,4}(b) RETURN count(*) AS c")).toEqual([
      { c: 8 },
    ]); // 3
    expect(count("MATCH (a:P)-[:E]->{1,3}(b:P {k: 'd'}) RETURN count(*) AS c")).toEqual([{ c: 7 }]); // 4
  });

  test('a depth-4 TRAIL takes the recurrence, which its docstring used to deny', () => {
    // Lowering the trail bound from 4 to 3 moves this from 21 to 13.
    expect(count('MATCH (a:P)-[:E]->{1,4}(b) RETURN count(*) AS c')).toEqual([{ c: 21 }]);
    // Depth 3 is the shape `reusedTrailsAt3`'s four-term correction was derived for.
    expect(count('MATCH (a:P)-[:E]->{1,3}(b) RETURN count(*) AS c')).toEqual([{ c: 18 }]);
  });

  test('a WALK is admitted at ANY depth — `!spec.isTrail` is load-bearing here', () => {
    // Dropping that clause caps walks at `max <= 4`, moving these from 46 and 12 to 14 and 8.
    expect(count('MATCH WALK (a:P)-[:E]->{1,5}(b) RETURN count(*) AS c')).toEqual([{ c: 46 }]);
    expect(count('MATCH WALK (a:P)-[:E]->{5}(b) RETURN count(*) AS c')).toEqual([{ c: 12 }]);
  });

  test('the max<=2 closed form and ACYCLIC are UNAFFECTED by the chooser', () => {
    // The control: these two answer the same under every forcing above, so a mutant that moved
    // everything would not pass this file.
    expect(count('MATCH (a:P)-[:E]->{1,2}(b) RETURN count(*) AS c')).toEqual([{ c: 13 }]);
    expect(count('MATCH ACYCLIC (a:P)-[:E]->{1,3}(b) RETURN count(*) AS c')).toEqual([{ c: 10 }]);
  });

  test('WALK, TRAIL and ACYCLIC genuinely disagree, so the fixture can tell routes apart', () => {
    // Without this the numbers above could be mode-insensitive and prove nothing. 23 / 18 / 10.
    const walk = count('MATCH WALK (a:P)-[:E]->{1,3}(b) RETURN count(*) AS c');
    const trail = count('MATCH (a:P)-[:E]->{1,3}(b) RETURN count(*) AS c');
    const acyclic = count('MATCH ACYCLIC (a:P)-[:E]->{1,3}(b) RETURN count(*) AS c');

    expect([walk, trail, acyclic]).toEqual([[{ c: 23 }], [{ c: 18 }], [{ c: 10 }]]);
  });
});
