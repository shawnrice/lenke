/**
 * Item 3480: `optional(<vertex chain>)` under a values reducer or a count, as a weighted fold (`optionalMultiHopReduce`).
 * ORACLE: the same chain with an `identity()` inside it, which the rung refuses, so the generic pipeline answers. Each
 * case is asked TWICE (the tables follow item 3141's second-ask policy), and the rung's own answer is asserted defined
 * before it is compared. The fixture has dead ends (starts with no chain walk emit themselves), a `both` self-loop,
 * parallel edges, a second label, and null and absent values.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { optionalMultiHopReduce } from '../../executor/branch/optional-multi-hop-reduce.js';
import {
  V,
  both,
  count,
  has,
  hasLabel,
  identity,
  in_,
  lt,
  max,
  mean,
  min,
  optional,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 30; i += 1) {
  const props: Record<string, unknown> = { k: i % 5, f: i + 0.5 };

  if (i % 7 !== 4) {
    props.n = i % 11 === 6 ? null : i * 3 - 20;
  }

  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
}

let e = 0;
const edge = (a: number, b: number, label: string): void => {
  e += 1;
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${a}`)!,
    to: g.getVertexById(`v${b}`)!,
    labels: [label],
    properties: {},
  });
};

// v24..v29 have no out-edges, v18..v23 point only at them: a one-hop-then-dead-end tier.
for (let i = 0; i < 18; i += 1) {
  edge(i, (i * 5 + 1) % 24, 'E');
  edge(i, (i * 7 + 2) % 30, i % 4 === 0 ? 'F' : 'E');
}

for (let i = 18; i < 24; i += 1) {
  edge(i, 24 + (i % 6), 'E');
}

edge(3, 3, 'E');
edge(5, 9, 'E');
edge(5, 9, 'E');

type Mk = (o: boolean) => ReturnType<typeof traversal>;
const gap = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  [
    'optional(out().out()).values(n).sum()',
    (o) => traversal(V(), optional(traversal(out('E'), ...gap(o), out('E'))), values('n'), sum()),
  ],
  [
    'hasLabel(Q).optional(out().in()).values(n).mean()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        optional(traversal(out('E'), ...gap(o), in_('E'))),
        values('n'),
        mean(),
      ),
  ],
  [
    'has(k, lt(3)).optional(both().both()).values(n).max()',
    (o) =>
      traversal(
        V(),
        has('k', lt(3)),
        optional(traversal(both('E'), ...gap(o), both('E'))),
        values('n'),
        max(),
      ),
  ],
  [
    'optional(out(F).out().out()).values(n).min()',
    (o) =>
      traversal(
        V(),
        optional(traversal(out('F'), ...gap(o), out('E'), out('E'))),
        values('n'),
        min(),
      ),
  ],
  [
    'hasLabel(Q).has(k, lt(4)).optional(out().out()).count()',
    (o) =>
      traversal(
        V(),
        hasLabel('Q'),
        has('k', lt(4)),
        optional(traversal(out('E'), ...gap(o), out('E'))),
        count(),
      ),
  ],
];

describe('optional(<vertex chain>) under a reducer, as a weighted fold (item 3480)', () => {
  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const fast = mk(false);

      optionalMultiHopReduce(fast, g);

      const own = optionalMultiHopReduce(fast, g);
      const want = toArray(mk(true), g);

      expect(optionalMultiHopReduce(mk(true), g)).toBeUndefined();
      expect(own).toBeDefined();
      expect(own).toEqual(want);
      expect(toArray(fast, g)).toEqual(want);
    });
  }

  test('a float key leaves the rung (the fold declines) and the answer is the generic one', () => {
    const mk: Mk = (o) =>
      traversal(V(), optional(traversal(out('E'), ...gap(o), out('E'))), values('f'), sum());

    optionalMultiHopReduce(mk(false), g);

    expect(optionalMultiHopReduce(mk(false), g)).toBeUndefined();
    expect(toArray(mk(false), g)).toEqual(toArray(mk(true), g));
  });

  test('a dead end weighs itself: v18 has one hop and no second', () => {
    const rows = toArray(
      traversal(V('v18'), optional(traversal(out('E'), out('E'))), values('n')),
      g,
    );

    expect(rows).toEqual([g.getVertexById('v18')!.properties.n]);
  });
});
