import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { run } from '../../executor.js';
import { V, both, count, hasLabel, out } from '../../steps.js';
import { traversal } from '../../traversal.js';

/*
 * Item 2595: the two fast-path survivors item 2594 could not clear. An always-false gate in each
 * left every probe answer unchanged there, which proved the rungs were never ENTERED rather than
 * that they were covered. Both are now settled, in opposite directions.
 *
 * ONE IS A LIVE WRONG ANSWER, and the entry condition is why 2594's probe missed it:
 * `bothChainCount` answers "a hop chain containing at least one `both`" (item 1091's own words) and
 * only for a chain of TWO OR MORE hops, so `hasLabel('A','B').out('R').count()` — what 2594 tried —
 * routes elsewhere entirely. Give it a `both` chain and its `hasLabel` filter loop runs: with the
 * arity mutant (`step.labels.slice(0, 1).some(…)`) `hasLabel('A','B').both('R').both('R').count()`
 * answered 2 where the engine answers 4, and the mixed `out`+`both` chain answered 2 against 3.
 * An always-false gate in the same place answered 0 for both, which is how entry was proved.
 *
 * THE OTHER IS DEAD CODE, now removed rather than tested: `nodeValuesDedupeWalk`'s `labels`
 * parameter had exactly one caller, `nodeValuesDedupeShortcut`, which REFUSES a `hasLabel` outright
 * for the measured 2.3x regression its comment records — so `undefined` was passed every time. See
 * the note left in its place.
 *
 * THE LABELS ARE DISJOINT, which is what makes the count identity below mean "both labels were
 * read": `hasLabel('A','B')` must equal `hasLabel('A')` + `hasLabel('B')`, and a reader that kept
 * only the first would return the `A` count alone.
 */
describe('item 2595: a both-chain count reads every hasLabel name', () => {
  const chain = (): Graph => {
    const g = new Graph();
    const a = g.addVertex({ labels: ['A'], properties: {} });
    const b = g.addVertex({ labels: ['B'], properties: {} });
    const c = g.addVertex({ labels: ['C'], properties: {} });

    g.addEdge({ from: a, to: b, labels: ['R'] });
    g.addEdge({ from: b, to: c, labels: ['R'] });

    return g;
  };

  const counted = (t: ReturnType<typeof traversal>, g: Graph): unknown => [...run(t, g)][0];

  test('a two-hop both chain sums both label names', () => {
    const g = chain();
    const onlyA = counted(traversal(V(), hasLabel('A'), both('R'), both('R'), count()), g);
    const onlyB = counted(traversal(V(), hasLabel('B'), both('R'), both('R'), count()), g);
    const either = counted(traversal(V(), hasLabel('A', 'B'), both('R'), both('R'), count()), g);

    // The labels are disjoint, so the union's count is the sum — the identity a first-label-only
    // reader cannot satisfy (it would answer `onlyA`, which is 2).
    expect([onlyA, onlyB]).toEqual([2, 2]);
    expect(either).toBe(4);
    expect(either).toBe((onlyA as number) + (onlyB as number));
  });

  test('a mixed out+both chain reads them too', () => {
    const g = chain();

    // `out` then `both` is a DIFFERENT arithmetic from `both.both` (TinkerPop 3.7.3 settles it:
    // `both.out` 8 against `out.both` 6 on the item-1091 fixture), so this is a second route
    // through the same filter loop rather than a restatement of the row above.
    expect(counted(traversal(V(), hasLabel('A', 'B'), out('R'), both('R'), count()), g)).toBe(3);
    expect(counted(traversal(V(), hasLabel('A'), out('R'), both('R'), count()), g)).toBe(2);
  });

  test('a ONE-hop both chain does not route here, and is asserted so the rows above stay honest', () => {
    const g = chain();

    // `bothChainCount` wants two hops. This answer is produced elsewhere, and the arity mutant left
    // it at 3 — recorded so a future reader does not mistake it for coverage of the loop above.
    expect(counted(traversal(V(), hasLabel('A', 'B'), both('R'), count()), g)).toBe(3);
  });
});
