/**
 * Item 3732: a `hasLabel` no element carries empties the stream, so a PURE prefix before it is
 * dropped and the plan starts at the empty label (`emptyLabelCut`). Answer-preserving by design, so
 * the load-bearing assertions are on the DECISION (`emptyLabelCut` returns a cut, or `undefined`)
 * and on the cases where cutting would be WRONG: a prefix with a side effect or a write, and a label
 * that a write makes non-empty after the plan was built.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import type { Vertex } from '@lenke/core';

import type { Step } from '../../ast.js';
import { effectivePlan } from '../../executor/index.js';
import { emptyLabelCut } from '../../executor/rewrite/empty-label-cut.js';
import {
  E,
  V,
  both,
  count,
  dedupe,
  fold,
  has,
  hasLabel,
  identity,
  inV,
  in_,
  out,
  outE,
  property,
  sideEffect,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

/** `P`/`Q` vertices, `E` edges, and NO `R` vertex or `R` edge. */
const build = (): Graph => {
  const g = new Graph();
  const vs: Vertex[] = [];

  for (let i = 0; i < 6; i += 1) {
    vs.push(
      g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P'] : ['Q'], properties: { n: i } }),
    );
  }

  for (let i = 0; i < 6; i += 1) {
    g.addEdge({
      id: `e${i}`,
      labels: ['E'],
      from: vs[i],
      to: vs[(i + 1) % 6],
      properties: { w: i },
    });
  }

  return g;
};

const stepsOf = (...fns: Parameters<typeof traversal>): readonly Step[] => traversal(...fns).steps;

describe('emptyLabelCut decides', () => {
  const g = build();

  test('a far empty vertex label cuts to the source plus the label', () => {
    expect(emptyLabelCut(stepsOf(V(), out('E'), hasLabel('R'), count()), g)).toEqual([
      { kind: 'V' },
      { kind: 'hasLabel', labels: ['R'] },
      { kind: 'count' },
    ]);
    expect(
      emptyLabelCut(stepsOf(V(), both('E'), has('n', 1), in_('E'), hasLabel('R'), values('n')), g),
    ).toEqual([
      { kind: 'V' },
      { kind: 'hasLabel', labels: ['R'] },
      { kind: 'values', keys: ['n'] },
    ]);
  });

  test('an EDGE frontier reads the edge buckets, and cuts to E()', () => {
    expect(emptyLabelCut(stepsOf(V(), outE('E'), hasLabel('R'), count()), g)).toEqual([
      { kind: 'E' },
      { kind: 'hasLabel', labels: ['R'] },
      { kind: 'count' },
    ]);
    // `Q` is a VERTEX label only: on the edge frontier it is empty, on the vertex frontier it is not.
    expect(emptyLabelCut(stepsOf(V(), outE('E'), hasLabel('Q'), count()), g)).toBeDefined();
    expect(
      emptyLabelCut(stepsOf(V(), outE('E'), inV(), hasLabel('Q'), count()), g),
    ).toBeUndefined();
    // And `E` is an EDGE label only.
    expect(emptyLabelCut(stepsOf(V(), out('E'), hasLabel('E'), count()), g)).toBeDefined();
  });

  test('declines a non-empty label, a leading one, and a label set with any member present', () => {
    expect(emptyLabelCut(stepsOf(V(), out('E'), hasLabel('Q'), count()), g)).toBeUndefined();
    expect(emptyLabelCut(stepsOf(V(), hasLabel('R'), out('E'), count()), g)).toBeUndefined();
    expect(emptyLabelCut(stepsOf(V(), out('E'), hasLabel('R', 'Q'), count()), g)).toBeUndefined();
    expect(emptyLabelCut(stepsOf(V(), out('E'), hasLabel('R', 'S'), count()), g)).toBeDefined();
  });

  test("stops at any step that is not a pure traversal — identity() included, as this suite's oracle", () => {
    expect(
      emptyLabelCut(stepsOf(V(), out('E'), identity(), hasLabel('R'), count()), g),
    ).toBeUndefined();
    expect(
      emptyLabelCut(stepsOf(V(), out('E'), dedupe(), hasLabel('R'), count()), g),
    ).toBeUndefined();
    expect(
      emptyLabelCut(
        stepsOf(
          V(),
          out('E'),
          sideEffect(() => undefined),
          hasLabel('R'),
          count(),
        ),
        g,
      ),
    ).toBeUndefined();
    expect(
      emptyLabelCut(stepsOf(V(), out('E'), property('t', 1), hasLabel('R'), count()), g),
    ).toBeUndefined();
  });

  test('declines a hop on the wrong frontier rather than guess its type', () => {
    expect(emptyLabelCut(stepsOf(E(), out('E'), hasLabel('R'), count()), g)).toBeUndefined();
    expect(emptyLabelCut(stepsOf(V(), inV(), hasLabel('R'), count()), g)).toBeUndefined();
  });
});

