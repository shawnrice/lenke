/*
 * Item 2599: the GQL label-VACUITY census — the first census on this engine, and its one gap.
 *
 * The Gremlin census (items 2596-2598) asked "does any suite notice if this gate always says no?".
 * A vacuity gate needs the OPPOSITE mutant: declining a fast path is answer-equivalent by design, so
 * the wrong-answer direction is the gate CLAIMING ITS SHORTCUT APPLIES. One mutant per helper in
 * `executor/labels.ts`, each against the package's 5674 tests:
 *
 *   vacuousLabel claims every plain label VACUOUS ("drop the test")     334 fail
 *   effectiveLabel DROPS every label                                    128 fail
 *   emptyLabel claims every plain label EMPTY ("drop the query")         72 fail
 *   anyEmptyLabel reads only the FIRST label (arity)                      0 fail   <-- THE GAP
 *
 * The three strong columns are the scale control: this family is heavily exercised, which is exactly
 * why the fourth result is worth something.
 *
 * `anyEmptyLabel` has TWO call sites, both in `shortcuts.ts`, and both pass a LIST — four labels for
 * the three-hop count (line 3205) and three for the mid-labelled chain (3487). A first-element-only
 * read therefore misses an empty label in positions 2-4.
 *
 * **AND THAT CANNOT BE A WRONG ANSWER, WHICH IS THE WHOLE REASON IT WENT UNTESTED.** Missing the
 * empty label only means the guard does not fire: execution proceeds, the label still filters
 * downstream (an EMPTY label is not VACUOUS, so `effectiveLabel` keeps it), and the count is still
 * 0 — just discovered by sweeping the graph instead of in O(1). `empty-label-shortcircuit.test.ts`
 * covers the two-hop spelling through `query`, and no query test of any spelling can see this one.
 *
 * So the repo's rule for an answer-equivalent route applies: extract the arithmetic as a pure
 * function and unit-test it. `anyEmptyLabel` already IS one — it was simply never called from a
 * test. The rows below call it directly with the empty label in each position, and the query rows
 * beside them cover the two SHAPES with the empty label last, which nothing else does.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { anyEmptyLabel } from '../../executor/labels.js';
import { query } from '../../index.js';

/** A 3-cycle of `:P`; `:Nope` is carried by nobody, `:Q` by one vertex. */
const build = (): Graph => {
  const g = new Graph();
  const vs = [0, 1, 2].map((i) =>
    g.addVertex({ id: `v${i}`, labels: i === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } }),
  );

  for (const i of [0, 1, 2]) {
    g.addEdge({ id: `e${i}`, from: vs[i], to: vs[(i + 1) % 3], labels: ['E'], properties: {} });
  }

  return g;
};

const label = (name: string) => ({ kind: 'label', name }) as const;

describe('item 2599: anyEmptyLabel reads the whole list', () => {
  test('an empty label is found in EVERY position, not just the first', () => {
    const g = build();
    const present = label('P');
    const absent = label('Nope');

    // The call sites pass four and three labels, so every position up to the fourth matters.
    expect(anyEmptyLabel(g, [absent, present, present, present])).toBe(true);
    expect(anyEmptyLabel(g, [present, absent, present, present])).toBe(true);
    expect(anyEmptyLabel(g, [present, present, absent, present])).toBe(true);
    expect(anyEmptyLabel(g, [present, present, present, absent])).toBe(true);

    // `undefined` is an ABSENT label expression, not an empty one, and must not trip the guard.
    expect(anyEmptyLabel(g, [present, undefined, present, undefined])).toBe(false);
    expect(anyEmptyLabel(g, [undefined, undefined, undefined, absent])).toBe(true);
  });

  test('the guard is not vacuous — a list of real labels says false', () => {
    const g = build();

    // Without this row the one above passes against a function that always returns true.
    expect(anyEmptyLabel(g, [label('P'), label('Q'), label('P'), label('Q')])).toBe(false);
    expect(anyEmptyLabel(g, [])).toBe(false);
  });

  test('the two SHAPES answer 0 with the empty label LAST', () => {
    const g = build();
    const c = (q: string): number => Number((query(g, q)[0] as { c: number }).c);

    // Both routes answer 0 — the guard only decides HOW. These cover the shapes, which is what
    // the pure rows above cannot do.
    expect(c('MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(d:Nope) RETURN count(*) AS c')).toBe(0);
    expect(c('MATCH (a:P)-[:E]->(b:P)-[:E]->(c:Nope) RETURN count(*) AS c')).toBe(0);

    // And the same shapes with every label present are NOT zero, or the rows above prove nothing.
    expect(c('MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(d:P) RETURN count(*) AS c')).toBe(3);
    expect(c('MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P) RETURN count(*) AS c')).toBe(3);
  });
});
