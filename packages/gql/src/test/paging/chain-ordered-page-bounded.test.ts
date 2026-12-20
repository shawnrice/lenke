/**
 * Item 2887: the ORDERED chain rung (`detectChainOrderedProjection`) compacts its walk buffer to the
 * window's first `skip + limit` rows as it goes, instead of holding every projected row until the
 * final sort — `ORDER BY … LIMIT 10` over three hops held 266.98 MiB at 50,000 nodes, growing n^1.73.
 *
 * THE ORACLE IS THE SAME RUNG WITH COMPACTION OFF: the floor at Infinity never compacts, at 1 it
 * compacts as soon as the buffer reaches 4x the window, i.e. after nearly every source. The two must
 * agree POSITIONALLY — tie order included, which is what a compaction that broke stability would
 * change — on a tie-heavy key (`k % 7`), with SKIP, two keys in mixed directions and DISTINCT. And
 * the compaction counter must MOVE, or the bounded path never ran and the comparison is vacuous.
 */
import { afterEach, describe, expect, it } from 'bun:test';

import { Graph } from '@lenke/core';

import {
  orderedPageCompactionsForTest,
  setOrderedPageCompactFloorForTest,
} from '../../executor/match/chain-projection.ts';
import { query } from '../../index.ts';

const fixture = (): Graph => {
  const g = new Graph();
  // MORE THAN ONE COMPACTING SWEEP BLOCK (256 sources, item 2890), or the sweep never compacts.
  const n = 600;
  const vs = Array.from({ length: n }, (_, i) =>
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { k: i % 7, n: i } }),
  );

  for (let i = 0; i < n; i += 1) {
    for (const [m, c] of [
      [7, 3],
      [11, 5],
      [13, 2],
    ]) {
      g.addEdge({
        id: `e${i}-${m}`,
        from: vs[i],
        to: vs[(i * m + c) % n],
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const H3 = 'MATCH (a:P)-[:E]->(x:P)-[:E]->(y:P)-[:E]->(z:P)';

afterEach(() => {
  setOrderedPageCompactFloorForTest(65_536);
});

describe('the ordered chain rung bounds its buffer (item 2887)', () => {
  // FAR-ONLY projections (`z.k AS k`, `z.n AS m` alone) LEFT THIS LIST AT ITEM 2920: they are answered from
  // the level walk now, one row per far vertex, so no path buffer exists to compact and the counter cannot
  // move. `chain-ordered-level-rows.test.ts` pins their answers; every case here reads `a` as well.
  it.each([
    // TIE ORDER IS OBSERVABLE ONLY HERE: `s` is projected but not a sort key, so rows tied on `k` differ.
    // Every other case's tied rows are IDENTICAL, which is why a tie-reversing compaction passed them.
    `${H3} RETURN z.k AS k, a.n AS s ORDER BY k LIMIT 10`,
    `${H3} RETURN z.k AS k, a.n AS s ORDER BY k DESC, s SKIP 3 LIMIT 7`,
    // Item 3326: the FAR-ONLY `DISTINCT z.n` page left too, for item 2920's reason: `chainDistinctLevels` answers it
    // (sorted after the dedupe), with no path buffer. A WIDER DISTINCT must NOT compact: see the test below.
  ])('compaction changes nothing, row for row: %s', (q) => {
    const g = fixture();

    setOrderedPageCompactFloorForTest(Number.POSITIVE_INFINITY);
    const want = JSON.stringify(query(g, q, {}));

    setOrderedPageCompactFloorForTest(1);
    const before = orderedPageCompactionsForTest();
    const got = JSON.stringify(query(g, q, {}));

    expect(orderedPageCompactionsForTest()).toBeGreaterThan(before);
    expect(got).toBe(want);
  });

  it('a WIDER DISTINCT never compacts, and answers the whole page (item 3326, a wrong answer since 2887)', () => {
    const g = fixture();
    const q = `${H3} RETURN DISTINCT z.k AS m, a.k AS s ORDER BY m DESC, s LIMIT 4`;
    // The GENERAL path: three clauses, so no chain rung takes it.
    const want = query(
      g,
      `${H3} WITH a, z, abs(1) AS one RETURN DISTINCT z.k AS m, a.k AS s ORDER BY m DESC, s LIMIT 4`,
      {},
    );

    setOrderedPageCompactFloorForTest(1);
    const before = orderedPageCompactionsForTest();
    const got = query(g, q, {});

    // Compacting the UNDEDUPED buffer to the window kept duplicates: one row where the page has four.
    expect(got).toEqual(want);
    expect(got).toHaveLength(4);
    expect(orderedPageCompactionsForTest()).toBe(before);
  });
});
