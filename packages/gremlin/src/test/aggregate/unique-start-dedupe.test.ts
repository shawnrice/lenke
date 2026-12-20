/**
 * Item 3715: a bare `dedup()` a bare `V()` / `E()` reaches through non-duplicating steps is the identity and is cut
 * (`normalizeUniqueStartDedupe`). Each cut shape is checked twice: the pass changes the plan, and the answer is the
 * same as the plan WITHOUT the `dedup` written at all (the stream really was distinct). Each refusal is a shape where
 * the `dedup` can matter.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeUniqueStartDedupe } from '../../executor/aggregate/unique-start-dedupe.js';
import {
  E,
  V,
  as_,
  count,
  dedupe,
  has,
  hasLabel,
  out,
  skip,
  take,
  toArray,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: [i % 2 === 0 ? 'P' : 'Q'], properties: { k: i % 3, n: i } });
  }

  for (let i = 0; i < 20; i += 1) {
    for (let j = 1; j <= 3; j += 1) {
      g.addEdge({
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * j + 1) % 20}`)!,
        labels: ['E'],
        properties: { w: j },
      });
    }
  }

  return g;
};

const sorted = (xs: unknown[]): string =>
  JSON.stringify(xs.map((x) => JSON.stringify(x)).toSorted());

describe('a dedup right behind a unique start is cut (item 3715)', () => {
  const g = build();
  const CUT: [string, ReturnType<typeof traversal>, ReturnType<typeof traversal>][] = [
    ['V().dedup().count()', traversal(V(), dedupe(), count()), traversal(V(), count())],
    [
      "V().hasLabel('P').dedup().values(n)",
      traversal(V(), hasLabel('P'), dedupe(), values('n')),
      traversal(V(), hasLabel('P'), values('n')),
    ],
    ['E().dedup().count()', traversal(E(), dedupe(), count()), traversal(E(), count())],
    [
      "V().as('a').has(k, 1).take(5).dedup().values(n)",
      traversal(V(), as_('a'), has('k', 1), take(5), dedupe(), values('n')),
      traversal(V(), as_('a'), has('k', 1), take(5), values('n')),
    ],
    [
      'V().skip(3).dedup().out().count()',
      traversal(V(), skip(3), dedupe(), out('E'), count()),
      traversal(V(), skip(3), out('E'), count()),
    ],
  ];

  for (const [name, plan, without] of CUT) {
    test(name, () => {
      expect(normalizeUniqueStartDedupe(plan)).not.toBe(plan);
      expect(sorted(toArray(plan, g))).toBe(sorted(toArray(without, g)));
    });
  }

  test('NOT cut where the dedup can matter', () => {
    for (const [i, plan] of [
      // a hop can reach one vertex twice
      traversal(V(), out('E'), dedupe(), count()),
      // by a key: one per KEY, not per element
      traversal(V(), dedupe().by('k'), count()),
      // by tags: reads the path
      traversal(V(), as_('a'), dedupe('a'), count()),
      // ids on the start may repeat
      traversal(V('v1', 'v1'), dedupe(), count()),
    ].entries()) {
      expect(`${i} ${normalizeUniqueStartDedupe(plan) === plan}`).toBe(`${i} true`);
    }

    // and the answers those refusals protect
    expect(toArray(traversal(V(), out('E'), dedupe(), count()), g)).not.toEqual(
      toArray(traversal(V(), out('E'), count()), g),
    );
    expect(toArray(traversal(V(), dedupe().by('k'), count()), g)).toEqual([3]);
  });
});
