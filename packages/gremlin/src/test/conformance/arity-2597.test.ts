import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor.js';
import { E, V, count, has, hasLabel, traversal, values } from '../../index.js';
import { eq } from '../../predicates.js';

/*
 * Item 2597: the arity pass on the ten label gates item 2596's reachability census cleared as LIVE,
 * and the two wrong answers it found.
 *
 * The census (2596) established which gates the suite enters at all; this is the pass it licenses —
 * `arr.slice(0, 1).some(…)`, read only the first label name, one gate at a time against the
 * package's 2934 tests. Put beside the census column, the table says which live gates have a
 * VACUOUS multi-name fixture:
 *
 *   gate                        always-false (2596)   arity (2597)
 *   dispatch's hasLabel (CTRL)          48                  6
 *   seededNodeValuesShortcut             8                  1
 *   vertexFiltersHold                    6                  0   <-- arity gap
 *   seededIdWalk                         6                  2
 *   seededNodeCountShortcut              5                  0   <-- arity gap, WRONG ANSWER
 *   startFilteredHopCount                4                  2
 *   edgeValuesShortcut                   3                  1
 *   edgeValuesWalk                       2                  0   <-- arity gap, WRONG ANSWER
 *   compileGates                         2                  1
 *   idSeededValuesShortcut               1                  0   <-- arity gap
 *
 * A zero in the second column on a gate the suite DOES enter is exactly rule (xcvii): the fixtures
 * that reach it name ONE label, so a first-name-only reader is correct on every one of them.
 *
 * TWO OF THE FOUR ARE PINNED HERE. The remaining two — `vertexFiltersHold` and
 * `idSeededValuesShortcut` — are NOT pinned and NOT cleared: the shapes tried
 * (`V().out('R','S').hasLabel('C','D').count()` and `V('a','b').hasLabel('A','B').values('v')`)
 * do not ENTER them, measured with the always-false gate, so they are a spelling question and not a
 * defect claim. The census says the suite enters both, so they are reachable.
 *
 * THE ORDER OF THE TWO STEPS IS PART OF THE FIRST FINDING, not noise:
 * `hasLabel('A','B').has('k', eq(1)).count()` routes through this rung and was wrong, while
 * `has('k', eq(1)).hasLabel('A','B').count()` takes a DIFFERENT route and was already correct. Both
 * spellings are kept below for that reason — equivalent spellings must agree, and here only one of
 * them could have been wrong.
 */
describe('item 2597: the arity pass on the census-cleared gates', () => {
  /** Disjoint labels on both the seeds and the edges, so the union of two names is the SUM. */
  const fixture = (): Graph => {
    const g = new Graph();
    const a = g.addVertex({ id: 'a', labels: ['A'], properties: { k: 1, v: 10 } });
    const b = g.addVertex({ id: 'b', labels: ['B'], properties: { k: 1, v: 20 } });
    const c = g.addVertex({ id: 'c', labels: ['C'], properties: { k: 2, v: 30 } });
    const d = g.addVertex({ id: 'd', labels: ['D'], properties: { k: 2, v: 40 } });

    g.addEdge({ from: a, to: c, labels: ['R'], properties: { k: 7 } });
    g.addEdge({ from: b, to: d, labels: ['S'], properties: { k: 8 } });

    return g;
  };

  test('a property-seeded count reads every hasLabel name', () => {
    const g = fixture();

    // The rung needs a REMOVABLE property-index seed; without the index it declines entirely.
    g.createIndex({ on: 'vertex', kind: 'hash', keys: ['k'] });

    const seeded = (...labels: string[]): unknown =>
      [...run(traversal(V(), hasLabel(...labels), has('k', eq(1)), count()), g)][0];

    expect([seeded('A'), seeded('B')]).toEqual([1, 1]);
    expect(seeded('A', 'B')).toBe(2);

    // The other order is a different route through the planner, and it was already correct — kept
    // so the two spellings are asserted to agree.
    const reversed = (...labels: string[]): unknown =>
      [...run(traversal(V(), has('k', eq(1)), hasLabel(...labels), count()), g)][0];

    expect(reversed('A', 'B')).toBe(2);
    expect(reversed('A')).toBe(1);
  });

  test('the fused edge-values walk reads every hasLabel name', () => {
    const g = fixture();
    const edgeValues = (...labels: string[]): unknown[] => [
      ...run(traversal(E(), hasLabel(...labels), values('k')), g),
    ];

    // Each edge label carries a DISTINCT value, so a reader that stops at the first name returns
    // the wrong LIST and not merely a shorter one.
    expect(edgeValues('R')).toEqual([7]);
    expect(edgeValues('S')).toEqual([8]);
    expect(edgeValues('R', 'S')).toEqual([7, 8]);
  });
});
