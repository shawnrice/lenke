// Item 3687: `V().<hop T>.as(a).<hop U>.select(a)[.values(k)]` emits each first-hop vertex `a` repeated by its `U`
// degree (`midTagSelect`). ORACLE: an `identity()` between the tag and the second hop, which the rung declines, so the
// generic pipeline runs. Every case is compared IN ORDER through BOTH faces: `toArray` (the rung's `drain`) and a
// spread of `run` (its lazy iterator), so the two loops cannot drift. The fixture has a TWO-type edge (once per bucket),
// self-loops, vertices with no second-hop edges (they emit nothing), vertices without `n` (`values(n)` drops them),
// and both directions.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { midTagSelectRunsForTest } from '../../executor/branch/mid-tag-select.js';
import {
  V,
  as_,
  both,
  hasLabel,
  identity,
  in_ as inV,
  out,
  run,
  select,
  toArray,
  traversal,
  values,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  g.addVertex({
    id: `v${i}`,
    labels: i % 2 === 0 ? ['P', 'Q'] : ['P'],
    properties: i % 6 === 1 ? {} : { n: (i * 7) % 11 },
  });
}

// Item 3692: a vertex labelled LATE, so the `Q` bucket's order is not the id order.
g.setVertexLabels(g.getVertexById('v1')!, ['P', 'Q']);

for (let e = 0; e < 110; e += 1) {
  const from = (e * 7) % 40;

  // Every fifth vertex has no out-edges, so it is a first-hop target that emits nothing.
  if (from % 5 === 4) {
    continue;
  }

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${e % 13 === 0 ? from : (e * 13 + 5) % 40}`)!,
    labels: e === 6 ? ['E', 'F'] : [e % 3 === 0 ? 'F' : 'E'],
    properties: {},
  });
}

type Step = Parameters<typeof traversal>[number];

const HOPS: [string, (t: string) => Step][] = [
  ['out', (t) => out(t)],
  ['in', (t) => inV(t)],
];

const json = (rows: unknown): string =>
  JSON.stringify(rows, (_k, v: unknown) =>
    v !== null && typeof v === 'object' && 'id' in v && 'labels' in v ? `@${String(v.id)}` : v,
  );

describe('a middle tag read back after one more hop (item 3687)', () => {
  for (const [sn, start] of [
    ['V()', []],
    ['V().hasLabel(Q)', [hasLabel('Q')]],
  ] as [string, Step[]][]) {
    for (const [n1, h1] of HOPS) {
      for (const [n2, h2] of HOPS) {
        for (const [t1, t2] of [
          ['E', 'E'],
          ['E', 'F'],
          ['F', 'E'],
        ]) {
          for (const read of [[], [values('n')]] as Step[][]) {
            const name = `${sn}.${n1}(${t1}).as(a).${n2}(${t2}).select(a)${read.length > 0 ? '.values(n)' : ''}`;

            test(name, () => {
              const oracle = traversal(
                V(),
                ...start,
                h1(t1),
                as_('a'),
                identity(),
                h2(t2),
                select('a'),
                ...read,
              );
              const oracleBefore = midTagSelectRunsForTest();
              const expected = json(toArray(oracle, g));

              // NOT VACUOUS: the oracle must take the generic pipeline, not this rung.
              expect(midTagSelectRunsForTest()).toBe(oracleBefore);

              const before = midTagSelectRunsForTest();
              const plan = () =>
                traversal(V(), ...start, h1(t1), as_('a'), h2(t2), select('a'), ...read);

              expect(json(toArray(plan(), g))).toBe(expected);
              expect(json([...run(plan(), g)])).toBe(expected);
              expect(midTagSelectRunsForTest() - before).toBe(2);
            });
          }
        }
      }
    }
  }

  // (`hasLabel(Q, P)` is NOT a decline case here: every vertex carries `P`, so the planner drops the gate as vacuous.)
  test('declines a two-label hop, both(), a select with a by, and a second tag', () => {
    const before = midTagSelectRunsForTest();

    for (const plan of [
      traversal(V(), out('E', 'F'), as_('a'), out('E'), select('a')),
      traversal(V(), both('E'), as_('a'), out('E'), select('a')),
      traversal(V(), out('E'), as_('a'), out('E'), select('a').by('n')),
      traversal(V(), out('E'), as_('a'), out('E'), as_('b'), select('a')),
    ]) {
      toArray(plan, g);
    }

    expect(midTagSelectRunsForTest()).toBe(before);
  });
});
