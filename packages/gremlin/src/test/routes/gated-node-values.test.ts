// Item 3603: `V().<vertex gates incl. where / and / not>.values(k)` as one gated scan (`gatedNodeValues`), rows and
// with a residual (`gatedValuesResidual`: `sum`, `count`, `max`, `fold`), and the bare one-type hop gate read by bucket
// size. ORACLE: an `identity()` right after `V()`, which no rung admits, so the pipeline runs. Rows are compared IN
// ORDER (the scan visits `verticesById` in the pipeline's own source order). The fixture has missing keys, a stored
// null, a stored `undefined`, sinks, sources, isolated vertices, two edge types, and edges REMOVED after insertion (emptied buckets).
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { gatedNodeValuesForTest } from '../../executor/routes/gated-node-values.js';
import {
  V,
  gte,
  eq,
  gt,
  is,
  count,
  and,
  fold,
  has,
  hasLabel,
  hasNot,
  identity,
  in_,
  max,
  not,
  out,
  sum,
  toArray,
  traversal,
  values,
  where,
} from '../../index.js';

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  const properties: Record<string, unknown> = { k: i % 4 };

  if (i % 6 !== 0) {
    properties.n = i % 9 === 4 ? null : i;
  }

  // A STORED `undefined`: `values(n)` emits it (`n in props`), as the pipeline does.
  if (i === 13 || i === 17) {
    properties.n = undefined;
  }

  g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
}

const removed = [];

for (let e = 0; e < 70; e += 1) {
  const edge = g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${e % 25}`)!,
    to: g.getVertexById(`v${10 + ((e * 7) % 25)}`)!,
    labels: [e % 4 === 0 ? 'F' : 'E'],
    properties: {},
  });

  if (e % 9 === 0) {
    removed.push(edge);
  }
}

for (const edge of removed) {
  g.removeEdge(edge);
}

type Step = Parameters<typeof traversal>[number];
const t = traversal;

const GATES: [string, Step[], boolean][] = [
  ['and(out(), in())', [and(t(out('E')), t(in_('E')))], true],
  ['where(out()).where(in())', [where(t(out('E'))), where(t(in_('E')))], true],
  ['not(out(F)).where(in())', [not(t(out('F'))), where(t(in_('E')))], true],
  ['has(k, 1).where(out())', [has('k', 1), where(t(out('E')))], true],
  ['and(out().has(k, 2), hasNot(z))', [and(t(out('E'), has('k', 2)), t(hasNot('z')))], true],
  [
    'hasLabel(Q).where(out()).where(in()) (declines)',
    [hasLabel('Q'), where(t(out('E'))), where(t(in_('E')))],
    false,
  ],
  ['has(k, 1) (no existence: declines)', [has('k', 1)], false],
  // Item 3620: item 2989's degree test as a gate.
  ['where(out().count().is(gt(2)))', [where(t(out('E'), count(), is(gt(2))))], true],
  ['where(in().count().is(eq(0)))', [where(t(in_('E'), count(), is(eq(0))))], true],
  [
    'has(k, 1).where(out(F).count().is(gte(1)))',
    [has('k', 1), where(t(out('F'), count(), is(gte(1))))],
    true,
  ],
];

describe('a gate chain before values(k) as one scan (item 3603)', () => {
  for (const [name, gates, routed] of GATES) {
    // NO `count` tail: `values(k).count()` is rewritten to a `hasKey` count first (item 2061), another rung, whose
    // `present` test disagrees with the pipeline on the stored `undefined` here. That is item 2916's open owner
    // question, which this test must not pin either way.
    for (const [tailName, tail] of [
      ['rows', []],
      ['sum', [sum()]],
      ['max', [max()]],
      ['fold', [fold()]],
    ] as [string, Step[]][]) {
      test(`${name}.values(n) ${tailName}`, () => {
        const expected = toArray(t(V(), identity(), ...gates, values('n'), ...tail), g);
        const before = gatedNodeValuesForTest();

        expect(toArray(t(V(), ...gates, values('n'), ...tail), g)).toEqual(expected);
        expect(gatedNodeValuesForTest() > before).toBe(routed);
      });
    }
  }

  test('not vacuous: the chain keeps fewer rows than the bare scan', () => {
    const all = toArray(t(V(), values('n')), g).length;
    const kept = toArray(t(V(), and(t(out('E')), t(in_('E'))), values('n')), g).length;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(all);
  });
});
