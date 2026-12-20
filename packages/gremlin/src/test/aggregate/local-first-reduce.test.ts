/**
 * Item 3362: `V()[.hasLabel(L)].local(out|in(T).limit(1)).values(k).<sum|mean|min|max>()` reads each start's FIRST
 * typed-bucket neighbour (`localFirstReduce`). ORACLE: an `identity()` inside the `local` body (three steps, refused),
 * so the generic `local` runs per traverser and picks the first neighbour in its own walk order.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { localFirstReduce } from '../../executor/aggregate/local-first-reduce.js';
import {
  V,
  both,
  hasLabel,
  identity,
  in_,
  limit,
  local,
  max,
  mean,
  min,
  out,
  sum,
  toArray,
  traversal,
  values,
} from '../../index.js';

const N = 30;

const build = (odd: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = {};

    if (i % 9 === 4) {
      properties.n = null;
    } else if (i % 8 !== 5) {
      properties.n = i * 3 - 40;
    }

    if (odd && i === 7) {
      properties.n = 2.5;
    }

    if (odd && i === 11) {
      properties.n = 'x';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, label: string): void => {
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [label],
      properties: {},
    });
    e += 1;
  };

  // Every sixth vertex is a dead end; the rest get one to three E edges whose INSERTION order is not their target
  // order, an F edge first on some (a different bucket), and a self-loop on a few.
  for (let i = 0; i < N; i += 1) {
    if (i % 6 === 5) {
      continue;
    }

    if (i % 4 === 0) {
      edge(i, (i + 1) % N, 'F');
    }

    for (let j = 0; j <= i % 3; j += 1) {
      edge(i, j === 2 && i % 5 === 0 ? i : (i * 7 + (2 - j) * 11 + 3) % N, 'E');
    }
  }

  return g;
};

type Mk = (oracle: boolean) => ReturnType<typeof traversal>;

const body = (hop: () => unknown, oracle: boolean) =>
  oracle ? traversal(hop() as never, identity(), limit(1)) : traversal(hop() as never, limit(1));

const SHAPES: [string, Mk][] = [];

for (const [rn, red] of Object.entries({ sum, mean, min, max })) {
  for (const [hn, hop] of [
    ['out(E)', () => out('E')],
    ['in(E)', () => in_('E')],
  ] as const) {
    SHAPES.push(
      [
        `local(${hn}.limit(1)).values(n).${rn}()`,
        (o) => traversal(V(), local(body(hop, o)), values('n'), red()),
      ],
      [
        `hasLabel(Q).local(${hn}.limit(1)).values(n).${rn}()`,
        (o) => traversal(V(), hasLabel('Q'), local(body(hop, o)), values('n'), red()),
      ],
    );
  }
}

const settle = (mk: Mk, oracle: boolean, g: Graph): unknown => {
  try {
    return toArray(mk(oracle), g);
  } catch (error) {
    return String(error);
  }
};

describe('local(<hop>.limit(1)) under a values reducer (item 3362)', () => {
  for (const odd of [false, true]) {
    const g = build(odd);

    for (const [name, mk] of SHAPES) {
      test(`${name}${odd ? ' [a float and a string reached]' : ''}`, () => {
        expect(localFirstReduce(mk(true), g)).toBeUndefined();

        if (!odd) {
          expect(localFirstReduce(mk(false), g)).toBeDefined();
        }

        expect(settle(mk, false, g)).toEqual(settle(mk, true, g));
      });
    }
  }

  test('not vacuous: the first neighbour is not just any neighbour (a different pick changes the sum)', () => {
    const g = build(false);
    const first = toArray(
      traversal(V(), local(traversal(out('E'), limit(1))), values('n'), sum()),
      g,
    );
    const all = toArray(traversal(V(), out('E'), values('n'), sum()), g);

    expect(first).not.toEqual(all);
  });

  // Item 3675: the typed CSR answers from the second ask on. A write between asks must not leave a stale first
  // neighbour: removing a start's first E edge and re-adding it moves it to the END of its Set.
  test('a first edge moved to the back of its bucket between asks (the CSR is rebuilt)', () => {
    const g = build(false);

    for (const [, mk] of SHAPES) {
      for (let rep = 0; rep < 3; rep += 1) {
        expect(settle(mk, false, g)).toEqual(settle(mk, true, g));
      }
    }

    for (const id of ['v1', 'v2', 'v8', 'v14']) {
      const v = g.getVertexById(id)!;
      const [first] = [...(v.adjFrom?.get('E') ?? [])];

      g.removeEdge(first);
      g.addEdge({
        id: `${first.id}r`,
        from: first.from,
        to: first.to,
        labels: ['E'],
        properties: {},
      });
    }

    for (const [, mk] of SHAPES) {
      for (let rep = 0; rep < 3; rep += 1) {
        expect(settle(mk, false, g)).toEqual(settle(mk, true, g));
      }
    }
  });

  test('declined: limit(2), an unlabelled or two-label hop, both(), a hop before the local', () => {
    const g = build(false);

    for (const [i, plan] of [
      traversal(V(), local(traversal(out('E'), limit(2))), values('n'), sum()),
      traversal(V(), local(traversal(out(), limit(1))), values('n'), sum()),
      traversal(V(), local(traversal(out('E', 'F'), limit(1))), values('n'), sum()),
      traversal(V(), local(traversal(both('E'), limit(1))), values('n'), sum()),
      traversal(V(), out('E'), local(traversal(out('E'), limit(1))), values('n'), sum()),
    ].entries()) {
      expect(`${i} ${localFirstReduce(plan, g) === undefined}`).toBe(`${i} true`);
    }
  });
});
