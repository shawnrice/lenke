// Item 3626: `<starts>.local(<hop>.values(k).<reducer>()).max|min()` folds each start's reduction into the outer
// extremum with no traverser. ORACLE: an `identity()` before the `local`, which this rung refuses (the starts must
// lead straight into it), so `localStep` and `aggregateComparable` run. The fixture has more than `DENSE_AFTER` (256)
// vertices so the dense extremum tables engage part-way, empty neighbourhoods (null inner results), stored nulls,
// strings among numbers, -0 against 0 (a first-seen tie), parallel edges, self-loops, two edge types, and a vertex
// whose label is added AFTER creation, so the label index's order is not the id order.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { localValueExtremumRunsForTest } from '../../executor/aggregate/local-value-extremum.js';
import {
  V,
  both,
  count,
  has,
  hasLabel,
  identity,
  in_,
  local,
  max,
  mean,
  min,
  out,
  outE,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (withStrings: boolean): Graph => {
  const g = new Graph();
  const N = 300;

  for (let i = 0; i < N; i += 1) {
    let n: unknown = i % 23;

    if (i % 11 === 0) {
      n = null;
    } else if (i % 13 === 0) {
      n = i % 2 === 0 ? -0 : 0;
    } else if (withStrings && i % 17 === 0) {
      n = `s${i}`;
    }

    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { k: i % 4 } : { n, k: i % 4 },
    });
  }

  // v1 joins Q late: the label index lists it after v3, v6, ...
  g.setVertexLabels(g.getVertexById('v1')!, ['P', 'Q']);

  for (let e = 0; e < 900; e += 1) {
    // Vertices 280-299 have no edges.
    const from = (e * 5) % 280;
    const to = e % 31 === 0 ? from : (e * 7 + 3) % 280;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [e % 5 === 0 ? 'F' : 'E'],
      properties: { n: e % 9 === 0 ? -0 : e % 6 },
    });
  }

  return g;
};

type Step = Parameters<typeof traversal>[number];

const STARTS: [string, Step[]][] = [
  ['V()', []],
  ['hasLabel(Q)', [hasLabel('Q')]],
  ['has(k, 1)', [has('k', 1)]],
];
const BODIES: [string, () => Step[]][] = [
  ['out(E).values(n).max()', () => [out('E'), values('n'), max()]],
  ['in(F).values(n).min()', () => [in_('F'), values('n'), min()]],
  ['both(E).values(n).max()', () => [both('E'), values('n'), max()]],
  ['out().values(n).min()', () => [out(), values('n'), min()]],
  ['outE(E).values(n).max()', () => [outE('E'), values('n'), max()]],
  ['out(E).values(n).count()', () => [out('E'), values('n'), count()]],
];
const NUMERIC_BODIES: [string, () => Step[]][] = [
  ['out(E).values(n).sum()', () => [out('E'), values('n'), sum()]],
  ['out(E).values(n).mean()', () => [out('E'), values('n'), mean()]],
];
const OUTER: [string, () => Step][] = [
  ['max', () => max()],
  ['min', () => min()],
  // Item 3629: an outer sum / mean (a string inner result makes them RAISE, which must match).
  ['sum', () => sum()],
  ['mean', () => mean()],
  // Item 3630: an outer count (one result per start, nulls included).
  ['count', () => count()],
];

const outcome = (run: () => unknown[]): unknown[] | string => {
  try {
    return run();
  } catch (e) {
    return `raised: ${String(e)}`;
  }
};

const check = (g: Graph, start: Step[], body: Step[], outer: Step, routed = 1): void => {
  const expected = outcome(() =>
    toArray(traversal(V(), ...start, identity(), local(traversal(...body)), outer), g),
  );
  const before = localValueExtremumRunsForTest();
  const got = outcome(() => toArray(traversal(V(), ...start, local(traversal(...body)), outer), g));

  if (typeof expected === 'string' || typeof got === 'string') {
    expect(got).toEqual(expected);

    return;
  }

  // `Object.is` per element: -0 against 0 is the first-seen tie this must keep.
  expect(got.length).toBe(expected.length);
  got.forEach((x, i) => {
    expect(Object.is(x, expected[i])).toBe(true);
  });
  expect(localValueExtremumRunsForTest() - before).toBe(routed);
};

describe('local(<hop>.values(k).<reducer>()).max|min|sum|mean() folded per start (items 3626 / 3629)', () => {
  const mixed = build(true);
  const numeric = build(false);

  for (const [sn, start] of STARTS) {
    for (const [on, outer] of OUTER) {
      for (const [bn, body] of BODIES) {
        test(`${sn}.local(${bn}).${on}()`, () => {
          // `local(<…>.count()).sum()` / `local(<…>.sum()).sum()` (item 3279's rewrite) and `local(<…>.count()).count()`
          // are answered by earlier rungs: answer-checked only.
          check(
            mixed,
            start,
            body(),
            outer(),
            (on === 'sum' && /\.(count|sum)\(\)$/.test(bn)) ||
              (on === 'count' && bn.endsWith('.count()'))
              ? 0
              : 1,
          );
        });
      }

      for (const [bn, body] of NUMERIC_BODIES) {
        test(`${sn}.local(${bn}).${on}() (numeric values)`, () => {
          check(
            numeric,
            start,
            body(),
            outer(),
            (on === 'sum' && /\.(count|sum)\(\)$/.test(bn)) ||
              (on === 'count' && bn.endsWith('.count()'))
              ? 0
              : 1,
          );
        });
      }
    }
  }

  // The first-seen tie DECIDES the answer here: `a` (first by id, but added to Q LAST) reaches -0, `b` reaches 0. The
  // starts must be read in the pipeline's order, not the label index's.
  test('a -0 / 0 tie across hasLabel starts keeps the pipeline order', () => {
    const t = new Graph();

    for (const [id, labels, n] of [
      ['a', ['P'], 1],
      ['b', ['Q'], 1],
      ['x', ['P'], -0],
      ['y', ['P'], 0],
    ] as const) {
      t.addVertex({ id, labels: [...labels], properties: { n } });
    }

    t.setVertexLabels(t.getVertexById('a')!, ['Q']);

    for (const [id, from, to] of [
      ['e1', 'a', 'x'],
      ['e2', 'b', 'y'],
    ] as const) {
      t.addEdge({
        id,
        from: t.getVertexById(from)!,
        to: t.getVertexById(to)!,
        labels: ['E'],
        properties: {},
      });
    }

    for (const outer of [max, min]) {
      check(t, [hasLabel('Q')], [out('E'), values('n'), max()], outer());
    }
  });

  // Item 3630: the count must still run each start's reduction, because an inner sum over a string RAISES.
  test('local(<…>.sum()).count() raises where the inner sum does', () => {
    let raised = false;

    try {
      toArray(
        traversal(V(), identity(), local(traversal(out(), values('n'), sum())), count()),
        mixed,
      );
    } catch {
      raised = true;
    }

    expect(raised).toBe(true);
    check(mixed, [], [out(), values('n'), sum()], count(), 0);
  });

  test('an empty start set answers null, as the pipeline does', () => {
    check(mixed, [hasLabel('none')], [out('E'), values('n'), max()], max());
  });
});
