import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor.js';
import { eq } from '../../predicates.js';
import { V, count, dedupe, has, hasLabel, out, values } from '../../steps.js';
import { traversal } from '../../traversal.js';

/*
 * Item 2598: the last two arity gaps from item 2597's table, and both are wrong answers. The whole
 * tick was spent on WHICH QUERY, not on whether the gates were broken — rule (ci), and this time the
 * answer came from the CALL SITES rather than the docstrings.
 *
 * `vertexFiltersHold` has SEVEN call sites, and FIVE of them pass a `.rest` list — the filters AFTER
 * the first in a run, because the first is handled separately (a leading `hasLabel` becomes a SEED
 * when seedable). So a multi-name `hasLabel` reaches the loop only when it is NOT first in its run,
 * which `V().out('R','S').hasLabel('C','D').count()` — item 2597's attempt — can never satisfy. Of
 * the three `.rest`/lead shapes tried here only ONE enters:
 *
 *   query                                                        engine   arity   always-false
 *   out(R,S).has(k,2).hasLabel(C,D).dedupe().count()                2       1          0
 *   out(R,S).out(S).has(k,3).hasLabel(E,F).count()                  2       2          2   (elsewhere)
 *   has(k,1).hasLabel(A,B).out(R,S).count()                         2       2          2   (elsewhere)
 *
 * The entering one is `filteredDistinctHopCount`'s `far.rest` — item 1613's 76.5x rung, which needs
 * the `dedupe` as well as the second filter. The other two take different routes and were already
 * correct, which is why they stay below as controls.
 *
 * `idSeededValuesShortcut`'s gate is inside its EAGER ONE-ID BRANCH (`ids.length === 1`, item 1660's
 * 1.9x), so TWO ids never reach it — they go to `seededIdWalk`, whose arity the suite already covers
 * (2 failures at 2597). One id, with the vertex's real label named SECOND:
 *
 *   V('b').hasLabel('A','B').values('v')    [20]    arity []    always-false []
 *
 * Seventeen live wrong answers now, and the four arity gaps item 2597's census table flagged are all
 * closed.
 */
describe('item 2598: the two arity gaps that needed the right spelling', () => {
  /** Two 2-hop chains, every vertex its own label, so any union of two names is the SUM. */
  const fixture = (): Graph => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['A'], properties: { k: 1, v: 10 } });
    const b = g.addVertex({ id: 'b', labels: ['B'], properties: { k: 1, v: 20 } });
    const c = g.addVertex({ id: 'c', labels: ['C'], properties: { k: 2, v: 30 } });
    const d = g.addVertex({ id: 'd', labels: ['D'], properties: { k: 2, v: 40 } });
    const e = g.addVertex({ id: 'e', labels: ['E'], properties: { k: 3, v: 50 } });
    const f = g.addVertex({ id: 'f', labels: ['F'], properties: { k: 3, v: 60 } });

    g.addEdge({ from: a, to: c, labels: ['R'] });
    g.addEdge({ from: b, to: d, labels: ['S'] });
    g.addEdge({ from: c, to: e, labels: ['S'] });
    g.addEdge({ from: d, to: f, labels: ['S'] });

    return g;
  };

  test('a filtered distinct-hop count reads every name of a NON-LEADING hasLabel', () => {
    const g = fixture();
    const distinct = (...labels: string[]): unknown =>
      [
        ...run(
          traversal(V(), out('R', 'S'), has('k', eq(2)), hasLabel(...labels), dedupe(), count()),
          g,
        ),
      ][0];

    expect([distinct('C'), distinct('D')]).toEqual([1, 1]);
    expect(distinct('C', 'D')).toBe(2);
  });

  test('the two shapes that take OTHER routes agree with it', () => {
    const g = fixture();
    const trailing = (...labels: string[]): unknown =>
      [
        ...run(
          traversal(V(), out('R', 'S'), out('S'), has('k', eq(3)), hasLabel(...labels), count()),
          g,
        ),
      ][0];
    const lead = (...labels: string[]): unknown =>
      [...run(traversal(V(), has('k', eq(1)), hasLabel(...labels), out('R', 'S'), count()), g)][0];

    // Neither enters `vertexFiltersHold` — measured with an always-false gate, not assumed — so
    // these are equivalent-spelling controls rather than coverage of the loop above.
    expect([trailing('E'), trailing('F')]).toEqual([1, 1]);
    expect(trailing('E', 'F')).toBe(2);
    expect([lead('A'), lead('B')]).toEqual([1, 1]);
    expect(lead('A', 'B')).toBe(2);
  });

  test('the ONE-ID point lookup reads every hasLabel name', () => {
    const g = fixture();
    const oneId = (...labels: string[]): unknown[] => [
      ...run(traversal(V('b'), hasLabel(...labels), values('v')), g),
    ];

    // 'A' is ABSENT from this vertex and named FIRST, so a reader that stops there returns nothing.
    expect(oneId('A', 'B')).toEqual([20]);
    expect(oneId('B')).toEqual([20]);
    expect(oneId('A')).toEqual([]);

    // TWO ids take the walk instead of the eager branch — the gate under test is not even reached.
    expect([...run(traversal(V('a', 'b'), hasLabel('A', 'B'), values('v')), g)]).toEqual([10, 20]);
  });
});
