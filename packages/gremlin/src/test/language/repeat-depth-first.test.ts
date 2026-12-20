/*
 * Depth-first `repeat()` (owner ruling 2026-12-13, item 2476's question).
 *
 * `repeatStep` walks depth first in batches of `DFS_BATCH` (256) traversers when the body cannot tell the
 * difference, and keeps the breadth-first loop when it can. EVERY GRAPH HERE IS WIDER THAN ONE BATCH, and that is
 * the point: on a graph narrower than 256 each batch is a whole level, the depth-first walk emits exactly the
 * breadth-first order, and a test cannot tell the two apart. The pre-existing suite was all narrow — 126 of its
 * tests reach the depth-first route, and every one passed with the walk made deliberately wrong-order (batch 1)
 * except two order pins.
 *
 * So each answer is checked against an ORACLE THAT DOES NOT USE `repeat` (an explicit hop chain, or a union of
 * them), compared as a MULTISET: walk order is not contracted (decided 2026-11-22), and depth-first changes it.
 *
 * IMPORTS COME FROM `./index.js`, THE SOURCE — a test importing the built dist cannot witness a source mutation.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import { ErrorCode } from '@lenke/errors';

import {
  V,
  count,
  dedupe,
  eq,
  filter,
  has,
  id,
  is,
  loops,
  neq,
  out,
  pipe,
  repeat,
  run,
  traversal,
  union,
} from '../../index.js';

/** 1,200 vertices, out-degree 3, targets from an xorshift split on the repeat index (CLAUDE.md: never `(a*k+b) % N`). */
const wide = (): Graph => {
  const g = new Graph();
  const n = 1200;
  const vs = [];

  for (let i = 0; i < n; i += 1) {
    vs.push(g.addVertex({ id: `v${i}`, labels: ['P'], properties: { k: i % 7 } }));
  }

  let s = 0x2545f491;

  for (let i = 0; i < n; i += 1) {
    for (let r = 0; r < 3; r += 1) {
      s ^= s << 13;
      s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5;
      s >>>= 0;
      g.addEdge({ id: `e${i}_${r}`, from: vs[i], to: vs[s % n], labels: ['T'] });
    }
  }

  return g;
};

const G = wide();

const ids = (plan: unknown): string[] =>
  [...run(plan as Parameters<typeof run>[0], G)].map(String).sort();

describe('depth-first repeat() over a graph wider than one batch', () => {
  test('the fixture branches: its edges reach many distinct targets', () => {
    // A degenerate generator (every edge of a vertex on ONE target) would make every oracle below trivially agree.
    const targets = new Set(ids(traversal(V(), out(), id())));

    expect(targets.size).toBeGreaterThan(700);
  });

  test('times(3) is the three-hop chain', () => {
    const got = ids(traversal(V(), repeat(out()).times(3), id()));

    expect(got.length).toBe(1200 * 27);
    expect(got).toEqual(ids(traversal(V(), out(), out(), out(), id())));
  });

  test('emit().times(3) is every body output: hops 1, 2 and 3', () => {
    expect(ids(traversal(V(), repeat(out()).emit().times(3), id()))).toEqual(
      ids(traversal(V(), union(out(), pipe(out(), out()), pipe(out(), out(), out())), id())),
    );
  });

  test('emitBefore().times(2) is the input plus hops 1 and 2', () => {
    expect(ids(traversal(V(), repeat(out()).emitBefore().times(2), id()))).toEqual(
      ids(traversal(V(), union(pipe(), out(), pipe(out(), out())), id())),
    );
  });

  test('a filtered emit keeps only the matching body outputs', () => {
    expect(
      ids(
        traversal(
          V(),
          repeat(out())
            .emit(has('k', eq(3)))
            .times(2),
          id(),
        ),
      ),
    ).toEqual(
      ids(
        traversal(
          V(),
          union(pipe(out(), has('k', eq(3))), pipe(out(), out(), has('k', eq(3)))),
          id(),
        ),
      ),
    );
  });

  test('until(loops() == 3) stops every traverser at depth two', () => {
    // `loops()` at a post-until reads one past the hop count here (the input is counted on entry); both walks
    // agree on that, and it predates this change — this test pins the DEPTH, not the numbering.
    expect(ids(traversal(V(), repeat(out()).until(pipe(loops(), is(eq(3)))), id()))).toEqual(
      ids(traversal(V(), out(), out(), id())),
    );
  });

  test('a post-until yields a satisfier at the depth it first satisfies, and the rest walk on', () => {
    // Hop 1 satisfiers stop there; non-satisfiers take hop 2 and only its satisfiers come out — the times(2) cap
    // yields nothing more, because a repeat with an until exits only through it.
    expect(
      ids(
        traversal(
          V(),
          repeat(out())
            .until(has('k', eq(0)))
            .times(2),
          id(),
        ),
      ),
    ).toEqual(
      ids(
        traversal(
          V(),
          union(
            pipe(out(), has('k', eq(0))),
            pipe(out(), has('k', neq(0)), out(), has('k', eq(0))),
          ),
          id(),
        ),
      ),
    );
  });

  test('a pre-until checks before the body: a satisfying input never moves', () => {
    expect(
      ids(
        traversal(
          V(),
          repeat(out())
            .untilBefore(has('k', eq(0)))
            .times(2),
          id(),
        ),
      ),
    ).toEqual(
      ids(
        traversal(
          V(),
          union(has('k', eq(0)), pipe(has('k', neq(0)), out(), has('k', eq(0)))),
          id(),
        ),
      ),
    );
  });

  test('times(0) runs no iteration and passes the input through', () => {
    expect(ids(traversal(V(), repeat(out()).times(0), id()))).toEqual(ids(traversal(V(), id())));
  });

  test('the work budget still raises, counted over every body output', () => {
    expect(() => [...run(traversal(V(), repeat(out()).times(20), id()), G)]).toThrow(
      expect.objectContaining({ code: ErrorCode.ResourceExhausted }),
    );
  });
});

