/**
 * Item 2888: a grouped `sum` / `avg` on the GENERAL projection folds a BUFFER OF VALUES per group
 * instead of keeping every member `Binding` — 365 MiB of bindings for `RETURN a.k, sum(z.k)` over 1.6M
 * three-hop rows. The finish is `aggregateOverValues`, the array path's own implementation, over the
 * array the array path would build, so the answer must be BIT-IDENTICAL.
 *
 * THE ORACLE IS THE SAME QUERY WITH A NON-FOLDABLE AGGREGATE ADDED: `collect(1)` refuses the fold for
 * the whole projection, so its `sum`/`avg` columns come from the array path over kept bindings. Floats
 * that do not associate, NULLs, an absent key, duration sums, and the mixed numeric+temporal FAULT
 * (which must raise the same error either way).
 */
import { describe, expect, it } from 'bun:test';

import { Graph } from '@lenke/core';

import { query } from '../../index.ts';

const fixture = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 90; i += 1) {
    const properties: Record<string, unknown> = { g: i % 7 };

    // Floats whose sum depends on ORDER, so a re-association would show in the last bits.
    if (i % 5 !== 0) {
      properties.x = 0.1 * i + 1e15 * ((i % 3) - 1);
    }

    if (i % 4 === 0) {
      properties.x = null;
    }

    if (i % 6 === 0) {
      properties.d = `PT${String(i)}S`;
    }

    g.addVertex({ id: `v${String(i)}`, labels: ['P'], properties });
  }

  // Three out-edges per node, so a 3-hop chain has many paths per group. THE CHAIN IS WHAT REACHES THE
  // GENERAL PROJECTION: a single-node `MATCH (a:P) … sum(z.x)` is answered by the node-scan rung, which
  // never builds groups — and a test over that shape passed with the fold reversed or deleted.
  for (let i = 0; i < 90; i += 1) {
    for (const [m, c] of [
      [7, 3],
      [11, 5],
      [13, 2],
    ]) {
      g.addEdge({
        id: `e${String(i)}-${String(m)}`,
        from: g.getVertexById(`v${String(i)}`)!,
        to: g.getVertexById(`v${String((i * m + c) % 90)}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  // One label nothing else carries, for an EMPTY group's avg.
  g.addVertex({ id: 'lonely', labels: ['L'], properties: { g: 99 } });

  return g;
};

const without = (rows: Record<string, unknown>[]): Record<string, unknown>[] =>
  rows.map(({ c: _c, ...rest }) => rest);

/**
 * THE CHAIN READS `b` IN AN ALWAYS-TRUE `WHERE`, AND THAT IS LOAD-BEARING (items 2932, 2933). This file tests the GENERAL
 * projection's buffered fold, and the grouped level-fold rungs (items 2925-2932) now answer a far-folded group keyed
 * on `a` — ORDER BY included — before the general projection ever runs. Their weighted sum is within item 2401's
 * precision contract but not BIT-identical to the array path, and three cases here failed on exactly that, which
 * was the rung answering, not this fold. The conjunct must read a node that is NEITHER the group key's nor the far
 * one: item 2933 taught the start-keyed fold to take a `WHERE` on either (it read `a`, the KEY, for one item and
 * the rung took it). On `b` every level rung declines, so the queries reach the code this file is about.
 */
//
// ITEM 3012 MOVED IT AGAIN: middle-node conjuncts became per-level gates at item 2999, and item 3012's multi-item far
// fold then took the ungrouped `sum(z.x), avg(z.x)` case through a `b`-only conjunct. ONE conjunct reading TWO middle
// nodes (`b` and `c`) is no per-level gate and no endpoint compare, so every level rung still declines.
const CHAIN =
  'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) WHERE (b.g IS NULL OR b.g IS NOT NULL OR c.g IS NULL) ';

describe('grouped sum / avg fold a buffer of values (item 2888)', () => {
  it.each([
    `${CHAIN}RETURN a.g AS g, sum(z.x) AS s ORDER BY g`,
    `${CHAIN}RETURN a.g AS g, avg(z.x) AS m ORDER BY g`,
    `${CHAIN}RETURN a.g AS g, sum(z.x) AS s, avg(z.x) AS m, count(z.x) AS n ORDER BY g`,
    `${CHAIN}RETURN sum(z.x) AS s, avg(z.x) AS m`,
    `${CHAIN}RETURN a.g AS g, sum(duration(z.d)) AS t ORDER BY g`,
    'MATCH (a:L) RETURN a.g AS g, avg(a.x) AS m, sum(a.x) AS s',
    `${CHAIN}RETURN a.g AS g, sum(z.x) AS s ORDER BY s DESC`,
    // DISTINCT must NOT take the buffered fold (it would skip the dedup).
    `${CHAIN}RETURN a.g AS g, sum(DISTINCT z.g) AS s ORDER BY g`,
  ])('equals the array path bit for bit: %s', (q) => {
    const g = fixture();
    const folded = query(g, q, {});
    const arrayPath = without(query(g, q.replace(' AS g,', ' AS g, collect(1) AS c,'), {}));
    const arrayPathKeyless = q.includes(' AS g,')
      ? arrayPath
      : without(query(g, q.replace('RETURN ', 'RETURN collect(1) AS c, '), {}));

    expect(folded.length).toBeGreaterThan(0);
    expect(JSON.stringify(folded)).toBe(JSON.stringify(arrayPathKeyless));
  });

  it('a numeric+temporal group raises the same error either way', () => {
    const g = new Graph();

    g.addVertex({ id: 'a', labels: ['P'], properties: { g: 1, x: 1 } });
    g.addVertex({ id: 'b', labels: ['P'], properties: { g: 1, x: 'PT1S' } });
    const q =
      'MATCH (a:P) LET t = CASE WHEN a.x = 1 THEN 1 ELSE duration(a.x) END RETURN a.g AS g, sum(t) AS s';
    const err = (text: string): string => {
      try {
        query(g, text, {});
      } catch (error) {
        return (error as Error).message;
      }

      return 'no error';
    };
    const folded = err(q);

    expect(folded).not.toBe('no error');
    expect(folded).toBe(err(q.replace(' AS g,', ' AS g, collect(1) AS c,')));
  });
});
