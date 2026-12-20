// Item 3625: `<starts><hops>.local(<hop>.count()).max|min()` folds the reached vertices' degrees directly.
// ORACLE: an `identity()` before the `local`, which no walk rung admits, so `localStep` runs per traverser. The
// fixture has isolated vertices (degree 0, the `min`), self-loops (`both()` meets one from each side), parallel edges,
// two edge types, a vertex label, and a gate property.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { localDegreeRunsForTest } from '../../executor/aggregate/local-degree-reduce.js';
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
  min,
  out,
  sum,
  toArray,
  traversal,
} from '../../index.js';

const g = new Graph();
const N = 30;

for (let i = 0; i < N; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { k: i % 4 } });
}

for (let e = 0; e < 70; e += 1) {
  // Vertices 25-29 have no edges at all.
  const from = (e * 3) % 25;
  const to = e % 9 === 0 ? from : (e * 7 + 2) % 25;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${to}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

type Step = Parameters<typeof traversal>[number];

const STARTS: [string, Step[]][] = [
  ['V()', []],
  ['hasLabel(Q)', [hasLabel('Q')]],
  ['has(k, 1)', [has('k', 1)]],
];
const PREFIXES: [string, Step[]][] = [
  ['', []],
  ['out(E)', [out('E')]],
  ['both(E).in(F)', [both('E'), in_('F')]],
];
const BODIES: [string, () => Step][] = [
  ['out(E)', () => out('E')],
  ['in(F)', () => in_('F')],
  ['both(E)', () => both('E')],
];
const REDUCERS: [string, () => Step][] = [
  ['max', () => max()],
  ['min', () => min()],
  ['sum', () => sum()],
];

describe('local(<hop>.count()) reduced over degrees (item 3625)', () => {
  for (const [sn, start] of STARTS) {
    for (const [pn, prefix] of PREFIXES) {
      for (const [bn, body] of BODIES) {
        for (const [rn, reducer] of REDUCERS) {
          test(`${sn}.${pn}.local(${bn}.count()).${rn}()`, () => {
            const expected = toArray(
              traversal(
                V(),
                ...start,
                ...prefix,
                identity(),
                local(traversal(body(), count())),
                reducer(),
              ),
              g,
            );
            const before = localDegreeRunsForTest();
            const got = toArray(
              traversal(V(), ...start, ...prefix, local(traversal(body(), count())), reducer()),
              g,
            );

            expect(got).toEqual(expected);
            // `sum` is answered by an earlier rung; only `max` / `min` are this rung's.
            expect(localDegreeRunsForTest() - before).toBe(rn === 'sum' ? 0 : 1);
          });
        }
      }
    }
  }

  test('declines when nothing is reached, and the pipeline answers', () => {
    const plan = traversal(V(), hasLabel('none'), local(traversal(out('E'), count())), max());
    const oracle = traversal(
      V(),
      hasLabel('none'),
      identity(),
      local(traversal(out('E'), count())),
      max(),
    );
    const before = localDegreeRunsForTest();

    expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    expect(localDegreeRunsForTest() - before).toBe(0);
  });
});
