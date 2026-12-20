import { describe, expect, test } from 'bun:test';

/**
 * Item 3122: `V()[.hasLabel(L)].coalesce(<hop>, …).values(k).<reducer>()` as a weighted fold off the chain CSR. ORACLE:
 * the same traversal with `identity()` after the `coalesce`, which breaks the shape, so the generic pipeline answers.
 * The fixture has SINKS (no out-edge, so a later branch fires), a self-loop, a multi-label edge, labels that exclude,
 * and a label no edge carries.
 */
import { Graph } from '@lenke/core';

import { coalesceHopReduce } from '../../executor/branch/coalesce-hop-reduce.js';
import { run } from '../../executor/index.js';
import {
  V,
  both,
  coalesce,
  count,
  has,
  hasLabel,
  identity,
  in_,
  max,
  mean,
  min,
  out,
  sum,
  traversal,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['Q'] : ['P'],
      properties: i % 7 === 3 ? {} : { n: (i * 13) % 29 },
    });
  }

  let seed = 9;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return seed >>> 8;
  };
  let e = 0;
  const edge = (from: number, to: number, labels: string[] = ['E']): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  // Vertices 30..39 are SINKS for `E`: they only receive.
  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      edge(i, next() % 40);
    }
  }

  edge(5, 5);
  edge(7, 33, ['E', 'F']);
  edge(31, 2, ['F']);

  return g;
};

const answer = (g: Graph, t: unknown): string => JSON.stringify([...run(t as never, g)]);

describe('a coalesce of single hops under a values reducer (item 3122)', () => {
  const g = build();
  const reducers = [
    ['sum', sum],
    ['mean', mean],
    ['min', min],
    ['max', max],
  ] as const;
  const branchSets = [
    ['out(E), in(E)', () => [traversal(out('E')), traversal(in_('E'))]],
    ['in(E), out(E)', () => [traversal(in_('E')), traversal(out('E'))]],
    ['out(F), both(E)', () => [traversal(out('F')), traversal(both('E'))]],
    [
      'out(NOPE), out(F), in(E)',
      () => [traversal(out('NOPE')), traversal(out('F')), traversal(in_('E'))],
    ],
  ] as const;

  for (const [bName, branches] of branchSets) {
    for (const [rName, reducer] of reducers) {
      for (const head of [[V()], [V(), hasLabel('P')]] as const) {
        test(`${head.length === 2 ? 'hasLabel(P) ' : ''}coalesce(${bName}).values(n).${rName}()`, () => {
          const fast = traversal(...head, coalesce(...branches()), values('n'), reducer());
          const slow = traversal(
            ...head,
            coalesce(...branches()),
            identity(),
            values('n'),
            reducer(),
          );

          // Item 3141: behind the second-ask CSR policy, so the FIRST ask of a shape may decline; the second answers.
          void coalesceHopReduce(fast, g);
          expect(coalesceHopReduce(fast as never, g)).not.toBeUndefined();
          expect(answer(g, fast)).toBe(answer(g, slow));
        });
      }
    }
  }

  // Item 3584: a GATED arm whose edges all FAIL the gate yields nothing, so `coalesce` falls through to the next arm.
  // An arm with edges but no passing one must not count as yielding (`has(k, 99)` matches no vertex here).
  test('a gated arm with edges but no passing far vertex falls through to the next arm', () => {
    const fast = traversal(
      V(),
      coalesce(traversal(out('E'), has('k', 99)), traversal(in_('E'))),
      count(),
    );
    const slow = traversal(
      V(),
      coalesce(traversal(out('E'), has('k', 99)), traversal(in_('E'))),
      identity(),
      count(),
    );

    void coalesceHopReduce(fast, g);
    expect(coalesceHopReduce(fast as never, g)).not.toBeUndefined();
    expect(answer(g, fast)).toBe(answer(g, slow));
  });

  test('item 3141: on a FRESH graph the first ask declines (cold tables), the second answers', () => {
    const h = build();
    const t = traversal(
      V(),
      coalesce(traversal(out('E')), traversal(in_('E'))),
      values('n'),
      sum(),
    );

    expect(coalesceHopReduce(t as never, h)).toBeUndefined();
    expect(coalesceHopReduce(t as never, h)).not.toBeUndefined();
  });

  test('declines a branch that is not one labelled hop', () => {
    expect(
      coalesceHopReduce(
        traversal(
          V(),
          coalesce(traversal(out('E'), out('E')), traversal(in_('E'))),
          values('n'),
          sum(),
        ) as never,
        g,
      ),
    ).toBeUndefined();
    expect(
      coalesceHopReduce(
        traversal(
          V(),
          coalesce(traversal(out()), traversal(in_('E'))),
          values('n'),
          sum(),
        ) as never,
        g,
      ),
    ).toBeUndefined();
  });
});
