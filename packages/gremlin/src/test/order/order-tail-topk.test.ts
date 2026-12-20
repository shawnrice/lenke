/**
 * Item 3131: `order().by(k).tail(n)` takes a bounded top-k (the FLIPPED order with later arrivals winning ties,
 * reversed) instead of sorting every traverser. ORACLE: an `identity()` between the order and the `tail`, which
 * `fuseOrderTake` does not fuse, so the full stable sort answers. Compared POSITIONALLY: the order is the contract,
 * and among equal keys the stable sort keeps arrival order, so the tail's tie members are the LATEST arrivals.
 *
 * The keys are heavily tied (`k` has 4 values over ~70 traversers) so every cut lands inside a tie group, and some
 * vertices lack `k` (filtered out of the order, TinkerPop's rule) or hold `null` or a string (mixed-type ordering).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  Order,
  V,
  effectivePlan,
  identity,
  order,
  out,
  tail,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N = 31;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = { id: i };

    if (i % 9 === 4) {
      properties.k = null;
    } else if (i % 11 === 7) {
      properties.k = 'x';
    } else if (i % 5 !== 3) {
      properties.k = i % 4;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties });
  }

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 1) % N}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

describe('order().by(k).tail(n) as a bounded top-k (item 3131)', () => {
  const g = build();

  for (const desc of [false, true]) {
    for (const n of [0, 1, 2, 5, 17, 40, 500]) {
      const name = `out().order().by(k${desc ? ', desc' : ''}).tail(${n})`;
      const ord = (): ReturnType<typeof order> =>
        desc ? order().by('k', Order.desc) : order().by('k');
      const fused = traversal(V(), out('E'), ord(), tail(n), values('id'));
      const oracle = traversal(V(), out('E'), ord(), identity(), tail(n), values('id'));

      test(name, () => {
        const plan = effectivePlan(fused, g, false);
        const step = plan.steps.find((s) => s.kind === 'order');

        // The fusion fired: without this the comparison below passes with the change reverted.
        expect(step?.kind === 'order' ? step.tailCap : undefined).toBe(n);
        expect(toArray(fused, g)).toEqual(toArray(oracle, g));
      });
    }
  }

  test('shapes the top-k leaves to the full sort agree with the oracle', () => {
    const shapes: [string, (oracle: boolean) => ReturnType<typeof traversal>][] = [
      [
        'two bys',
        (o) =>
          traversal(
            V(),
            out('E'),
            order().by('k').by('id', Order.desc),
            ...(o ? [identity()] : []),
            tail(4),
            values('id'),
          ),
      ],
      [
        'a by with its own direction',
        (o) =>
          traversal(
            V(),
            out('E'),
            order().by('k', Order.asc),
            ...(o ? [identity()] : []),
            tail(4),
            values('id'),
          ),
      ],
      [
        'an identity order over values',
        (o) => traversal(V(), out('E'), values('id'), order(), ...(o ? [identity()] : []), tail(4)),
      ],
    ];

    for (const [name, mk] of shapes) {
      expect(toArray(mk(false), g), name).toEqual(toArray(mk(true), g));
    }
  });
});
