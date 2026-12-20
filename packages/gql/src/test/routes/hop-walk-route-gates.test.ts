import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { farDrivenFits } from '../../executor/match/hop-projection.ts';
import { farWalkFits, startWalkFits } from '../../executor/shortcuts.ts';

/*
 * Item 2626: three hop ROUTE GATES whose DECLINE no answer and no route assertion can see.
 *
 * A sixteen-arm sweep forced each of EIGHT chooser gates TRUE then FALSE, one full `packages/gql`
 * run per arm against 5,763 rows:
 *
 * ```text
 *   gate                            forced TRUE   forced FALSE
 *   ------------------------------------------------------------
 *   farDrivenFits                       202              0
 *   startWalkFits                       154              0
 *   farWalkFits                          94              0
 *   undirectedDegreeSumFits              38              1   <- item 1086's unit test
 *   endpointFoldBeatsRowWalk             10              8
 *   trailMinAdmissible                    7              4
 *   edgeDrivenBeatsNoCsrFallback          3              4
 *   heapBeatsSort                         3              2
 * ```
 *
 * **THE ASYMMETRY IS THE STRUCTURE, and item 1086 found it for ONE gate — this sweep shows it holds
 * for three more.** An ADMISSIBILITY gate forced TRUE makes an inner walk answer a shape it cannot
 * (94-202 rows), so that direction is heavily guarded; forced FALSE it merely declines to the
 * general path, which is answer-equivalent. `undirected-route-gate.test.ts` says it exactly: "BOTH
 * answer correctly … so choosing the tally where the degree sum would do is SLOW, never WRONG, and
 * no result-based test can tell them apart … THE OTHER DIRECTION NEEDS NO HELP HERE."
 *
 * **AND HERE A ROUTE ASSERTION CANNOT HELP EITHER, which is what this file adds over item 1086's.**
 * These three choose a walk DIRECTION inside an already-compiled rung: with each forced FALSE, a
 * probe over eight hop shapes found both the ANSWERS and the `compileLinear` route record
 * (`countShortcut`, `hopProjection`) completely unchanged. So the decision is observable only here.
 * The four two-way choosers in the table need none of this — both their directions already fail
 * rows, because both of their implementations answer.
 *
 * `perf-gate-needs-its-own-test`: extract the decision and assert the decision. All three were
 * private `const`s; item 2626 exported them, following the precedent of the five already exported.
 */

/** `bucketSumsAreSound` reads only `multiTypeEdgeCount`, so a bare graph is enough. */
const bare = (): Graph => new Graph();

type Pred = { fn: unknown; startVar?: string; farVar?: string; relVar?: string };

/** A `HopScan` with nothing constrained; each row below sets exactly what it is about. */
const scan = (over: Record<string, unknown>): never =>
  ({
    graph: bare(),
    params: {},
    pred: { fn: (): unknown => undefined } satisfies Pred as never,
    pa: undefined,
    pb: undefined,
    out: true,
    types: ['T'],
    ...over,
  }) as never;

const LABEL = { kind: 'label', name: 'P' } as never;
const INLINE = (() => true) as never;

