import { describe, expect, test } from 'bun:test';

/**
 * Item 3020: `WITH …, collect([DISTINCT] x) AS xs RETURN … size(xs) …` folds to `count([DISTINCT] x)` when the list's
 * LENGTH is its only use. ORACLE: the same query with `WHERE xs IS NOT NULL` on the `WITH` — always TRUE for a list,
 * and a read of `xs` the fold refuses, so the list is built. Compared as a multiset of rows INCLUDING column names
 * (an unaliased item must keep its name), in order where the query sorts.
 */
import { Graph } from '@lenke/core';

import { normalizeSizeOfCollect } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { k: i % 4 };

    if (i % 5 !== 2) {
      properties.n = i % 7 === 0 ? null : i % 6;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < 26; i += 1) {
    for (const to of [(i * 7 + 3) % 30, (i * i + 5) % 30]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  return g;
};

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

const oracleOf = (text: string): string =>
  text.replace(/ RETURN /, ' WHERE xs IS NOT NULL RETURN ');

describe('a WITH collect read only through size() is a count (item 3020)', () => {
  const g = build();
  const M = 'MATCH (a:P)-[:E]->(b)';

  for (const text of [
    `${M} WITH a, collect(b.n) AS xs RETURN sum(size(xs)) AS s`,
    `${M} WITH a.k AS k, collect(b.n) AS xs RETURN k, size(xs) AS n`,
    `${M} WITH a.k AS k, collect(DISTINCT b.n) AS xs RETURN k, cardinality(xs) AS n`,
    `${M} WITH a, collect(b.n) AS xs RETURN a, size(xs)`,
    `${M} WITH a.k AS k, collect(b.n) AS xs RETURN k, toString(size(xs)) AS t, size(xs) AS n`,
    `${M} WITH a, collect(b) AS xs RETURN max(size(xs)) AS m, min(size(xs)) AS lo`,
  ]) {
    test(text, () => {
      expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracleOf(text))]));
    });
  }

  test('ordered by the length, in order', () => {
    const text = `${M} WITH a, collect(b.n) AS xs RETURN a.k AS k, a.n AS n0, size(xs) AS n ORDER BY n DESC, k, n0 LIMIT 5`;

    expect(JSON.stringify([...query(g, text)])).toBe(JSON.stringify([...query(g, oracleOf(text))]));
  });

  test('an unaliased item keeps its column name', () => {
    const [row] = [...query(g, `${M} WITH a, collect(b.n) AS xs RETURN size(xs)`)];
    const [want] = [...query(g, oracleOf(`${M} WITH a, collect(b.n) AS xs RETURN size(xs)`))];

    expect(Object.keys(row as object)).toEqual(Object.keys(want as object));
  });

  test('the fold: taken for a length-only list; declined when the list is read any other way', () => {
    const json = (q: string) => {
      const parsed = parse(q) as { parts?: { clauses: unknown[] }[]; clauses?: unknown[] };
      const clauses = parsed.parts === undefined ? parsed.clauses : parsed.parts[0].clauses;

      return JSON.stringify(normalizeSizeOfCollect(clauses as never));
    };

    expect(json(`${M} WITH a, collect(b.n) AS xs RETURN sum(size(xs)) AS s`)).not.toContain(
      '"collect"',
    );

    for (const q of [
      `${M} WITH a, collect(b.n) AS xs RETURN size(xs) AS n, xs[0] AS f`,
      `${M} WITH a, collect(b.n) AS xs WHERE size(xs) > 1 RETURN size(xs) AS n`,
      `${M} WITH a, collect(b.n) AS xs RETURN xs`,
      `${M} WITH a, collect(b.n) AS xs RETURN size(xs) + size(xs) AS n`,
    ]) {
      expect(`${q} ${json(q).includes('"collect"')}`).toBe(`${q} true`);
    }
  });

  test('not vacuous: groups of different lengths, and nulls skipped', () => {
    const rows = [...query(g, `${M} WITH a, collect(b.n) AS xs RETURN size(xs) AS n`)] as {
      n: number;
    }[];

    expect(new Set(rows.map((r) => r.n)).size).toBeGreaterThan(1);
    expect(rows.some((r) => r.n < 2)).toBe(true);
  });
});