describe('effectivePlan takes the cut', () => {
  // The pass is answer-preserving, so only the PLAN shows whether `run` takes it: a call site that
  // stopped calling `emptyLabelCut` would leave every answer above unchanged.
  test('the far empty label leads the effective plan', () => {
    const g = build();
    const eff = effectivePlan(traversal(V(), out('E'), hasLabel('R'), values('n')), g, false);

    expect(eff.steps.map((s) => s.kind)).toEqual(['V', 'hasLabel', 'values']);
  });
});

describe('answers, cut against the identity() oracle that cannot be cut', () => {
  const g = build();
  const both2 = (...mid: Parameters<typeof traversal>): void => {
    const cut = toArray(traversal(V(), ...mid), g);
    const general = toArray(traversal(V(), identity(), ...mid), g);

    expect(JSON.stringify(cut)).toBe(JSON.stringify(general));
  };

  test('every terminal sees an empty stream', () => {
    both2(out('E'), hasLabel('R'), count());
    both2(out('E'), hasLabel('R'), values('n'));
    both2(out('E'), hasLabel('R'), values('n'), fold());
    // Q1: an empty sum emits NO row.
    both2(out('E'), hasLabel('R'), values('n'), sum());
    both2(outE('E'), hasLabel('R'), values('w'), fold());
    expect(toArray(traversal(V(), out('E'), hasLabel('R'), count()), g)).toEqual([0]);
    expect(toArray(traversal(V(), out('E'), hasLabel('R'), values('n'), fold()), g)).toEqual([[]]);
  });
});

describe('what must NOT be cut', () => {
  test('a side effect before the empty label still runs on every element', () => {
    const g = build();
    let calls = 0;

    expect(
      toArray(
        traversal(
          V(),
          out('E'),
          sideEffect(() => (calls += 1)),
          hasLabel('R'),
          count(),
        ),
        g,
      ),
    ).toEqual([0]);
    expect(calls).toBe(6);
  });

  test('a write before the empty label still lands', () => {
    const g = build();

    expect(toArray(traversal(V(), out('E'), property('t', 1), hasLabel('R'), count()), g)).toEqual([
      0,
    ]);
    expect(toArray(traversal(V(), has('t', 1), count()), g)).toEqual([6]);
  });

  test('a label a write makes non-empty is read fresh, not from a cached plan', () => {
    const g = build();
    const plan = traversal(V(), out('E'), hasLabel('R'), count());

    expect(toArray(plan, g)).toEqual([0]);
    // A write adds an R vertex reached from v0: the same plan object must now count it.
    const r = g.addVertex({ id: 'r', labels: ['R'], properties: {} });

    g.addEdge({ id: 'er', labels: ['E'], from: g.verticesById.get('v0')!, to: r, properties: {} });
    expect(toArray(plan, g)).toEqual([1]);
  });
});
