import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

/*
 * Item 2593: the arity sweep's TS twin. `parser.ts` builds every list the same way —
 * `[parseX()]` then `while (check('comma')) { advance(); arr.push(parseX()); }` — 25 such
 * loops, so the arity mutant is uniform: parse the element and DISCARD it. Nine were run
 * and TWO survived with ZERO of 5672 failures, both wrong answers:
 *
 *   the SELECT-statement's ORDER BY key list        0 fail   <-- fixed here
 *   the REMOVE item list                            0 fail   <-- fixed here
 *   RETURN's ORDER BY                              16 fail
 *   the MATCH-statement's ORDER BY                  2 fail
 *   GROUP BY, both clause positions                 2 fail each
 *   SET item list                                   1 fail
 *   multi-pattern MATCH                            21 fail
 *   CONTROL: RETURN item list                     618 fail
 *
 * THAT IS THE SAME SHAPE THE RUST PARSER HAD (item 2592): three ORDER BY parse paths, one
 * well covered and the others not. The clause position is what changes, and coverage does
 * not follow the syntax.
 *
 * A MULTI-KEY SORT WHOSE FIRST KEY IS UNIQUE CANNOT SEE ANY LATER KEY, so each row below
 * ties on the first key and is compared against the ONE-key order with `not.toEqual`. What
 * the one-key order IS stays unasserted: the order through a tie is implementation-dependent.
 */
describe('item 2593: the TS parser reads every element of a list', () => {
  const tied = (): Graph => {
    const g = new Graph();

    // Insertion order disagrees with `nm` order INSIDE each `grp` group, which is what
    // makes the second sort key observable at all.
    for (const [grp, nm] of [
      [1, 'b'],
      [2, 'd'],
      [1, 'a'],
      [2, 'c'],
    ] as [number, string][]) {
      g.addVertex({ labels: ['P'], properties: { grp, nm } });
    }

    return g;
  };

  test("a SELECT statement's ORDER BY reads every sort key", () => {
    const g = tied();
    const names = (q: string): unknown[] => [...query(g, q)].map((r) => (r as { n: unknown }).n);
    const want = ['a', 'b', 'c', 'd'];

    expect(names('SELECT p.grp AS g, p.nm AS n FROM MATCH (p:P) ORDER BY g, n')).toEqual(want);
    // The same two keys as expressions rather than output aliases — one parse path, two
    // spellings, and both must read the second key.
    expect(names('SELECT p.grp AS g, p.nm AS n FROM MATCH (p:P) ORDER BY p.grp, p.nm')).toEqual(
      want,
    );
    // The fixture's own property: the first key alone does NOT settle the order.
    expect(names('SELECT p.grp AS g, p.nm AS n FROM MATCH (p:P) ORDER BY g')).not.toEqual(want);
  });

  test('a REMOVE clause removes every item it was given', () => {
    const g = tied();

    expect([...query(g, 'MATCH (p:P) REMOVE p.grp, p.nm RETURN count(*) AS c')]).toEqual([
      { c: 4 },
    ]);
    // Both keys gone on every row. Reading a removed property yields null, so the control
    // below is what separates "both were removed" from "the row was always null".
    expect([...query(g, 'MATCH (p:P) RETURN p.grp AS g, p.nm AS n')]).toEqual([
      { g: null, n: null },
      { g: null, n: null },
      { g: null, n: null },
      { g: null, n: null },
    ]);

    const one = tied();

    expect([...query(one, 'MATCH (p:P) REMOVE p.grp RETURN count(*) AS c')]).toEqual([{ c: 4 }]);
    expect(
      [...query(one, 'MATCH (p:P) RETURN p.nm AS n')].every(
        (r) => (r as { n: unknown }).n !== null,
      ),
    ).toBe(true);
  });
});