describe('a body with cross-stream state keeps the breadth-first walk', () => {
  /*
   * A hub with 600 out-edges to leaves, every leaf pointing at ONE sink. Breadth first, level 2's body is
   * `out().dedup()` over all 600 leaves at once, so the sink comes out once. Depth first in batches of 256 it
   * would come out once PER BATCH — three times. This is what `depthFirstSafe` exists to refuse; deleting the
   * gate makes this test fail, which is the only thing proving the gate is live.
   */
  const hub = (): Graph => {
    const g = new Graph();
    const h = g.addVertex({ id: 'h', labels: ['P'], properties: {} });
    const sink = g.addVertex({ id: 'sink', labels: ['P'], properties: {} });

    for (let i = 0; i < 600; i += 1) {
      const leaf = g.addVertex({ id: `l${i}`, labels: ['P'], properties: {} });

      g.addEdge({ id: `h${i}`, from: h, to: leaf, labels: ['T'] });
      g.addEdge({ id: `s${i}`, from: leaf, to: sink, labels: ['T'] });
    }

    return g;
  };

  test('repeat(out().dedup()).times(2) dedups across the whole level', () => {
    const got = [...run(traversal(V('h'), repeat(pipe(out(), dedupe())).times(2), id()), hub())];

    expect(got).toEqual(['sink']);
  });

  test('a stateful host lambda in the body sees the breadth-first visit order', () => {
    // The closure admits the first 300 traversers it sees. Breadth first it sees all 600 leaves first, admits 300
    // of them, and has nothing left for level 2 — zero rows. Depth first, a batch of 256 leaves would descend before
    // the rest were seen and spend the remaining 44 on sinks. A lambda can hold any state, so the walk must not
    // change what it observes: this is what NEVER_DEPTH_FIRST's lambda entries are for.
    let budget = 300;
    const firstN = filter(() => {
      budget -= 1;

      return budget >= 0;
    });

    expect([...run(traversal(V('h'), repeat(pipe(out(), firstN)).times(2), id()), hub())]).toEqual(
      [],
    );
  });

  test('and so does one NESTED in a per-element sub-plan, which only the never-list refuses', () => {
    // At top level the allowlist already refuses a lambda; inside `filter(<plan>)` the sub-plan is per element, so
    // the allowlist would admit it and NEVER_DEPTH_FIRST is the only guard. Same arithmetic as above.
    let budget = 300;
    const firstN = filter(() => {
      budget -= 1;

      return budget >= 0;
    });

    expect([
      ...run(traversal(V('h'), repeat(pipe(out(), filter(pipe(firstN)))).times(2), id()), hub()),
    ]).toEqual([]);
  });

  test('and the same shape counts one', () => {
    expect([
      ...run(traversal(V('h'), repeat(pipe(out(), dedupe())).times(2), count()), hub()),
    ]).toEqual([1]);
  });
});
