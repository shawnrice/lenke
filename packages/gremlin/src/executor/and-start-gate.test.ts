// Item 3601: `and(p1, …, pn)` is a vertex gate (`vertexGateOf`): every branch a gate chain or a hop gate, the step their
// conjunction. As a START gate before hops it now reaches the gated walk count (`gatedWalkCount`, route counter
// `andStartGateWalksForTest`). ORACLE: an `identity()` right after `V()`, which no gate reader admits, so the pipeline's
// own `and` runs. The fixture has isolated vertices, sinks, sources, two edge types, a self-loop and missing keys.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  and,
  count,
  has,
  hasLabel,
  hasNot,
  identity,
  in_,
  not,
  out,
  toArray,
  traversal,
} from '../index.js';
import { andStartGateWalksForTest } from './gated-walk-count.js';

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 5 === 0 ? {} : { k: i % 4 },
  });
}

for (let e = 0; e < 90; e += 1) {
  const from = e % 30;
  const to = e === 9 ? from : 5 + ((e * 7) % 30);

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${to}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

type Step = Parameters<typeof traversal>[number];
const t = traversal;

const CASES: [string, Step, Step[], boolean][] = [
  ['and(out(), in()).out()', and(t(out('E')), t(in_('E'))), [out('E')], true],
  ['and(out(), in()).out().out()', and(t(out('E')), t(in_('E'))), [out('E'), out('E')], true],
  ['and(out(F), has(k, 1)).in()', and(t(out('F')), t(has('k', 1))), [in_('E')], true],
  [
    'and(out().has(k, 2), hasLabel(Q)).out()',
    and(t(out('E'), has('k', 2)), t(hasLabel('Q'))),
    [out('E')],
    true,
  ],
  [
    'and(in(F), not(out()), hasNot(k)).in()',
    and(t(in_('F')), t(not(t(out('E')))), t(hasNot('k'))),
    [in_('E')],
    true,
  ],
  ['and(out()).out() (one branch)', and(t(out('E'))), [out('E')], true],
  [
    'and(has(k, 1).hasLabel(Q), out()).out() (a two-gate chain branch)',
    and(t(has('k', 1), hasLabel('Q')), t(out('E'))),
    [out('E')],
    true,
  ],
  // A branch that is neither a gate chain nor a one-hop gate declines the gate: the answer must still hold.
  [
    'and(out().out(), in()).out() (declines)',
    and(t(out('E'), out('E')), t(in_('E'))),
    [out('E')],
    false,
  ],
];

describe('and(…) as a start gate before hops (item 3601)', () => {
  for (const [name, gate, hops, routed] of CASES) {
    test(name, () => {
      const expected = toArray(traversal(V(), identity(), gate, ...hops, count()), g);
      const before = andStartGateWalksForTest();

      expect(toArray(traversal(V(), gate, ...hops, count()), g)).toEqual(expected);
      expect(andStartGateWalksForTest() > before).toBe(routed);
    });
  }

  test('not vacuous: the conjunction differs from its first branch alone', () => {
    const conj = toArray(t(V(), and(t(out('E')), t(in_('E'))), out('E'), count()), g);
    const first = toArray(t(V(), and(t(out('E'))), out('E'), count()), g);

    expect(conj).not.toEqual(first);
  });
});
