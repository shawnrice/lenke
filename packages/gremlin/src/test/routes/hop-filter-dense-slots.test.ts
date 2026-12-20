// Item 3621: `degreeWhereReduce` / `hopFilterWalk` read the DENSE walk arrays by index (no `[vertex, ways]` pair per
// slot). The LAST slot is the last-inserted vertex, so the fixture makes that vertex reachable, passing every filter
// and the holder of the extreme value: an off-by-one at the end of the slot loop changes the answer. ORACLE: an
// `identity()` before the filter, which no rung admits.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  V,
  and,
  count,
  gte,
  has,
  identity,
  is,
  max,
  min,
  not,
  out,
  sum,
  toArray,
  traversal,
  values,
  where,
} from '../../index.js';

const g = new Graph();
const N = 30;

for (let i = 0; i < N; i += 1) {
  // The LAST vertex carries the largest `n` and the smallest `m`.
  g.addVertex({
    id: `v${i}`,
    labels: ['P'],
    properties: {
      n: i === N - 1 ? 1000 : i,
      m: i === N - 1 ? -1000 : i,
      k: i === N - 1 ? 1 : i % 3,
    },
  });
}

for (let e = 0; e < 90; e += 1) {
  const from = e % (N - 1);
  // Every third edge lands on the last vertex; the last vertex itself points back into the graph.
  const to = e % 3 === 0 ? N - 1 : (e * 7 + 1) % (N - 1);

  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${from}`)!,
    to: g.getVertexById(`v${to}`)!,
    labels: ['E'],
    properties: {},
  });
}

g.addEdge({
  id: 'back',
  from: g.getVertexById(`v${N - 1}`)!,
  to: g.getVertexById('v0')!,
  labels: ['E'],
  properties: {},
});

type Step = Parameters<typeof traversal>[number];
const t = traversal;

const CASES: [string, Step, Step[]][] = [
  ['out().where(out()).values(n).max()', where(t(out('E'))), [values('n'), max()]],
  ['out().where(out()).values(m).min()', where(t(out('E'))), [values('m'), min()]],
  ['out().where(out()).values(n).sum()', where(t(out('E'))), [values('n'), sum()]],
  ['out().not(has(k, 2)).values(n).max()', not(t(has('k', 2))), [values('n'), max()]],
  [
    'out().and(out(), has(k, 1)).values(n).max()',
    and(t(out('E')), t(has('k', 1))),
    [values('n'), max()],
  ],
  ['out().not(has(k, 2)).count()', not(t(has('k', 2))), [count()]],
  [
    'out().where(out().count().is(gte(1))).values(n).max()',
    where(t(out('E'), count(), is(gte(1)))),
    [values('n'), max()],
  ],
  [
    'out().where(out().count().is(gte(1))).values(m).min()',
    where(t(out('E'), count(), is(gte(1)))),
    [values('m'), min()],
  ],
];

describe('hop filters over the dense slots, the last slot included (item 3621)', () => {
  for (const [name, filter, tail] of CASES) {
    test(name, () => {
      const expected = toArray(t(V(), out('E'), identity(), filter, ...tail), g);

      expect(toArray(t(V(), out('E'), filter, ...tail), g)).toEqual(expected);
    });
  }
});
