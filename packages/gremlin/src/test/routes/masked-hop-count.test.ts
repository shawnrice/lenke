/**
 * Item 3134: `<start filters>.<out|in|both>(T?).<hasLabel …>+.count()` with a far side of LABEL TESTS ONLY reads a
 * per-call slot mask over the cached CSR, from the SECOND ask of a shape in one topology generation (the first takes
 * the per-edge walk). ORACLE: an `identity()` after the hop, which the count rung refuses. Every query runs TWICE so
 * the second run takes the mask; then a write starts a new generation and both asks run again.
 *
 * The fixture: multi-label vertices, self-loops, two edge types, dead ends, and start / far label sets that are not
 * vacuous. `chainCsrWarm`'s policy is pinned on its own.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { chainCsrWarm } from '../../executor/routes/count-shortcut.js';
import {
  V,
  both,
  count,
  has,
  hasLabel,
  identity,
  in_,
  out,
  toArray,
  traversal,
} from '../../index.js';

const N = 30;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    let labels = ['P'];

    if (i % 3 === 0) {
      labels = ['P', 'Q'];
    } else if (i % 5 === 1) {
      labels = ['R'];
    }

    g.addVertex({ id: `v${i}`, labels, properties: { k: i % 4 } });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    if (i % 7 === 6) {
      continue;
    }

    for (let j = 0; j <= i % 3; j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${j === 1 && i % 4 === 0 ? i : (i * 7 + j * 5 + 3) % N}`)!,
        labels: [j === 2 ? 'F' : 'E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

type Hop = typeof out;
type Mk = (oracle: boolean) => ReturnType<typeof traversal>;

const shapes = (): [string, Mk][] => {
  const hops: [string, Hop][] = [
    ['out', out],
    ['in', in_],
    ['both', both],
  ];
  const result: [string, Mk][] = [];

  for (const [hn, hop] of hops) {
    for (const types of [['E'], []] as string[][]) {
      const h = (): ReturnType<Hop> => hop(...types);
      const tag = `${hn}(${types.join(',')})`;

      result.push(
        [
          `hasLabel(Q).${tag}.hasLabel(Q).count()`,
          (o) =>
            traversal(V(), hasLabel('Q'), h(), ...(o ? [identity()] : []), hasLabel('Q'), count()),
        ],
        [
          `V().${tag}.hasLabel(R).count()`,
          (o) => traversal(V(), h(), ...(o ? [identity()] : []), hasLabel('R'), count()),
        ],
        [
          `hasLabel(P).has(k,1).${tag}.hasLabel(Q, R).count()`,
          (o) =>
            traversal(
              V(),
              hasLabel('P'),
              has('k', 1),
              h(),
              ...(o ? [identity()] : []),
              hasLabel('Q', 'R'),
              count(),
            ),
        ],
        [
          `hasLabel(Q).${tag}.hasLabel(P).hasLabel(Q).count()`,
          (o) =>
            traversal(
              V(),
              hasLabel('Q'),
              h(),
              ...(o ? [identity()] : []),
              hasLabel('P'),
              hasLabel('Q'),
              count(),
            ),
        ],
      );
    }
  }

  return result;
};

describe('masked far-label hop count (item 3134)', () => {
  for (const [name, mk] of shapes()) {
    test(name, () => {
      const g = build();
      const want = toArray(mk(true), g);

      // First ask: the per-edge walk. Second: the mask over the now-built tables.
      expect(toArray(mk(false), g)).toEqual(want);
      expect(toArray(mk(false), g)).toEqual(want);

      // A write starts a new generation: both asks again, against a fresh oracle.
      g.addEdge({
        id: 'late',
        from: g.getVertexById('v3')!,
        to: g.getVertexById('v6')!,
        labels: ['E'],
        properties: {},
      });

      const after = toArray(mk(true), g);

      expect(toArray(mk(false), g)).toEqual(after);
      expect(toArray(mk(false), g)).toEqual(after);
    });
  }

  test('chainCsrWarm: false on the first ask, true on the second, reset by a write', () => {
    const g = build();

    expect(chainCsrWarm(g, true, ['E'])).toBe(false);
    expect(chainCsrWarm(g, true, ['E'])).toBe(true);
    // Another shape is its own ask.
    expect(chainCsrWarm(g, false, ['E'])).toBe(false);

    g.addEdge({
      id: 'late',
      from: g.getVertexById('v1')!,
      to: g.getVertexById('v2')!,
      labels: ['E'],
      properties: {},
    });

    expect(chainCsrWarm(g, true, ['E'])).toBe(false);
  });
});
