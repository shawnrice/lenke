import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor.js';
import { V, count, has, hasLabel, out, traversal } from '../../index.js';
import { eq } from '../../predicates.js';

/*
 * Item 2596: the FAST-PATH REACHABILITY CENSUS, and the two wrong answers it ended in.
 *
 * The census is one always-false gate (`[].some(…)`) per label gate in the Gremlin executor, run
 * against the package's 2932 tests. A gate whose always-false form fails NOTHING is in a rung the
 * suite never enters, so no mutant of it means anything; a gate that fails something is live. All
 * twelve:
 *
 *   dispatch's hasLabel (CONTROL)        48 fail      seededNodeValuesShortcut      8 fail
 *   vertexFiltersHold                     6           seededIdWalk                  6
 *   seededNodeCountShortcut               5           startFilteredHopCount         4
 *   edgeValuesShortcut                    3           edgeValuesWalk                2
 *   compileGates                          2           idSeededValuesShortcut        1
 *   hopChainCountUncached                 0  <-- UNREACHED      bothFilteredHopCount   0  <-- UNREACHED
 *
 * THE TWO ZEROES WERE NOT DEAD CODE. Following item 2595's rule — when a rung is unreached, read its
 * own definition for the shape it wants — `bothFilteredHopCount`'s docstring spells its shape out in
 * its first line: `V().hasLabel(L).has(x, p).out(T).has(k, q).count()`, "filters on BOTH sides of
 * the hop". `hopChainCountUncached` is `hopChainCount`'s body behind a memo, so it wants a HOP CHAIN
 * (two or more hops) carrying a non-vacuous `hasLabel` — the `out.out` sibling of the `both.both`
 * shape item 2595 found. With those two shapes:
 *
 *   query                                                  engine   arity mutant   always-false
 *   hasLabel('A','B').out('R').out('R').count()                2           1              0
 *   hasLabel('A','B').has(x,1).out('R').has(k,9).count()       2           1              0
 *   hasLabel('A').out('R').out('R').count()                    1           1              1
 *   hasLabel('A').has(x,1).out('R').has(k,9).count()           1           1              1
 *
 * Both multi-label rows are live WRONG ANSWERS; both single-label rows are unmoved by either mutant,
 * which is why the suite could not see them. The fixture gives each label its OWN two-hop chain
 * (A->C->D and B->E->F) so both contribute and the union is the SUM — the identity a
 * first-label-only reader cannot satisfy.
 *
 * THE ARITY PASS ON THE TEN LIVE GATES IS STILL OPEN; this item covers only the two the census
 * flagged as unreached.
 */
describe('item 2596: a counted hop chain reads every hasLabel name', () => {
  const twoChains = (): Graph => {
    const g = new Graph();
    const a = g.addVertex({ labels: ['A'], properties: { x: 1, k: 9 } });
    const b = g.addVertex({ labels: ['B'], properties: { x: 1, k: 9 } });
    const c = g.addVertex({ labels: ['C'], properties: { x: 1, k: 9 } });
    const d = g.addVertex({ labels: ['D'], properties: { x: 1, k: 9 } });
    const e = g.addVertex({ labels: ['E'], properties: { x: 1, k: 9 } });
    const f = g.addVertex({ labels: ['F'], properties: { x: 1, k: 9 } });

    g.addEdge({ from: a, to: c, labels: ['R'] });
    g.addEdge({ from: c, to: d, labels: ['R'] });
    g.addEdge({ from: b, to: e, labels: ['R'] });
    g.addEdge({ from: e, to: f, labels: ['R'] });

    return g;
  };

  const counted = (t: ReturnType<typeof traversal>, g: Graph): unknown => [...run(t, g)][0];

  test('a two-hop out chain (hopChainCountUncached) sums both label names', () => {
    const g = twoChains();
    const onlyA = counted(traversal(V(), hasLabel('A'), out('R'), out('R'), count()), g);
    const onlyB = counted(traversal(V(), hasLabel('B'), out('R'), out('R'), count()), g);
    const either = counted(traversal(V(), hasLabel('A', 'B'), out('R'), out('R'), count()), g);

    expect([onlyA, onlyB]).toEqual([1, 1]);
    expect(either).toBe((onlyA as number) + (onlyB as number));
    expect(either).toBe(2);
  });

  test('filters on BOTH sides of one hop (bothFilteredHopCount) read both label names', () => {
    const g = twoChains();
    const both = (...labels: string[]): unknown =>
      counted(
        traversal(V(), hasLabel(...labels), has('x', eq(1)), out('R'), has('k', eq(9)), count()),
        g,
      );

    // This is the shape the rung's own docstring names: a start filter, the hop, and a far filter.
    expect(both('A')).toBe(1);
    expect(both('B')).toBe(1);
    expect(both('A', 'B')).toBe(2);
  });
});
