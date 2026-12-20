import { describe, expect, test } from 'bun:test';

/**
 * Item 2997: one aggregate over a MIDDLE node of a chain, as the middle level weighted by prefix · suffix walks and
 * folded by `foldLevel`. ORACLE: a vacuous two-end `WHERE`, which the rung refuses (it admits none). It must be
 * vacuous UNDER NULLS: `a.n IS NULL OR z.n IS NOT NULL OR a.n = z.n` is NULL (so filters) when only `z.n` is null,
 * and this fixture has null and absent `n` — the first oracle was exactly that, and failed the rung's correct answer.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    const properties: Record<string, unknown> = {};

    // `n`: integers with repeats, a stored null, some absent; `k`: a small repeated key.
    if (i % 11 !== 4) {
      properties.n = i % 9 === 2 ? null : (i * 7) % 13;
    }

    properties.k = i % 4;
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
      properties: {},
    });
  };

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

describe('one aggregate over a middle node (item 2997)', () => {
  const g = build();
  const chains: [string, string][] = [
    ['MATCH (a:P)-[:E]->(b:Q)-[:E]->(z:P)', 'b'],
    ['MATCH (a:Q)-[:E]->(b)-[:E]->(c:P)-[:F]->(z)', 'c'],
    ['MATCH (a)<-[:E]-(b:P)-[:E]->(c)-[:E]->(z:Q)', 'b'],
  ];
  const aggs = [
    'count(DISTINCT %)',
    'count(%)',
    'count(%.n)',
    'sum(%.n)',
    'avg(%.n)',
    'min(%.n)',
    'max(%.n)',
    'count(DISTINCT %.k)',
    'sum(DISTINCT %.k)',
    'avg(DISTINCT %.n)',
    'max(%.k)',
  ];

  for (const [chain, mid] of chains) {
    for (const agg of aggs) {
      const ret = agg.replaceAll('%', mid);
      const text = `${chain} RETURN ${ret} AS x`;

      test(text, () => {
        expect([...query(g, text)]).toEqual([
          ...query(
            g,
            `${chain} WHERE (a.n IS NULL OR a.n IS NOT NULL) AND (z.n IS NULL OR z.n IS NOT NULL) RETURN ${ret} AS x`,
          ),
        ]);
      });
    }
  }

  // An END aggregate is not this rung's: the start and the far node have their own folds, and must answer right.
  test('aggregates over the start and the far node still answer right', () => {
    for (const ret of ['count(DISTINCT a)', 'sum(a.n)', 'count(DISTINCT z)', 'max(z.n)']) {
      const chain = 'MATCH (a:P)-[:E]->(b:Q)-[:E]->(z:P)';

      expect([...query(g, `${chain} RETURN ${ret} AS x`)]).toEqual([
        ...query(
          g,
          `${chain} WHERE (a.n IS NULL OR a.n IS NOT NULL) AND (z.n IS NULL OR z.n IS NOT NULL) RETURN ${ret} AS x`,
        ),
      ]);
    }
  });

  test('not vacuous: middles repeat across walks, so count(DISTINCT b) < count(b)', () => {
    const one = (ret: string) =>
      ([...query(g, `MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN ${ret} AS x`)][0] as { x: number })
        .x;

    expect(one('count(DISTINCT b)')).toBeGreaterThan(1);
    expect(one('count(DISTINCT b)')).toBeLessThan(one('count(b)'));
  });

  test('the route: a middle aggregate takes chainFoldLevels; an end aggregate keeps its rung; a WHERE declines', () => {
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN count(DISTINCT b) AS x').chainFoldLevels,
    ).not.toBeNull();
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE b.n > 2 RETURN sum(b.n) AS x')
        .chainFoldLevels,
    ).toBeNull();
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN sum(a.n + b.n) AS x').chainFoldLevels,
    ).toBeNull();
  });
});
