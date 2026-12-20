/**
 * Item 3508: `order({ desc: true }).by(…)` is normalized into each `by`'s own direction (`normalizeOrderDescIntoBys`).
 * Every pair below compares the step-level spelling with the by-direction spelling IN ORDER (a sort's order is the
 * contract). The fixture has many ties on `k` (stability is observable), vertices without `n` or `k`, and parallel
 * edges.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeOrderDescIntoBys, normalizePlanForRun } from '../../executor/index.js';
import { Order, V, limit, order, out, toArray, traversal, values } from '../../index.js';

const g = new Graph();

for (let i = 0; i < 40; i += 1) {
  const props: Record<string, unknown> = {};

  if (i % 6 !== 2) {
    props.n = (i * 37) % 23;
  }

  if (i % 5 !== 3) {
    props.k = i % 4;
  }

  g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
}

for (let i = 0; i < 40; i += 1) {
  for (const to of [(i * 3 + 1) % 40, (i * 7 + 2) % 40, (i * 3 + 1) % 40]) {
    g.addEdge({
      id: `e${i}-${to}-${Math.random()}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: ['E'],
      properties: {},
    });
  }
}

const json = (t: ReturnType<typeof traversal>): string => JSON.stringify(toArray(t, g));

describe("a step-level desc is each by's direction (item 3508)", () => {
  test('a page: order({desc}).by(n).limit(7) is order().by(n, desc).limit(7)', () => {
    expect(
      json(traversal(V(), out('E'), order({ desc: true }).by('n'), limit(7), values('n'))),
    ).toBe(json(traversal(V(), out('E'), order().by('n', Order.desc), limit(7), values('n'))));
  });

  test('two keys, the second with its OWN asc: the by keeps it, the first takes desc', () => {
    const want = json(
      traversal(V(), out('E'), order().by('k', Order.desc).by('n', Order.asc), values('n')),
    );

    expect(
      json(traversal(V(), out('E'), order({ desc: true }).by('k').by('n', Order.asc), values('n'))),
    ).toBe(want);
    // Not vacuous: the second key's own direction matters.
    expect(
      json(traversal(V(), out('E'), order({ desc: true }).by('k').by('n'), values('n'))),
    ).not.toBe(want);
  });

  test('desc: false is asc', () => {
    expect(json(traversal(V(), order({ desc: false }).by('n'), values('n')))).toBe(
      json(traversal(V(), order().by('n', Order.asc), values('n'))),
    );
  });

  test('a full sort, ties in arrival order', () => {
    expect(json(traversal(V(), out('E'), order({ desc: true }).by('k'), values('n')))).toBe(
      json(traversal(V(), out('E'), order().by('k', Order.desc), values('n'))),
    );
  });

  test('the normalized plan: no step desc, directions on the bys; a keyless desc order is left alone', () => {
    const plan = normalizeOrderDescIntoBys(
      traversal(V(), out('E'), order({ desc: true }).by('k').by('n', Order.asc), values('n')),
    );
    const step = plan.steps[2] as { desc?: boolean; bys?: { direction?: string }[] };

    expect(step.desc).toBeUndefined();
    expect(step.bys?.map((b) => b.direction)).toEqual(['desc', 'asc']);

    const keyless = traversal(V(), values('n'), order({ desc: true }));

    expect(normalizeOrderDescIntoBys(keyless)).toBe(keyless);
  });

  test('the ROUTE: normalizePlanForRun applies it (a route choice is answer-equivalent, so it is pinned directly)', () => {
    const plan = normalizePlanForRun(
      traversal(V(), out('E'), order({ desc: true }).by('n'), limit(7), values('n')),
    );
    const step = plan.steps.find((x) => x.kind === 'order') as { desc?: boolean } | undefined;

    expect(step).toBeDefined();
    expect(step?.desc).toBeUndefined();
  });
});
