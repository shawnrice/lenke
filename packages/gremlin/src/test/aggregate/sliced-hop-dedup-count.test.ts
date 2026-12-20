// Item 3638: `<starts>.<one-label hop>.range(a, b)|limit(n).dedup().count()` counts the distinct far vertices of the
// walks `[a, b)` in the pipeline's walk order. ORACLE: an `identity()` between the hop and the slice, which this rung
// refuses, so the generic `range` / `dedup` run. The fixture repeats far vertices heavily (so WHICH walks fall in the
// window changes the count), has self-loops, parallel edges, two edge types, and a vertex that joins the start label
// late (the label index's order is not the id order).
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { slicedHopDedupRunsForTest } from '../../executor/aggregate/sliced-hop-dedup-count.js';
import {
  V,
  both,
  count,
  dedupe,
  has,
  hasLabel,
  identity,
  in_,
  limit,
  out,
  range,
  toArray,
  traversal,
} from '../../index.js';

const g = new Graph();
const N = 30;

for (let i = 0; i < N; i += 1) {
  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { k: i % 4 } });
}

g.setVertexLabels(g.getVertexById('v1')!, ['P', 'Q']);

for (let e = 0; e < 140; e += 1) {
  const from = (e * 7) % N;
  const to = e % 13 === 0 ? from : (e * e + 3) % 11;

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
const HOPS: [string, () => Step][] = [
  ['out(E)', () => out('E')],
  ['in(F)', () => in_('F')],
  ['both(E)', () => both('E')],
];
const SLICES: [string, () => Step][] = [
  ['range(0, 0)', () => range(0, 0)],
  ['range(0, 7)', () => range(0, 7)],
  ['range(5, 23)', () => range(5, 23)],
  ['range(40, 41)', () => range(40, 41)],
  ['range(3, 1000)', () => range(3, 1000)],
  ['limit(12)', () => limit(12)],
];

describe('a sliced one-hop walk, deduplicated and counted (item 3638)', () => {
  for (const [sn, start] of STARTS) {
    for (const [hn, hop] of HOPS) {
      for (const [rn, slice] of SLICES) {
        test(`${sn}.${hn}.${rn}.dedup().count()`, () => {
          const expected = toArray(
            traversal(V(), ...start, hop(), identity(), slice(), dedupe(), count()),
            g,
          );
          const before = slicedHopDedupRunsForTest();

          expect(toArray(traversal(V(), ...start, hop(), slice(), dedupe(), count()), g)).toEqual(
            expected,
          );
          expect(slicedHopDedupRunsForTest() - before).toBe(1);
        });
      }
    }
  }
});
