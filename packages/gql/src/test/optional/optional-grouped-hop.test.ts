/*
 * Item 2123 — `MATCH (a:L) OPTIONAL MATCH (a)-[:T]->(b) RETURN a.k, count(*)`.
 *
 * **THE FIXTURE MUST CONTAIN UNMATCHED ANCHORS OR IT CANNOT TEST THIS RUNG AT ALL.** The whole
 * difference from the non-OPTIONAL grouped count is `max(1, degree)`: an anchor with no qualifying edge
 * still contributes its one null-filled row. My first measurement fixture gave EVERY vertex degree 3,
 * so `max(1,d) === d` and the two arithmetics agreed — the numbers matched and proved nothing. Every
 * fixture here has zero-degree anchors, and one test asserts the two forms DISAGREE.
 *
 * THE REFERENCE IS THE GENERAL PATH, forced by an `ORDER BY` (the gate refuses one). So the expected
 * answer is the engine's own for the same question rather than a number I computed.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.js';

/** `degrees[i]` out-edges from `v{i}`, so zero-degree anchors are explicit. */
const graphOf = (degrees: readonly number[], groups = 3): Graph => {
  const g = new Graph();

  for (const [i] of degrees.entries()) {
    g.addVertex({ id: `v${i}`, labels: ['P'], properties: { k: i % groups, n: i } });
  }

  let e = 0;

  for (const [i, d] of degrees.entries()) {
    for (let j = 0; j < d; j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i + j + 1) % degrees.length}`)!,
        labels: ['E'],
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

const Q = 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS g, count(*) AS c';
const bagOf = (rows: readonly Record<string, unknown>[]): string =>
  rows
    .map((r) => `${String(r.g)}:${String(r.c)}`)
    .sort()
    .join(',');

/** The rung's answer against the general path's, which an `ORDER BY` forces. */
const bothRoutes = (g: Graph, q = Q): { fused: string; general: string } => ({
  fused: bagOf(query(g, q)),
  general: bagOf(query(g, `${q} ORDER BY g`)),
});

describe('optionalGroupedHopCount (item 2123)', () => {
  test('unmatched anchors COUNT, and the non-OPTIONAL twin proves the fixture separates them', () => {
    /*
     * Degrees 2,0,1,0,2,0 over three groups. The OPTIONAL form counts a row for each zero-degree
     * anchor; the plain form does not. If these two ever agree the fixture has stopped testing the
     * rung, which is what my first measurement fixture did.
     */
    const g = graphOf([2, 0, 1, 0, 2, 0]);
    const { fused, general } = bothRoutes(g);
    const plain = bagOf(query(g, 'MATCH (a:P)-[:E]->(b) RETURN a.k AS g, count(*) AS c'));

    expect(fused).toBe(general);
    expect(fused).not.toBe(plain);
  });

  test('an ALL-ZERO graph gives every anchor exactly one row', () => {
    /*
     * The degenerate case the `max(1, …)` exists for: no edges at all, so each group's count is its
     * member count. The non-OPTIONAL twin returns NO rows here, which is the sharpest form of the
     * difference.
     */
    const g = graphOf([0, 0, 0, 0, 0, 0]);
    const { fused, general } = bothRoutes(g);

    expect(fused).toBe(general);
    expect(fused).toBe('0:2,1:2,2:2');
    expect(query(g, 'MATCH (a:P)-[:E]->(b) RETURN a.k AS g, count(*) AS c')).toHaveLength(0);
  });

  test('a NULL group key is its own group, not dropped', () => {
    /*
     * ISO GQL yields NULL for an absent property, and a group keyed NULL is a group. The rung
     * coalesces `undefined` to `null` before keying for exactly this; dropping it would lose the group.
     */
    const g = new Graph();

    for (let i = 0; i < 4; i += 1) {
      g.addVertex({
        id: `v${i}`,
        labels: ['P'],
        properties: i < 2 ? { k: 7 } : { other: i },
      });
    }

    g.addEdge({
      id: 'e0',
      from: g.getVertexById('v0')!,
      to: g.getVertexById('v1')!,
      labels: ['E'],
      properties: {},
    });

    const { fused, general } = bothRoutes(g);

    expect(fused).toBe(general);
    // v0 has degree 1, v1/v2/v3 have none: group 7 counts 1 + 1 = 2, the NULL group counts 2.
    expect(fused).toBe('7:2,null:2');
  });

  test('a FILTERED anchor sums only the anchors that pass', () => {
    /*
     * `anchorFilterGate` is shared with the ungrouped rung (item 559 priced refusing one at 191.69 ms
     * against 8.12). The filter must change WHICH anchors are summed and nothing else.
     */
    const g = graphOf([2, 0, 1, 0, 2, 0]);
    const q =
      'MATCH (a:P) WHERE a.n > 1 OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS g, count(*) AS c';
    const { fused, general } = bothRoutes(g, q);

    expect(fused).toBe(general);
    // And the filter must actually have excluded something.
    expect(fused).not.toBe(bothRoutes(g).fused);
  });

  test('`count(b)` is NOT this rung — it excludes the null row', () => {
    /*
     * The arithmetic differs: `count(*)` counts the null-filled row, `count(b)` does not. If this
     * rung ever claimed `count(b)` it would over-count by the number of unmatched anchors.
     */
    const g = graphOf([2, 0, 1, 0, 2, 0]);
    const star = bagOf(query(g, Q));
    const colB = bagOf(
      query(g, 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS g, count(b) AS c'),
    );
    const general = bagOf(
      query(
        g,
        'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS g, count(b) AS c ORDER BY g',
      ),
    );

    expect(colB).toBe(general);
    expect(colB).not.toBe(star);
  });

  test('an INCOMING hop agrees too — direction is not assumed', () => {
    const g = graphOf([2, 0, 1, 0, 2, 0]);
    const q = 'MATCH (a:P) OPTIONAL MATCH (a)<-[:E]-(b) RETURN a.k AS g, count(*) AS c';
    const { fused, general } = bothRoutes(g, q);

    expect(fused).toBe(general);
  });

  /*
   * ITEM 2123 REFUSED A FAR KEY AND ITEM 2124 ADMITS IT, so the test that asserted the refusal is
   * replaced rather than kept — it was only ever an answer check, and the answer is unchanged.
   */
  describe('the FAR-keyed arm (item 2124)', () => {
    const FQ = 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS g, count(*) AS c';

    test('each EDGE lands in its own far end\u2019s group, and unmatched anchors in the NULL group', () => {
      /*
       * THE TWO WALKS DIFFER IN KIND. The start-keyed arm reads the anchor's key ONCE and adds its
       * whole degree; here the anchor's group is not known in advance, because each edge lands wherever
       * its own far endpoint points. So an anchor with several edges can contribute to several
       * groups — which the start-keyed arm can never do, and this fixture must show.
       */
      const g = graphOf([2, 0, 1, 0, 2, 0]);
      const { fused, general } = bothRoutes(g, FQ);

      expect(fused).toBe(general);
      // And it must DIFFER from the start-keyed answer, or the fixture cannot tell the arms apart.
      expect(fused).not.toBe(bothRoutes(g).fused);
    });

    test('a NULL-keyed far vertex MERGES with the unmatched-anchor group', () => {
      /*
       * THE SUBTLE CASE, and it is why both contributions key through the same `valueKey(… ?? null)`.
       * An edge to a far vertex that LACKS the key produces a NULL group, and so does an anchor with no
       * edge at all — ISO GQL has one NULL, so these are ONE group, not two.
       *
       * Verified against the general path: two such edges plus three unmatched anchors answer a
       * single group of FIVE. Keeping them apart would be a wrong answer no bag comparison of the
       * non-null groups could see.
       */
      const g = new Graph();

      g.addVertex({ id: 'v0', labels: ['P'], properties: { k: 'g0' } });
      g.addVertex({ id: 'v1', labels: ['P'], properties: { other: 1 } });
      g.addVertex({ id: 'v2', labels: ['P'], properties: { k: 'g0' } });
      g.addVertex({ id: 'v3', labels: ['P'], properties: { k: null } });

      for (const [i, to] of ['v1', 'v3'].entries()) {
        g.addEdge({
          id: `e${i}`,
          from: g.getVertexById('v0')!,
          to: g.getVertexById(to)!,
          labels: ['E'],
          properties: {},
        });
      }

      const { fused, general } = bothRoutes(g, FQ);

      expect(fused).toBe(general);
      // v0's two edges -> NULL twice; v1, v2, v3 unmatched -> NULL three more. ONE group of five.
      expect(fused).toBe('null:5');
    });

    test('an ALL-ZERO graph puts every anchor in the NULL group', () => {
      const g = graphOf([0, 0, 0, 0, 0, 0]);
      const { fused, general } = bothRoutes(g, FQ);

      expect(fused).toBe(general);
      expect(fused).toBe('null:6');
    });

    test('a FAR LABEL excludes the edges it rejects, and those anchors fall to NULL', () => {
      /*
       * The far label is tested in the far walk exactly as `sideOfVertex` tests it, so both arms
       * agree on WHICH edges qualify. An anchor whose every edge is rejected by the label has no
       * qualifying edge, so it contributes its null row — the label must not just drop the edge.
       */
      const g = new Graph();

      g.addVertex({ id: 'v0', labels: ['P'], properties: { k: 'a' } });
      g.addVertex({ id: 'v1', labels: ['P', 'Q'], properties: { k: 'b' } });
      g.addVertex({ id: 'v2', labels: ['P'], properties: { k: 'c' } });
      g.addEdge({
        id: 'e0',
        from: g.getVertexById('v0')!,
        to: g.getVertexById('v1')!,
        labels: ['E'],
        properties: {},
      });
      g.addEdge({
        id: 'e1',
        from: g.getVertexById('v0')!,
        to: g.getVertexById('v2')!,
        labels: ['E'],
        properties: {},
      });

      const q = 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:Q) RETURN b.k AS g, count(*) AS c';
      const { fused, general } = bothRoutes(g, q);

      expect(fused).toBe(general);
      // Only the edge to v1 qualifies: group 'b' = 1, and v1/v2 (unmatched) give NULL = 2.
      // `bagOf` renders with `String`, not JSON — so the value is `b`, unquoted.
      expect(fused).toBe('b:1,null:2');
    });

    test('an INCOMING far-keyed hop agrees too', () => {
      const g = graphOf([2, 0, 1, 0, 2, 0]);
      const q = 'MATCH (a:P) OPTIONAL MATCH (a)<-[:E]-(b) RETURN b.k AS g, count(*) AS c';
      const { fused, general } = bothRoutes(g, q);

      expect(fused).toBe(general);
    });

    test('a FILTERED anchor restricts the far-keyed walk too', () => {
      const g = graphOf([2, 0, 1, 0, 2, 0]);
      const q =
        'MATCH (a:P) WHERE a.n > 1 OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS g, count(*) AS c';
      const { fused, general } = bothRoutes(g, q);

      expect(fused).toBe(general);
      expect(fused).not.toBe(bothRoutes(g, FQ).fused);
    });

    test('a key over a THIRD variable is refused, not guessed at', () => {
      /*
       * The key must name one END of this hop. `r.k` over the edge variable names neither, so the
       * gate declines and the general path answers. Asserted by the ANSWER, which must still be
       * right either way.
       */
      const g = graphOf([2, 0, 1, 0, 2, 0]);
      const q = 'MATCH (a:P) OPTIONAL MATCH (a)-[r:E]->(b) RETURN r.k AS g, count(*) AS c';
      const { fused, general } = bothRoutes(g, q);

      expect(fused).toBe(general);
    });

    test('`ORDER BY` is refused HERE too, and admitting it would drop the sort', () => {
      const g = graphOf([2, 1, 1, 1, 2, 1]);
      const sorted = query(g, `${FQ} ORDER BY g`).map((r) => r.g);
      const asc = [...sorted].sort((x, y) => Number(x) - Number(y));

      expect(sorted).toStrictEqual(asc);
    });
  });

  test('`ORDER BY` IS REFUSED, AND ADMITTING IT DROPS THE SORT — a silent wrong answer', () => {
    /*
     * THE SAME TRAP AS ITEM 2119, AND THE SAME MUTANT SURVIVED UNTIL THIS TEST EXISTED. Every other
     * case here compares BAGS, which is right — group order is unspecified without an `ORDER BY` — and a
     * bag CANNOT see a dropped sort. Deleting the `orderBy` clause from the gate returned
     * **[5,1,4,2,3] where [1,2,3,4,5] is correct**, with all eight other tests still passing.
     *
     * So the refusal is LOAD-BEARING, not conservative, and this is the one case here that must
     * assert a LIST.
     */
    const g = new Graph();
    const ks = [5, 1, 4, 2, 3];

    for (const [i, k] of ks.entries()) {
      g.addVertex({ id: `v${i}`, labels: ['P'], properties: { k, n: i } });
    }

    g.addEdge({
      id: 'e0',
      from: g.getVertexById('v0')!,
      to: g.getVertexById('v1')!,
      labels: ['E'],
      properties: {},
    });

    const sorted = query(g, `${Q} ORDER BY g`).map((r) => r.g);

    expect(sorted).toStrictEqual([1, 2, 3, 4, 5]);
    // And the keys must NOT already be in vertex order, or the assertion is vacuous.
    expect(query(g, Q).map((r) => r.g)).not.toStrictEqual([1, 2, 3, 4, 5]);
  });

  test('an EDGE TYPE that matches nothing gives one row per anchor', () => {
    const g = graphOf([2, 0, 1, 0, 2, 0]);
    const q = 'MATCH (a:P) OPTIONAL MATCH (a)-[:ZZZ]->(b) RETURN a.k AS g, count(*) AS c';
    const { fused, general } = bothRoutes(g, q);

    expect(fused).toBe(general);
    expect(fused).toBe('0:2,1:2,2:2');
  });
});

/*
 * Item 2785 — `count(b)` of the FAR variable on the same rung. It excludes the null-filled row, so an anchor adds its
 * DEGREE (possibly 0) instead of `max(1, degree)` — and still OPENS its group, which is where it differs from the
 * plain grouped count (that one drops the anchor entirely). Before, `count(b)` had no rung: 56 ms against 1.3 for
 * `count(*)` at 20,000 x 6.
 */
describe('optionalGroupedHopCount with count(b) (item 2785)', () => {
  const Qb = 'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS g, count(b) AS c';

  test('zero-degree anchors keep their group at 0, and both twins prove the fixture separates them', () => {
    const g = graphOf([2, 0, 1, 0, 2, 0], 4);
    const { fused, general } = bothRoutes(g, Qb);
    const plain = bagOf(query(g, 'MATCH (a:P)-[:E]->(b) RETURN a.k AS g, count(b) AS c'));
    const star = bothRoutes(g).fused;

    expect(fused).toBe(general);
    // A group whose anchors all have degree 0 is in the OPTIONAL answer at 0 and absent from the plain one.
    expect(fused).toContain(':0');
    expect(fused).not.toBe(plain);
    // ... and count(b) is not count(*): the null rows count only there.
    expect(fused).not.toBe(star);
  });

  test('an ALL-ZERO graph gives every group count 0', () => {
    const g = graphOf([0, 0, 0, 0, 0, 0]);
    const { fused, general } = bothRoutes(g, Qb);

    expect(fused).toBe(general);
    expect(fused).toBe('0:0,1:0,2:0');
  });

  test('a FAR label, the far-keyed walk, and either item order agree with the general path', () => {
    const g = graphOf([3, 0, 2, 1, 0, 4, 0, 2], 3);
    // Some targets lose the label, so a source whose only edges reach them counts 0.
    g.removeLabelFromVertex('P', g.getVertexById('v2')!);
    g.removeLabelFromVertex('P', g.getVertexById('v5')!);

    for (const q of [
      'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:P) RETURN a.k AS g, count(b) AS c',
      'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS g, count(b) AS c',
      'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b:P) RETURN b.k AS g, count(b) AS c',
      'MATCH (a:P) OPTIONAL MATCH (a)<-[:E]-(b) RETURN count(b) AS c, a.k AS g',
      // `count(a)` of the ANCHOR counts every row, the null-filled ones too — it is `count(*)`'s value, not
      // the degree, so the far-variable arithmetic must not take it.
      'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS g, count(a) AS c',
    ]) {
      const { fused, general } = bothRoutes(g, q);

      expect(fused).toBe(general);
    }
  });
});

/*
 * Item 2788 — the anchor may END A CHAIN: `MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(b) RETURN x.k, count(..)`.
 * Each walk ending at `x` is an incoming row, so `x` contributes its per-anchor amount ONCE PER WALK (`levelWalk`'s
 * multiplicity). The fixture makes that weight bite: anchors are reached by SEVERAL walks (parallel and converging
 * edges), some anchors have no outgoing edge, some vertices are not `P`, and the general path (forced by ORDER BY)
 * is the reference.
 */
describe('optionalGroupedHopCount behind a chain (item 2788)', () => {
  const chainGraph = (): Graph => {
    const g = new Graph();
    const n = 12;

    for (let i = 0; i < n; i += 1) {
      g.addVertex({ id: `v${i}`, labels: [i % 5 === 4 ? 'Q' : 'P'], properties: { k: i % 3 } });
    }

    let e = 0;
    const edge = (from: number, to: number): void => {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${from}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: {},
      });
      e += 1;
    };

    for (let i = 0; i < n; i += 1) {
      if (i % 4 !== 3) {
        edge(i, (i * 5 + 1) % n);
        edge(i, (i * 7 + 2) % n);
      }

      if (i % 3 === 0) {
        edge(i, (i * 5 + 1) % n); // a parallel edge: two walks into the same anchor
      }
    }

    edge(6, 6); // a self-loop
    // An UNREACHED anchor with a key of its own: no walk ends here, so its group must not appear at all (a zero
    // weight is no incoming row, not a group at count 0).
    g.addVertex({ id: 'lonely', labels: ['P'], properties: { k: 99 } });
    edge(11, 11);

    return g;
  };
  const g = chainGraph();

  for (const q of [
    'MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(b) RETURN x.k AS g, count(*) AS c',
    'MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(b) RETURN x.k AS g, count(b) AS c',
    'MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(b:P) RETURN x.k AS g, count(b) AS c',
    'MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(b) RETURN b.k AS g, count(*) AS c',
    'MATCH (a:P)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(b) RETURN b.k AS g, count(b) AS c',
    'MATCH (a)-[:E]->(x) OPTIONAL MATCH (x)<-[:E]-(b) RETURN x.k AS g, count(b) AS c',
    'MATCH (a:Q)-[:E]->(x) OPTIONAL MATCH (x)-[:E]->(b) RETURN x.k AS g, count(*) AS c',
    'MATCH (a:P)-[:E]->(m)-[:E]->(x:P) OPTIONAL MATCH (x)-[:E]->(b) RETURN x.k AS g, count(b) AS c',
  ]) {
    test(q, () => {
      const { fused, general } = bothRoutes(g, q);

      expect(fused).toBe(general);
    });
  }

  test('the weight bites: the fixture has an anchor reached by more than one walk', () => {
    const many = query(
      g,
      'MATCH (a:P)-[:E]->(x:P) RETURN x.n AS x, count(*) AS c ORDER BY c DESC LIMIT 1',
    ) as { c: number }[];

    expect(many[0]?.c ?? 0).toBeGreaterThan(1);
  });
});

/*
 * Item 2789 — the rung's groups look a PRIMITIVE key up by value (SameValueZero) instead of building its `valueKey`
 * string per anchor. That is only exact if the two agree on every primitive equality, so the keys here are exactly the
 * edge cases: -0 and 0 (one group), NaN and NaN (one group), 5 and '5' (two), true and 'true' (two), NULL stored and
 * absent (one group), and two equal LISTS (an object key, still through `valueKey`: one group). The general path is
 * the reference, and both the anchor-keyed and the far-keyed walks are checked.
 */
describe('optionalGroupedHopCount group keys by value (item 2789)', () => {
  const keys: unknown[] = [
    -0,
    0,
    Number.NaN,
    Number.NaN,
    5,
    '5',
    true,
    'true',
    null,
    undefined,
    [1, 2],
    [1, 2],
  ];
  const g = new Graph();

  for (const [i, k] of keys.entries()) {
    const props: Record<string, unknown> = { n: i };

    if (k !== undefined) {
      props.k = k;
    }

    g.addVertex({ id: `v${i}`, labels: ['P'], properties: props });
  }

  let e = 0;

  for (let i = 0; i < keys.length; i += 1) {
    for (let j = 1; j <= i % 3; j += 1) {
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i + j * 5) % keys.length}`)!,
        labels: ['E'],
        properties: {},
      });
      e += 1;
    }
  }

  const rowsOf = (q: string): string[] =>
    (query(g, q) as Record<string, unknown>[])
      .map((r) => `${JSON.stringify(r.g)}:${String(r.c)}`)
      .sort();

  for (const q of [
    'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS g, count(*) AS c',
    'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS g, count(b) AS c',
    'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS g, count(*) AS c',
  ]) {
    test(q, () => {
      expect(rowsOf(q)).toEqual(rowsOf(`${q} ORDER BY g`));
    });
  }

  test('the keys really do collapse: -0/0, the NaNs, NULL/absent and the equal lists are one group each', () => {
    const groups = rowsOf(
      'MATCH (a:P) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS g, count(*) AS c',
    );

    // 12 vertices -> -0|0, NaN, 5, '5', true, 'true', null|absent, [1,2] = 8 groups.
    expect(groups).toHaveLength(8);
  });
});