describe('item 2626: the start-side and far-side walk gates', () => {
  test('a START constraint admits the start walk — predicate, inline OR label', () => {
    // Item 286: the LABEL alone is enough, and that is what let the unfiltered branch ask at all.
    // Its absence cost a `:S` row (four vertices, zero edges) 28.341 ms scanning 600,000 edges.
    expect(startWalkFits(scan({ pred: { fn: () => undefined, startVar: 'a' } }))).toBe(true);
    expect(startWalkFits(scan({ inNear: INLINE }))).toBe(true);
    expect(startWalkFits(scan({ pa: LABEL }))).toBe(true);

    // ANTI-VACUITY: with NOTHING constrained the gate declines, so the rows above are not just
    // reporting a predicate that says yes to everything.
    expect(startWalkFits(scan({}))).toBe(false);
  });

  test('the start walk refuses what it cannot see: a FAR or REL constraint', () => {
    // It sums bucket SIZES and never visits an edge or the far endpoint, so each of these would be
    // a WRONG answer rather than a slow one (items 637, and the far label likewise).
    expect(startWalkFits(scan({ pa: LABEL, pred: { fn: () => undefined, farVar: 'b' } }))).toBe(
      false,
    );
    expect(startWalkFits(scan({ pa: LABEL, pred: { fn: () => undefined, relVar: 'r' } }))).toBe(
      false,
    );
    expect(startWalkFits(scan({ pa: LABEL, inRel: INLINE }))).toBe(false);
    expect(startWalkFits(scan({ pa: LABEL, pb: LABEL }))).toBe(false);
    expect(startWalkFits(scan({ pa: LABEL, inFar: INLINE }))).toBe(false);
  });

  test('the FAR walk is the mirror — the far label ADMITS it where the start walk refuses', () => {
    expect(farWalkFits(scan({ pb: LABEL }))).toBe(true);
    expect(farWalkFits(scan({ inFar: INLINE }))).toBe(true);
    expect(farWalkFits(scan({ pred: { fn: () => undefined, farVar: 'b' } }))).toBe(true);

    // The mirror image of the rows above: a START constraint is what the far walk cannot see.
    expect(farWalkFits(scan({ pb: LABEL, pa: LABEL }))).toBe(false);
    expect(farWalkFits(scan({ pb: LABEL, inNear: INLINE }))).toBe(false);
    expect(farWalkFits(scan({ pb: LABEL, inRel: INLINE }))).toBe(false);
    expect(farWalkFits(scan({}))).toBe(false);
  });

  test('BOTH walks refuse only when TWO types AND a multi-type edge are present', () => {
    /*
     * `bucketSumsAreSound(types, n)` is `types?.length === 1 || multiTypeEdgeCount === 0`, so the
     * rule needs BOTH halves to bite — summing ONE bucket cannot double-count whatever the graph
     * holds. A first version of this row used one type and measured nothing; the full matrix is
     * asserted instead, because three of its four cells are the reason the fourth is safe.
     */
    const multi = new Graph();
    const a = multi.addVertex({ id: 'a', labels: ['P'], properties: {} });
    const b = multi.addVertex({ id: 'b', labels: ['P'], properties: {} });

    multi.addEdge({ id: 'e1', from: a, to: b, labels: ['T', 'U'], properties: {} });

    const cell = (types: string[], graph: Graph): [boolean, boolean] => [
      startWalkFits(scan({ pa: LABEL, types, graph })),
      farWalkFits(scan({ pb: LABEL, types, graph })),
    ];

    expect(cell(['T'], new Graph())).toEqual([true, true]);
    expect(cell(['T'], multi)).toEqual([true, true]);
    expect(cell(['T', 'U'], new Graph())).toEqual([true, true]);
    expect(cell(['T', 'U'], multi)).toEqual([false, false]);
  });
});

describe('item 2626: the far-DRIVEN projection gate', () => {
  const direct = { type: 'T' } as never;

  /** One `:P` and one `:Q`, so `:P` is SELECTIVE — an EMPTY graph makes every label vacuous. */
  const selective = (): Graph => {
    const g = new Graph();

    g.addVertex({ id: 'a', labels: ['P'], properties: {} });
    g.addVertex({ id: 'b', labels: ['Q'], properties: {} });

    return g;
  };

  test('it needs a direct hop, a far-side projection, and no selective start label', () => {
    expect(farDrivenFits(selective(), direct, false, undefined)).toBe(true);

    // Each of the three conditions, alone, declines.
    expect(farDrivenFits(selective(), undefined, false, undefined)).toBe(false);
    expect(farDrivenFits(selective(), direct, true, undefined)).toBe(false);
    expect(farDrivenFits(selective(), direct, false, LABEL)).toBe(false);
  });

  test('a VACUOUS start label admits it, which is the whole point of the label check', () => {
    // Every vertex carries `:P`, so the label selects nothing and the far-driven walk is sound.
    const vacuous = new Graph();

    vacuous.addVertex({ id: 'a', labels: ['P'], properties: {} });
    vacuous.addVertex({ id: 'b', labels: ['P'], properties: {} });

    expect(farDrivenFits(vacuous, direct, false, LABEL)).toBe(true);

    // THE CONTROL: one vertex without the label makes it selective again. And note an EMPTY graph
    // makes EVERY label vacuous, which is why no row here uses one.
    expect(farDrivenFits(selective(), direct, false, LABEL)).toBe(false);
  });
});
