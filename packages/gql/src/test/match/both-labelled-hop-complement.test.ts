import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

/*
 * Item 2624: the both-labelled hop count's COMPLEMENT form, and the self-loop its own docstring says
 * an earlier probe was blind to.
 *
 * `bothLabelledHopCount` answers `MATCH (a:L)-[:T]->(b:L) RETURN count(*)` by counting the edges that
 * touch the label's COMPLEMENT and subtracting from the type's bucket — 1.81 ms against 30.83 at
 * 300,000 edges (item 2193), the entire far-label cost.
 *
 * **THE ORACLE (rule cxxxi), and it splits the gates cleanly in two:**
 *
 * ```text
 *   forced                                            every count across four fixtures
 *   -------------------------------------------------------------------------------
 *   the size gate never declines (complement always)   UNCHANGED
 *   the size gate always declines (general path)       UNCHANGED
 *   the in-pass made SYMMETRIC                         6 -> 5, but ONLY with a self-loop
 *   the out-pass dropped                               6 -> 8 and 6 -> 7
 * ```
 *
 * **SO `outside * 8 > total` IS PURELY A COST GATE** — forced either way the answers are identical on
 * every fixture, including the MINORITY-label one where the complement form is a LOSS but still
 * correct. The ASYMMETRY is the correctness guard, and it is the one the docstring warns about:
 *
 *   "THE ARITHMETIC IS ASYMMETRIC ON PURPOSE, AND A SYMMETRIC VERSION IS WRONG … summing each
 *   off-label vertex's in- and out-degree DOUBLE-COUNTS an edge whose two endpoints are both outside.
 *   **Item 2193's ceiling probe did exactly that and still got the right answer, because its single
 *   off-label vertex had no edges at all.**"
 *
 * **BOTH HALVES OF THAT SENTENCE NOW HAVE A ROW.** The gate needs FEW outside vertices and MANY edges
 * (`outside * 8 > total` declines otherwise), so with ONE outside vertex the only way to get an edge
 * with BOTH endpoints outside is a SELF-LOOP on it. With that loop the symmetric version answers 5
 * against 6; without it, 6 either way — item 2193's blind spot, reproduced as a CONTROL so the
 * witness row cannot be mistaken for a fixture that merely happens to pass.
 *
 * Two mutants are masked: the `members === undefined` and `total === undefined` early returns. A graph
 * with no `:L` vertex never reaches this rung — something upstream answers 0 first — so neither can be
 * isolated here (rule cx's "a shape the caller never offers").
 */

/**
 * Six `:L` members in a cycle (six edges with BOTH ends inside), one outside vertex `x` with an edge
 * each way, and optionally a SELF-LOOP on `x` — the only edge with both endpoints outside that keeps
 * `outside` at 1, which the size gate requires.
 */
const fixture = (selfLoop: boolean): Graph => {
  const g = new Graph();
  const v: Record<string, ReturnType<Graph['addVertex']>> = {};

  for (const id of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']) {
    v[id] = g.addVertex({ id, labels: ['L'], properties: {} });
  }

  v.x = g.addVertex({ id: 'x', labels: ['Q'], properties: {} });

  let n = 0;
  const link = (from: string, to: string): void => {
    n += 1;
    g.addEdge({ id: `e${n}`, from: v[from], to: v[to], labels: ['T'], properties: {} });
  };

  link('m1', 'm2');
  link('m2', 'm3');
  link('m3', 'm4');
  link('m4', 'm5');
  link('m5', 'm6');
  link('m6', 'm1');
  link('m1', 'x'); // only the TARGET is outside
  link('x', 'm2'); // only the SOURCE is outside

  if (selfLoop) {
    link('x', 'x'); // BOTH endpoints outside — the double-count witness
  }

  return g;
};

/** `L` on a MINORITY, so the size gate declines and the general path answers. */
const minority = (): Graph => {
  const g = new Graph();
  const v: Record<string, ReturnType<Graph['addVertex']>> = {};

  for (const id of ['m1', 'm2']) {
    v[id] = g.addVertex({ id, labels: ['L'], properties: {} });
  }

  for (const id of ['x1', 'x2', 'x3', 'x4', 'x5', 'x6']) {
    v[id] = g.addVertex({ id, labels: ['Q'], properties: {} });
  }

  g.addEdge({ id: 'f1', from: v.m1, to: v.m2, labels: ['T'], properties: {} });
  g.addEdge({ id: 'f2', from: v.m1, to: v.x1, labels: ['T'], properties: {} });
  g.addEdge({ id: 'f3', from: v.x1, to: v.x2, labels: ['T'], properties: {} });

  return g;
};

const BOTH = 'MATCH (a:L)-[:T]->(b:L) RETURN count(*) AS c';

describe('item 2624: the both-labelled hop complement count', () => {
  test('the count is the edges with BOTH endpoints in the label', () => {
    // Six inside edges; the two that touch `x` and the self-loop are all excluded.
    expect(query(fixture(true), BOTH)).toEqual([{ c: 6 }]);
    expect(query(fixture(false), BOTH)).toEqual([{ c: 6 }]);
  });

  test('THE ASYMMETRY: a SELF-LOOP outside the label is the double-count witness', () => {
    // Forced symmetric (every in-edge counted), this answers 5 — the self-loop is subtracted twice,
    // once via `x`'s out-pass and once via its in-pass.
    expect(query(fixture(true), BOTH)).toEqual([{ c: 6 }]);

    // THE CONTROL, and it is item 2193's blind spot: WITHOUT the loop the symmetric version is also
    // 6, so a fixture lacking it cannot tell the two arithmetics apart.
    expect(query(fixture(false), BOTH)).toEqual([{ c: 6 }]);

    // And the loop IS in the graph — 9 edges of the type against 8 without it.
    expect(query(fixture(true), 'MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toEqual([{ c: 9 }]);
    expect(query(fixture(false), 'MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toEqual([{ c: 8 }]);
  });

  test('the OUT-PASS is load-bearing too, and visible without the loop', () => {
    // Dropping it answers 8 with the loop and 7 without, so both fixtures catch it.
    expect(query(fixture(true), BOTH)).toEqual([{ c: 6 }]);
    expect(query(fixture(false), BOTH)).toEqual([{ c: 6 }]);
  });

  test('THE SIZE GATE IS A COST GATE: a MINORITY label answers the same either way', () => {
    // Here `outside * 8 > total` declines and the general path answers. Forcing the complement form
    // on anyway gives the same 1 — correct, merely slower, which is what makes this a cost gate.
    expect(query(minority(), BOTH)).toEqual([{ c: 1 }]);
    expect(query(minority(), 'MATCH (a:L)-[:T]->(b) RETURN count(*) AS c')).toEqual([{ c: 2 }]);
    expect(query(minority(), 'MATCH (a)-[:T]->(b) RETURN count(*) AS c')).toEqual([{ c: 3 }]);
  });

  test('the far label DISCRIMINATES, so these numbers are not label-insensitive', () => {
    // Without this the rows above could all be answering the same unlabelled question. 6 / 7 / 9.
    const both = query(fixture(true), BOTH);
    const nearOnly = query(fixture(true), 'MATCH (a:L)-[:T]->(b) RETURN count(*) AS c');
    const neither = query(fixture(true), 'MATCH (a)-[:T]->(b) RETURN count(*) AS c');

    expect([both, nearOnly, neither]).toEqual([[{ c: 6 }], [{ c: 7 }], [{ c: 9 }]]);
  });
});
