/**
 * Item 3486: `V().hasLabel(L…).choose(<vertex filters>, <hop>, <hop>)[.values(k)]` on item 1998's fused choose walk
 * (`chooseHopValues`), the leading `hasLabel` as a START filter. ORACLE: the same traversal with an `identity()` inside
 * the test (`collectVertexFilters` refuses it, so `chooseStep` answers), compared IN ORDER: Gremlin results are ordered
 * and the differential fuzzer compares them so. Each case is asked twice, since the arms' CSR is second-ask (item
 * 1889). The fixture has vertices outside the start label (which must emit NOTHING, not take the else arm), dead ends,
 * a self-loop, and vertices without the tested key.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { chooseHopValues } from '../../executor/branch/choose-hop-values.js';
import { run } from '../../executor/index.js';
import {
  V,
  both,
  choose,
  gt,
  has,
  hasLabel,
  identity,
  in_,
  lt,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: [['P', 'Q'], ['R'], ['P']][i % 3],
      properties: i % 7 === 4 ? { n: i } : { k: i % 5, n: i },
    });
  }

  for (let i = 0; i < 24; i += 1) {
    g.addEdge({
      id: `e${i}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + 3) % 30}`)!,
      labels: ['E'],
      properties: {},
    });
    g.addEdge({
      id: `f${i}`,
      from: g.getVertexById(`v${(i * 5 + 2) % 30}`)!,
      to: g.getVertexById(`v${i}`)!,
      labels: ['E'],
      properties: {},
    });
  }

  g.addEdge({
    id: 'loop',
    from: g.getVertexById('v3')!,
    to: g.getVertexById('v3')!,
    labels: ['E'],
    properties: {},
  });

  return g;
};

const g = build();

type Mk = (o: boolean) => ReturnType<typeof traversal>;
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'hasLabel(Q).choose(has(k, lt(2)), out(), in()).values(n)',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        choose(traversal(...gap(o), has('k', lt(2))), traversal(out('E')), traversal(in_('E'))),
        values('n'),
      ),
  ],
  [
    'hasLabel(P, R).choose(has(k, 3), both(), out()).values(n).sum()',
    (o) =>
      traversal(
        V(),
        hasLabel('P', 'R'),
        choose(traversal(...gap(o), has('k', 3)), traversal(both('E')), traversal(out('E'))),
        values('n'),
        sum(),
      ),
  ],
  [
    'hasLabel(R).choose(has(k, gt(1)), out()) (no else: pass-through)',
    (o) =>
      traversal(
        V(),
        hasLabel('R'),
        choose(traversal(...gap(o), has('k', gt(1))), traversal(out('E'))),
      ),
  ],
];

describe('a labelled start before a fused choose walk (item 3486)', () => {
  for (const [name, mk] of SHAPES) {
    test(name, () => {
      expect(chooseHopValues(mk(false), g)).toBeDefined();
      expect(chooseHopValues(mk(true), g)).toBeUndefined();

      const want = JSON.stringify(toArray(mk(true), g));
      // A FRESH graph per case would be needed to see the cold walk again, so each case reads all three routes on the
      // shared graph in order: the first ask (`chooseWalk`, the arms' CSR not yet warm), then the warm CSR walk through
      // its ITERATOR (`run`) and through its eager DRAIN (`toArray`). Each carries the start filter separately.
      const cold = build();

      expect(JSON.stringify(toArray(mk(false), cold))).toBe(
        JSON.stringify(toArray(mk(true), cold)),
      );

      toArray(mk(false), g);

      expect(JSON.stringify([...run(mk(false), g)])).toBe(want);
      expect(JSON.stringify(toArray(mk(false), g))).toBe(want);
    });
  }
});
