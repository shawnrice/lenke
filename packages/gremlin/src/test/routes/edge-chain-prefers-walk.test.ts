// Item 3643: `edgeFilteredChainCount` hands `<plain vertex hops>.outE|inE(T).has(…).inV|outV().count()` to
// `edgeFilterWalkCount` (item 3265's per-edge tally) and keeps its own forward counts for every other chain. ORACLE: an
// `identity()` in the middle of the chain, which neither rung admits. The route counter pins which shapes are handed on.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { preferredWalkRunsForTest } from '../../executor/traverse/edge-filtered-chain-count.js';
import {
  V,
  count,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  inE,
  inV,
  out,
  outE,
  outV,
  toArray,
  traversal,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { k: i % 4 } });
}

for (let e = 0; e < 200; e += 1) {
  const from = e % 40;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${e % 17 === 0 ? from : (e * 7 + 3) % 40}`)!,
    labels: [e % 5 === 0 ? 'F' : 'E'],
    properties: e % 6 === 0 ? {} : { w: e % 5 },
  });
}

type Step = Parameters<typeof traversal>[number];

// [name, steps, handed to the walk-count rung?]
const CASES: [string, () => Step[], boolean][] = [
  ['out().outE().has(w, 3).inV().count()', () => [out('E'), outE('E'), has('w', 3), inV()], true],
  [
    'hasLabel(Q).out().in().inE().has(w, gt(1)).outV().count()',
    () => [hasLabel('Q'), out('E'), in_('E'), inE('E'), has('w', gt(1)), outV()],
    true,
  ],
  // A key-PRESENCE edge test is not handed on (one of the two rungs does not take it): answer-checked only.
  ['out().outE(F).has(w).inV().count()', () => [out('E'), outE('F'), has('w'), inV()], false],
  [
    'out().outE(F).has(w, gt(0)).inV().count()',
    () => [out('E'), outE('F'), has('w', gt(0)), inV()],
    true,
  ],
  // Two filtered segments: the chain's own forward counts.
  [
    'outE().has(w, 3).inV().outE().has(w, 1).inV().count()',
    () => [outE('E'), has('w', 3), inV(), outE('E'), has('w', 1), inV()],
    false,
  ],
];

describe('the filtered chain count hands the one-filter tail to the walk-count rung (item 3643)', () => {
  for (const [name, steps, handed] of CASES) {
    test(name, () => {
      const [first, ...rest] = steps();
      const expected = toArray(traversal(V(), first, identity(), ...rest, count()), g);
      const before = preferredWalkRunsForTest();

      expect(toArray(traversal(V(), ...steps(), count()), g)).toEqual(expected);
      expect(preferredWalkRunsForTest() - before).toBe(handed ? 1 : 0);
    });
  }
});
