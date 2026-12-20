import { describe, expect, test } from 'bun:test';

/**
 * Item 3148: `RETURN DISTINCT <x> ORDER BY <x> [SKIP s] LIMIT l` over one hop keeps only the best `s + l` distinct values
 * (`distinctTop`). ORACLE: the same query WITHOUT `LIMIT` / `SKIP` (the full path: every distinct row, a stable sort),
 * sliced here. Compared POSITIONALLY. The values cover ties under the comparator, `0` / `-0`, `NaN`, nulls (both NULLS
 * placements), numbers mixed with strings, and — in a second graph — LISTS, which must abort to the full path.
 */
import { Graph } from '@lenke/core';

import { distinctTop } from '../../executor/distinct/distinct-top.js';
import { query } from '../../index.js';

const VALUES: unknown[] = [
  5,
  3,
  -0,
  0,
  Number.NaN,
  null,
  'b',
  'a',
  3,
  2.5,
  7,
  'b',
  Number.NaN,
  1,
  9,
  -4,
];

const build = (withLists: boolean): Graph => {
  const g = new Graph();
  const N = 40;

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = {};
    const v = VALUES[(i * 7) % VALUES.length];

    if (i % 9 !== 4) {
      properties.x = withLists && i === 17 ? [1, 2] : v;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['Q', 'P'] : ['P'], properties });
  }

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 1 + (i % 3); j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 5 + j * 11 + 3) % N}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const ORDERS = [
  'ORDER BY x',
  'ORDER BY x DESC',
  'ORDER BY x NULLS FIRST',
  'ORDER BY x DESC NULLS LAST',
];
const PAGES: [number, number][] = [
  [0, 1],
  [0, 3],
  [0, 5],
  [2, 4],
  [0, 50],
];

describe('ordered DISTINCT page from the best skip + limit values (item 3148)', () => {
  for (const withLists of [false, true]) {
    const g = build(withLists);

    for (const order of ORDERS) {
      for (const [skip, limit] of PAGES) {
        const page = `${skip > 0 ? `SKIP ${skip} ` : ''}LIMIT ${limit}`;
        const base = `MATCH (a:Q)-[:E]->(z) RETURN DISTINCT z.x AS x ${order}`;

        test(`${withLists ? '[lists] ' : ''}${base} ${page}`, () => {
          const full = query(g, base);

          expect(JSON.stringify(query(g, `${base} ${page}`))).toBe(
            JSON.stringify(full.slice(skip, skip + limit)),
          );
        });
      }
    }
  }

  test('the collector: NaN is one value, 0 / -0 are one, and comparator ties keep FIRST-SEEN order', () => {
    const top = distinctTop(10, false, undefined);

    for (const v of [Number.NaN, 3, Number.NaN, -0, 0, 3]) {
      top.add(v);
    }

    expect(top.values().length).toBe(3);
    expect(top.values().filter((v) => Number.isNaN(v)).length).toBe(1);

    // `null` and `undefined` are the one pair of DISTINCT primitives `compareSort` calls equal (probed, item 3148).
    // Through the rung an absent key arrives as `null` (`propOf`), so this pins the collector's own contract.
    const tie = distinctTop(10, false, undefined);

    tie.add(null);
    tie.add(undefined);
    expect(tie.values()).toEqual([null, undefined]);
  });

  test('a list value overflows the collector (the caller runs the full path)', () => {
    const top = distinctTop(3, false, undefined);

    top.add(1);
    expect(top.overflowed()).toBe(false);
    top.add([1, 2]);
    expect(top.overflowed()).toBe(true);
  });
});
