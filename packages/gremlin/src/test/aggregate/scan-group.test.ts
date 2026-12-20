// Item 3558: a bare `V().group().by(<key>).by(values(<v>).<reducer>())` folds `graph.vertices` directly through
// `groupOverWalk` / `groupFoldOverWalk` instead of the generic `groupStep`. ORACLE: the same traversal with an
// `identity()` inserted (the fusion broken), compared as JSON with a Map written as its ENTRY LIST (so the first-seen
// group order is compared too; a bare `JSON.stringify` of a Map is `{}`). The fixture has vertices missing the key,
// vertices missing the value, a group whose every member lacks the value, string values (min / max order them), and
// a label key.
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { scanGroupRunsForTest } from '../../executor/index.js';
import {
  T,
  count,
  fold,
  group,
  identity,
  max,
  mean,
  min,
  sum,
  toArray,
  traversal,
  V,
  values,
} from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    const props: Record<string, unknown> = { s: `s${(i * 7) % 11}` };

    if (i % 9 !== 4) {
      props.k = i % 5;
    }

    // Group k = 3 has NO `n` at all; elsewhere every seventh vertex lacks it.
    if (i % 5 !== 3 && i % 7 !== 2) {
      props.n = (i * 13) % 31;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  return g;
};

const g = build();
const json = (t: ReturnType<typeof traversal>): string =>
  JSON.stringify(toArray(t, g), (_k, v: unknown) => (v instanceof Map ? [...v.entries()] : v));

const REDUCERS: [string, () => never][] = [
  ['sum', () => sum() as never],
  ['mean', () => mean() as never],
  ['min', () => min() as never],
  ['max', () => max() as never],
  ['count', () => count() as never],
  ['fold', () => fold() as never],
];

describe('a bare V().group() folds the vertex scan (item 3558)', () => {
  for (const [name, reducer] of REDUCERS) {
    test(`group().by(k).by(values(n).${name}())`, () => {
      expect(
        json(
          traversal(
            V(),
            group()
              .by('k')
              .by(traversal(values('n'), reducer())),
          ),
        ),
      ).toBe(
        json(
          traversal(
            V(),
            identity(),
            group()
              .by('k')
              .by(traversal(values('n'), reducer())),
          ),
        ),
      );
    });

    test(`group().by(label).by(values(s).${name}()) — string values`, () => {
      if (name === 'sum' || name === 'mean') {
        return;
      }

      expect(
        json(
          traversal(
            V(),
            group()
              .by(T.label)
              .by(traversal(values('s'), reducer())),
          ),
        ),
      ).toBe(
        json(
          traversal(
            V(),
            identity(),
            group()
              .by(T.label)
              .by(traversal(values('s'), reducer())),
          ),
        ),
      );
    });
  }

  test('a numeric reducer over STRING values raises alike', () => {
    const run = (t: ReturnType<typeof traversal>): string => {
      try {
        return json(t);
      } catch (error) {
        return `raised ${(error as Error).message}`;
      }
    };

    expect(
      run(
        traversal(
          V(),
          group()
            .by('k')
            .by(traversal(values('s'), sum())),
        ),
      ),
    ).toStartWith('raised');
    expect(
      run(
        traversal(
          V(),
          group()
            .by('k')
            .by(traversal(values('s'), sum())),
        ),
      ),
    ).toBe(
      run(
        traversal(
          V(),
          identity(),
          group()
            .by('k')
            .by(traversal(values('s'), sum())),
        ),
      ),
    );
  });

  test('THE ROUTE: each reducer takes the scan; the identity() oracle and a V(ids) source do not', () => {
    const ran = (t: ReturnType<typeof traversal>): number => {
      const before = scanGroupRunsForTest();

      json(t);

      return scanGroupRunsForTest() - before;
    };

    for (const [, reducer] of REDUCERS) {
      expect(
        ran(
          traversal(
            V(),
            group()
              .by('k')
              .by(traversal(values('n'), reducer())),
          ),
        ),
      ).toBe(1);
      expect(
        ran(
          traversal(
            V(),
            identity(),
            group()
              .by('k')
              .by(traversal(values('n'), reducer())),
          ),
        ),
      ).toBe(0);
    }

    expect(
      ran(
        traversal(
          V('v1', 'v2'),
          group()
            .by('k')
            .by(traversal(values('n'), sum())),
        ),
      ),
    ).toBe(0);
  });

  test('item 3559: the cursor scan crosses CURSOR_CHUNK (4,096) without dropping or repeating a vertex', () => {
    const big = new Graph();

    for (let i = 0; i < 5000; i += 1) {
      big.addVertex({ id: `b${i}`, labels: ['P'], properties: { k: i % 7, n: i } });
    }

    const out = (t: ReturnType<typeof traversal>): string =>
      JSON.stringify(toArray(t, big), (_k, v: unknown) =>
        v instanceof Map ? [...v.entries()] : v,
      );

    for (const [, reducer] of REDUCERS) {
      expect(
        out(
          traversal(
            V(),
            group()
              .by('k')
              .by(traversal(values('n'), reducer())),
          ),
        ),
      ).toBe(
        out(
          traversal(
            V(),
            identity(),
            group()
              .by('k')
              .by(traversal(values('n'), reducer())),
          ),
        ),
      );
    }
  });
});
