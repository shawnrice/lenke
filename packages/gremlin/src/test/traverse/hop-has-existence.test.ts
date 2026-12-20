import { describe, expect, test } from 'bun:test';

/**
 * Item 3010: `where|filter|not(<vertex hop>.has(…)…)` answered from the adjacency buckets. ORACLE: the same sub-plan
 * with a trailing `dedupe()`, which cannot change whether anything exists and which the fusion refuses (it admits
 * only `has` after the hop), so the general sub-pipeline answers. Compared IN ORDER: a filter keeps the scan order.
 */
import { Graph } from '@lenke/core';

import { hopThenHasExistence } from '../../executor/routes/sub-plan-existence.js';
import {
  V,
  both,
  count,
  dedupe,
  filter,
  gt,
  has,
  in_,
  lt,
  neq,
  not,
  out,
  toArray,
  traversal,
  values,
  where,
  within,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    // `k` is ABSENT on some, NULL on some, a STRING on one (incomparable to a number), a small int elsewhere.
    if (i % 5 !== 2) {
      properties.k = i % 7 === 0 ? null : i % 3;
    }

    if (i === 11) {
      properties.k = '1';
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: { k: 1 },
    });
  };

  // Every fourth vertex has no out-edge of type E.
  for (let i = 0; i < 26; i += 1) {
    if (i % 4 !== 0) {
      edge(i, (i * 7 + 3) % 26, ['E']);
    }

    if (i % 3 === 1) {
      edge(i, (i * i + 5) % 26, ['F']);
    }
  }

  edge(5, 5, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);

  return g;
};

type Sub = ReturnType<typeof traversal>;
type Hop = ReturnType<typeof out>;

const hops: [string, () => Hop][] = [
  ['out(E)', () => out('E')],
  ['in(E)', () => in_('E')],
  ['both(E)', () => both('E')],
  ['out()', () => out()],
  ['out(E,F)', () => out('E', 'F')],
  ['in(F)', () => in_('F')],
];

const filters: [string, () => ReturnType<typeof has>[]][] = [
  ['has(k,1)', () => [has('k', 1)]],
  ['has(k,gt(1))', () => [has('k', gt(1))]],
  ['has(k,neq(1))', () => [has('k', neq(1))]],
  ['has(k,within(0,2))', () => [has('k', within(0, 2))]],
  ['has(k,null)', () => [has('k', null)]],
  ['has(k,1).has(n,lt(15))', () => [has('k', 1), has('n', lt(15))]],
];

const sub = (hop: () => Hop, fs: () => ReturnType<typeof has>[], oracle: boolean): Sub =>
  oracle ? traversal(hop(), ...fs(), dedupe()) : traversal(hop(), ...fs());

describe('a vertex hop followed by has() filters, as a sub-plan existence test (item 3010)', () => {
  const g = build();

  for (const [hn, hop] of hops) {
    for (const [fn, fs] of filters) {
      for (const [wn, wrap] of [
        ['where', where],
        ['filter', filter],
        ['not', not],
      ] as const) {
        const name = `${wn}(${hn}.${fn})`;

        test(name, () => {
          const run = (oracle: boolean) =>
            toArray(traversal(V(), wrap(sub(hop, fs, oracle)), values('n')), g);

          expect(run(false)).toEqual(run(true));
        });
      }
    }
  }

  test('count() after it, and a non-vertex stream (values) is dropped like the general path', () => {
    const fast = traversal(V(), out('E'), where(traversal(out('E'), has('k', 1))), count());
    const slow = traversal(
      V(),
      out('E'),
      where(traversal(out('E'), has('k', 1), dedupe())),
      count(),
    );

    expect(toArray(fast, g)).toEqual(toArray(slow, g));
    expect(
      toArray(traversal(V(), values('n'), where(traversal(out('E'), has('k', 1)))), g),
    ).toEqual(
      toArray(traversal(V(), values('n'), where(traversal(out('E'), has('k', 1), dedupe()))), g),
    );
  });

  test('not vacuous: the filter keeps some and drops some', () => {
    const kept = toArray(traversal(V(), where(traversal(out('E'), has('k', 1))), values('n')), g);

    expect(kept.length).toBeGreaterThan(2);
    expect(kept.length).toBeLessThan(
      toArray(traversal(V(), where(traversal(out('E'))), values('n')), g).length,
    );
  });

  test('the gate: a vertex hop then only has() steps; an edge hop, a bare hop, another step decline', () => {
    expect(hopThenHasExistence(traversal(out('E'), has('k', 1)))).toBeDefined();
    expect(hopThenHasExistence(traversal(out('E')))).toBeUndefined();
    expect(hopThenHasExistence(traversal(out('E'), has('k', 1), dedupe()))).toBeUndefined();
    expect(hopThenHasExistence(traversal(out('E'), out('E'), has('k', 1)))).toBeUndefined();
  });
});
