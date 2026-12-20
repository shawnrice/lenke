// Item 3596: `V()[filters incl. hasNot(k…)].out|in|both(T).count()` answered by `startFilteredHopCount`, `hasNot` read as
// "none of the keys is in the bag". ORACLE: an `identity()` before the hop, which the rung refuses, so the pipeline's
// own `hasNot` runs. The fixture has vertices missing the key, a stored null (PRESENT, so `hasNot` drops it), two edge
// types and a self-loop. Each case also checks the route (`hasNotHopCountsForTest`).
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { hasNotHopCountsForTest } from '../../executor/routes/count-shortcut.js';
import {
  V,
  both,
  count,
  gt,
  has,
  hasLabel,
  hasNot,
  identity,
  in_,
  out,
  toArray,
  traversal,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  const properties: Record<string, unknown> = { n: i };

  if (i % 3 === 1) {
    properties.k = i;
  } else if (i % 7 === 0) {
    properties.k = null;
  }

  if (i % 4 === 0) {
    properties.b = i;
  }

  g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties });
}

for (let e = 0; e < 90; e += 1) {
  const from = e % 30;
  const to = e === 11 ? from : (e * 7 + 3) % 30;

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${to}`)!,
    labels: [e % 3 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

type Step = Parameters<typeof traversal>[number];

const CASES: [string, Step[], Step][] = [
  ['hasNot(k).out(E)', [hasNot('k')], out('E')],
  ['hasNot(k).in(E)', [hasNot('k')], in_('E')],
  ['hasNot(k).both(E)', [hasNot('k')], both('E')],
  ['hasNot(k).out(F)', [hasNot('k')], out('F')],
  ['hasLabel(Q).hasNot(k).out(E)', [hasLabel('Q'), hasNot('k')], out('E')],
  ['hasNot(k).hasLabel(Q).out(E)', [hasNot('k'), hasLabel('Q')], out('E')],
  ['hasNot(k, b).out(E)', [hasNot('k', 'b')], out('E')],
  ['hasNot(k).hasNot(b).out(E)', [hasNot('k'), hasNot('b')], out('E')],
  ['hasNot(k).has(n, gt(10)).out(E)', [hasNot('k'), has('n', gt(10))], out('E')],
];

describe('hasNot before a counted hop (item 3596)', () => {
  for (const [name, filters, hop] of CASES) {
    test(name, () => {
      const expected = toArray(traversal(V(), ...filters, identity(), hop, count()), g);
      const before = hasNotHopCountsForTest();

      expect(toArray(traversal(V(), ...filters, hop, count()), g)).toEqual(expected);
      expect(expected[0]).toBeGreaterThan(0);
      expect(hasNotHopCountsForTest()).toBeGreaterThan(before);
    });
  }
});
