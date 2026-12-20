import { describe, expect, test } from 'bun:test';

/**
 * Item 3160: `sum(coalesce(e, 0))` is normalized to `sum(e)`, which lets `unoptionalizeForAggregate` and the aggregate
 * rungs take it. ORACLE: `sum(coalesce(e, 0) + 0)`, the same value in a spelling the pass leaves alone. The fixture has
 * OPTIONAL misses, matched rows with the key MISSING, floats, `-0`, and a NaN; an empty label and an all-null input
 * check the `0` the identity rests on.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { normalizeSumCoalesceZero } from '../../executor/aggregate/sum-coalesce-zero.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (nan: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = { k: i % 3 };

    if (i % 4 !== 1) {
      properties.n = i % 5 === 0 ? -0 : ((i * 7) % 11) + (i % 2 === 0 ? 0.25 : 0);
    }

    if (nan && i === 17) {
      properties.n = Number.NaN;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  for (let i = 0; i < 30; i += 1) {
    // Every third start has NO F edge, so OPTIONAL pads it.
    if (i % 3 !== 2) {
      g.addEdge({
        id: `f${i}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + 2) % 30}`)!,
        labels: ['F'],
        properties: {},
      });
    }
  }

  return g;
};

const SHAPES = [
  'MATCH (a:P) OPTIONAL MATCH (a)-[:F]->(z) RETURN sum(coalesce(z.n, 0)) AS s',
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:F]->(z:Q) RETURN sum(coalesce(z.n, 0)) AS s',
  'MATCH (a:P)-[:F]->(z) RETURN sum(coalesce(z.n, 0)) AS s',
  'MATCH (a:P) RETURN sum(coalesce(a.n, 0.0)) AS s',
  'MATCH (a:P) RETURN a.k AS k, sum(coalesce(a.n, 0)) AS s',
  'MATCH (a:P) OPTIONAL MATCH (a)-[:F]->(z) RETURN a.k AS k, sum(coalesce(z.n, 0)) AS s',
  'MATCH (a:P) WITH a.k AS k, sum(coalesce(a.n, 0)) AS s RETURN k, s',
  'MATCH (a:P) RETURN a.k AS k, sum(coalesce(a.n, 0)) AS s ORDER BY s DESC',
  'MATCH (a:None) RETURN sum(coalesce(a.n, 0)) AS s',
  'MATCH (a:P) WHERE a.n IS NULL RETURN sum(coalesce(a.n, 0)) AS s',
  'MATCH (a:P) OPTIONAL MATCH (a)-[:F]->(z:None) RETURN sum(coalesce(z.n, 0)) AS s',
];

const oracleOf = (text: string): string =>
  text.replaceAll(/coalesce\((\w+\.n), (0(?:\.0)?)\)/g, 'coalesce($1, $2) + 0');

const normalized = (text: string): boolean => {
  const { parts } = parse(text) as unknown as { parts: { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parts;

  return normalizeSumCoalesceZero(clauses) !== clauses;
};

describe('sum(coalesce(e, 0)) is sum(e) (item 3160)', () => {
  for (const nan of [false, true]) {
    const g = build(nan);

    for (const text of SHAPES) {
      test(`${nan ? '[NaN] ' : ''}${text}`, () => {
        expect(normalized(text)).toBe(true);
        expect(oracleOf(text)).not.toBe(text);
        expect(normalized(oracleOf(text))).toBe(false);
        expect(JSON.stringify(query(g, text))).toBe(JSON.stringify(query(g, oracleOf(text))));
      });
    }
  }

  test('an un-aliased item keeps the column name the general path gives it', () => {
    const g = build(false);
    const text = 'MATCH (a:P) OPTIONAL MATCH (a)-[:F]->(z) RETURN sum(coalesce(z.n, 0))';
    const got = query(g, text);

    expect(normalized(text)).toBe(true);
    // Named by its source text (owner ruling Q4, item 3712), not after the rewritten `sum(z.n)`.
    expect(Object.keys(got[0])).toEqual(['sum(coalesce(z.n, 0))']);
    expect(Object.values(got[0])).toEqual(Object.values(query(g, oracleOf(text))[0]));
  });

  test('NOT normalized: a non-zero default, DISTINCT, three arguments, another aggregate', () => {
    for (const text of [
      'MATCH (a:P) RETURN sum(coalesce(a.n, 1)) AS s',
      'MATCH (a:P) RETURN sum(DISTINCT coalesce(a.n, 0)) AS s',
      'MATCH (a:P) RETURN sum(coalesce(a.n, a.k, 0)) AS s',
      'MATCH (a:P) RETURN avg(coalesce(a.n, 0)) AS s',
      'MATCH (a:P) RETURN sum(coalesce(a.n, -1 + 1)) AS s',
    ]) {
      expect(normalized(text)).toBe(false);
    }
  });

  test('a non-zero default answers differently from sum(e), which is why it is refused', () => {
    const g = build(false);

    expect(JSON.stringify(query(g, 'MATCH (a:P) RETURN sum(coalesce(a.n, 1)) AS s'))).not.toBe(
      JSON.stringify(query(g, 'MATCH (a:P) RETURN sum(a.n) AS s')),
    );
  });

  test('a non-numeric value raises in both spellings', () => {
    const g = build(false);

    g.addVertex({ id: 'str', labels: ['P'], properties: { n: 'x' } });

    expect(() => query(g, 'MATCH (a:P) RETURN sum(coalesce(a.n, 0)) AS s')).toThrow();
    expect(() => query(g, 'MATCH (a:P) RETURN sum(a.n) AS s')).toThrow();
  });
});
