/**
 * Item 2897 — `filteredHopCount`'s DENSE arm: on the SECOND ask of a one-type hop with no index to
 * seek, `V().out(T).has(…).count()` sums the reverse-walk degree from the slot CSR (`len[slot]`) over
 * far vertices passing the filters, instead of a `Map.get` + `.size` per vertex.
 *
 * The arm engages only from the second ask (`seenBefore`), so every query here is asked REPEATEDLY
 * and each answer checked against a brute-force walk, not against the engine. The fixture is built so
 * the degree being summed is NOT the vertex's total degree: a second edge type `F` lands on vertices
 * too (some carry only `F` edges — degree 0 in `E`, which the arm skips), one edge carries BOTH
 * types, and the filter keys are absent on some vertices and `null` on others. A property write
 * between asks must be seen (the CSR holds vertices, not values), and a topology write must not reuse
 * a stale CSR.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';
import type { Vertex } from '@lenke/core';

import { V, count, gt, has, hasLabel, in_, out, toArray, traversal } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const M = 50;

  for (let i = 0; i < M; i += 1) {
    const props: Record<string, unknown> = i % 4 === 0 ? {} : { k: i % 4 === 1 ? null : i };

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['A', 'B'] : ['A'], properties: props });
  }

  let e = 0;
  const link = (from: number, to: number, labels: string[]): void => {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
    e += 1;
  };

  for (let i = 0; i < M; i += 1) {
    link(i, (i * 7 + 1) % M, ['E']);
    link(i, (i * 11 + 3) % M, ['E']);
    link(i, (i * 13 + 5) % M, ['F']);
  }

  link(2, 9, ['E', 'F']);

  return g;
};

/** Edges of type `t` arriving at (`forward`) or leaving (`!forward`) a vertex passing `keep`. */
const brute = (g: Graph, forward: boolean, t: string, keep: (v: Vertex) => boolean): number => {
  let n = 0;

  for (const v of g.verticesById.values()) {
    for (const edge of (forward ? v.adjFrom : v.adjTo)?.get(t) ?? []) {
      if (keep(forward ? edge.to : edge.from)) {
        n += 1;
      }
    }
  }

  return n;
};

const asked = (g: Graph, plan: Parameters<typeof toArray>[0]): unknown[] =>
  [0, 1, 2, 3].map(() => toArray(plan, g)[0]);

const hasK = (v: Vertex): boolean => 'k' in v.properties;
const kGt =
  (x: number) =>
  (v: Vertex): boolean =>
    typeof v.properties.k === 'number' && v.properties.k > x;

describe('filteredHopCount dense arm (item 2897)', () => {
  test('the fixture is not vacuous: the filter and the edge type each change the answer', () => {
    const g = build();

    expect(brute(g, true, 'E', hasK)).toBeLessThan(brute(g, true, 'E', () => true));
    expect(brute(g, true, 'E', hasK)).not.toBe(brute(g, true, 'F', hasK));
  });

  const cases: [string, (g: Graph) => [Parameters<typeof toArray>[0], number]][] = [
    [
      'out(E).has(k)',
      (g) => [traversal(V(), out('E'), has('k'), count()), brute(g, true, 'E', hasK)],
    ],
    [
      'in(E).has(k)',
      (g) => [traversal(V(), in_('E'), has('k'), count()), brute(g, false, 'E', hasK)],
    ],
    [
      'out(F).has(k, gt(20))',
      (g) => [traversal(V(), out('F'), has('k', gt(20)), count()), brute(g, true, 'F', kGt(20))],
    ],
    [
      'out(E).hasLabel(B)',
      (g) => [
        traversal(V(), out('E'), hasLabel('B'), count()),
        brute(g, true, 'E', (v) => v.labelSet.has('B')),
      ],
    ],
    [
      'out(E).hasLabel(B).has(k, gt(10))',
      (g) => [
        traversal(V(), out('E'), hasLabel('B'), has('k', gt(10)), count()),
        brute(g, true, 'E', (v) => v.labelSet.has('B') && kGt(10)(v)),
      ],
    ],
  ];

  for (const [name, make] of cases) {
    test(`${name}: every ask, first through fourth, equals the brute-force count`, () => {
      const g = build();
      const [plan, want] = make(g);

      expect(asked(g, plan)).toStrictEqual([want, want, want, want]);
    });
  }

  test('a PROPERTY write between asks is seen — the CSR holds vertices, not values', () => {
    const g = build();
    const plan = traversal(V(), out('E'), has('k', gt(20)), count());

    asked(g, plan);
    g.getVertexById('v3')!.setProperty('k', 99);
    g.getVertexById('v47')!.setProperty('k', 0);

    expect(asked(g, plan)).toStrictEqual(Array(4).fill(brute(g, true, 'E', kGt(20))));
  });

  test('a TOPOLOGY write between asks does not reuse a stale CSR', () => {
    const g = build();
    const plan = traversal(V(), out('E'), has('k'), count());
    const [, , , before] = asked(g, plan);

    g.addEdge({
      id: 'late',
      from: g.getVertexById('v0')!,
      to: g.getVertexById('v6')!,
      labels: ['E'],
      properties: {},
    });

    const want = brute(g, true, 'E', hasK);

    expect(want).toBe((before as number) + 1);
    expect(asked(g, plan)).toStrictEqual([want, want, want, want]);
  });
});
