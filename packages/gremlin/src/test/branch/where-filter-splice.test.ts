/**
 * Item 3223: the sub-plan `where(body)` splices a body of pure element filters into the chain, as `filter(body)` already
 * did (item 1308). ORACLE: the same body followed by `local(identity())`, which is not a pure element filter, so the body
 * stays a sub-plan run per traverser (`whereSubPlanStep`). Over vertices and edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { flattenFilterWrappers } from '../../executor/index.js';
import {
  V,
  count,
  gt,
  has,
  hasLabel,
  hasNot,
  identity,
  is,
  local,
  not,
  out,
  outE,
  sum,
  toArray,
  traversal,
  values,
  where,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['Q'] : ['P'],
      properties: i % 5 === 0 ? { n: i } : { k: i % 3, n: i },
    });
  }

  for (let i = 0; i < 40; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 1) % 40}`)!,
        labels: ['E'],
        properties: { w: (i + j) % 4 },
      });
    }
  }

  return g;
};

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const body = (o: boolean, ...steps: unknown[]): ReturnType<typeof traversal> =>
  traversal(...((o ? [...steps, local(traversal(identity()))] : steps) as never[]));

const SHAPES: [string, Mk][] = [
  [
    'out().where(has(k, 1)).count()',
    (o) => traversal(V(), out('E'), where(body(o, has('k', 1))), count()),
  ],
  [
    'V().where(hasLabel(Q).has(k)).values(n).sum()',
    (o) => traversal(V(), where(body(o, hasLabel('Q'), has('k'))), values('n'), sum()),
  ],
  [
    'out().where(hasNot(k)).count()',
    (o) => traversal(V(), out('E'), where(body(o, hasNot('k'))), count()),
  ],
  [
    'out().where(not(has(k, 1))).count()',
    (o) => traversal(V(), out('E'), where(body(o, not(traversal(has('k', 1))))), count()),
  ],
  [
    'outE().where(has(w, 2)).count() (edges)',
    (o) => traversal(V(), outE('E'), where(body(o, has('w', 2))), count()),
  ],
  ['V().where(has(k, 2)) (the stream itself)', (o) => traversal(V(), where(body(o, has('k', 2))))],
];

describe('where(<pure element filters>) splices like filter (item 3223)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(flattenFilterWrappers(plan).steps.some((s) => s.kind === 'where')).toBe(false);
      expect(flattenFilterWrappers(oracle).steps.some((s) => s.kind === 'where')).toBe(true);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('NOT spliced: where(is(…)) over values (`is` is not a pure ELEMENT filter), same answer', () => {
    const plan = traversal(V(), values('n'), where(traversal(is(gt(20)))), sum());

    expect(flattenFilterWrappers(plan).steps.some((s) => s.kind === 'where')).toBe(true);
    expect(toArray(plan, g)).toEqual(toArray(traversal(V(), values('n'), is(gt(20)), sum()), g));
  });

  test('NOT spliced: a body that moves the element (where(out()))', () => {
    const plan = traversal(V(), where(traversal(out('E'))), count());

    expect(toArray(plan, g)).toEqual(
      toArray(traversal(V(), where(body(true, out('E'))), count()), g),
    );
  });
});
