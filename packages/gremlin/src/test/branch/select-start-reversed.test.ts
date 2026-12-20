/**
 * Item 3311: `V().as(a).<hops>.select(a).by(k).order()…` is normalized to `V().<hops reversed>.values(k).order()…`.
 * ORACLE: an `identity()` after the tag (the pass declines: no hop follows the tag). Compared POSITIONALLY: after the
 * order, equal values are the same value. The fixture has missing keys (dropped by both), stored nulls (kept by both),
 * strings and numbers, parallel edges and self-loops, so the start multiplicities are uneven. (No `-0`: its order
 * against `0` within a tie is the walk's, item 3162's open note.)
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeSelectStartReversed } from '../../executor/branch/select-start-reversed.js';
import {
  Order,
  V,
  as_,
  both,
  has,
  hasLabel,
  identity,
  in_,
  limit,
  order,
  path,
  out,
  range,
  select,
  tail,
  toArray,
  traversal,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const N_OF = [5, 3, null, 'b', 7, 3, 'a', 12, 5];

  for (let i = 0; i < 27; i += 1) {
    // `k` UNIQUE, for the gated shapes (a shared top value would hide a dropped label).
    const props: Record<string, unknown> = { k: i };

    if (i % 7 !== 3) {
      props.n = N_OF[i % N_OF.length];
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  let e = 0;

  for (let i = 0; i < 27; i += 1) {
    for (let j = 0; j < i % 4; j += 1) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 5 + 2) % 27}`)!,
        labels: [e % 5 === 0 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  g.addEdge({
    id: 'loop',
    from: g.getVertexById('v4')!,
    to: g.getVertexById('v4')!,
    labels: ['E'],
    properties: {},
  });

  return g;
};

const t = traversal;

type Mk = (o: boolean) => ReturnType<typeof traversal>;

const id = (o: boolean): never[] => (o ? [identity()] : []) as never[];

const SHAPES: [string, Mk][] = [
  // Item 3312: start GATES move after the reversed hops.
  [
    'hasLabel(Q).out, desc, limit 5',
    (o) =>
      t(
        V(),
        hasLabel('Q'),
        as_('a'),
        ...id(o),
        out('E'),
        select('a').by('k'),
        order().by(Order.desc),
        limit(5),
      ),
  ],
  [
    'has(n).out.in, asc, range',
    (o) =>
      t(
        V(),
        has('n'),
        hasLabel('Q'),
        as_('a'),
        ...id(o),
        out('E'),
        in_('E'),
        select('a').by('k'),
        order(),
        range(1, 8),
      ),
  ],
  // An ASYMMETRIC chain: `out.in` is a palindrome once flipped, so it cannot show a missing reversal.
  [
    'out(E).out(F), desc, limit 6',
    (o) =>
      t(
        V(),
        as_('a'),
        ...id(o),
        out('E'),
        out('F'),
        select('a').by('n'),
        order().by(Order.desc),
        limit(6),
      ),
  ],
  [
    'out, desc, limit 5',
    (o) =>
      t(V(), as_('a'), ...id(o), out('E'), select('a').by('n'), order().by(Order.desc), limit(5)),
  ],
  [
    'in, asc, whole stream',
    (o) => t(V(), as_('a'), ...id(o), in_('E'), select('a').by('n'), order()),
  ],
  [
    'out.in, range 2..9',
    (o) =>
      t(V(), as_('a'), ...id(o), out('E'), in_('E'), select('a').by('n'), order(), range(2, 9)),
  ],
  [
    'both, desc, tail 4',
    (o) => t(V(), as_('a'), ...id(o), both(), select('a').by('n'), order().by(Order.desc), tail(4)),
  ],
];

describe('select(start).by(k) after hops, reversed into values(k) (item 3311)', () => {
  const g = build();

  for (const [name, mk] of SHAPES) {
    test(name, () => {
      const plan = mk(false);
      const oracle = mk(true);

      expect(normalizeSelectStartReversed(plan)).not.toBe(plan);
      expect(normalizeSelectStartReversed(oracle)).toBe(oracle);
      expect(toArray(plan, g)).toEqual(toArray(oracle, g));
    });
  }

  test('not vacuous: missing keys are dropped and multiplicities are uneven', () => {
    const rows = toArray(t(V(), as_('a'), identity(), out('E'), select('a').by('n'), order()), g);
    const walks = toArray(t(V(), out('E')), g).length;

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(walks);
    expect(rows).toContain(null);
  });

  test('declines: no order after, a second tag, a later path reader', () => {
    for (const plan of [
      t(V(), as_('a'), out('E'), select('a').by('n'), limit(3)),
      t(V(), as_('a'), out('E'), as_('b'), select('a').by('n'), order()),
      // A path reader AFTER the order: the rewritten plan's path would hold the reversed walk.
      t(V(), as_('a'), out('E'), select('a').by('n'), order(), path()),
    ]) {
      expect(normalizeSelectStartReversed(plan)).toBe(plan);
    }
  });
});
