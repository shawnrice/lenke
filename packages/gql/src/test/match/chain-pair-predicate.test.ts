import { describe, expect, test } from 'bun:test';

/**
 * Item 2991: `MATCH <chain> WHERE <predicate over the start and far nodes only> RETURN count(*)`, as Σ over distinct
 * (start, far) pairs of their walk count where the engine's own compiled predicate is TRUE. ORACLE: the same predicate
 * with a vacuous conjunct over a MIDDLE node, which the rung refuses (it admits a WHERE reading exactly the two ends).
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

    // `n`: integers with repeats, a stored null and some absent; `s`: strings, so a cross-type comparison occurs.
    if (i % 11 !== 4) {
      properties.n = i % 9 === 2 ? null : (i * 7) % 13;
    }

    properties.s = i % 5 === 0 ? 7 : `s${i % 4}`;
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

  // A self-loop and a parallel pair: walks that revisit, and two walks between one pair.
  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const one = (g: Graph, text: string): unknown => [...query(g, text)];

describe('a chain count whose WHERE reads only its two ends (item 2991)', () => {
  const g = build();
  const chains = [
    'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)',
    'MATCH (a:Q)-[:E]->(b)<-[:E]-(z)',
    'MATCH (a)-[:F]->(b)-[:E]->(c:Q)-[:E]->(z:P)',
  ];
  const wheres = [
    'z.n > a.n',
    'a.n <= z.n',
    'a.n = z.n',
    'a.n <> z.n',
    'z.s > a.s',
    'a.n + 1 = z.n OR a.s = z.s',
    'a = z',
    'a <> z',
    'NOT (z.n < a.n)',
    'z.n IS NULL AND a.n IS NOT NULL',
  ];

  for (const chain of chains) {
    for (const where of wheres) {
      const text = `${chain} WHERE ${where} RETURN count(*) AS c`;

      test(text, () => {
        expect(one(g, text)).toEqual(
          one(
            g,
            `${chain} WHERE (${where}) AND (b.n IS NULL OR b.n IS NOT NULL) RETURN count(*) AS c`,
          ),
        );
      });
    }
  }

  test('not vacuous: the predicate keeps some walks and drops others, and pairs repeat', () => {
    const chain = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';
    const all = (one(g, `${chain} RETURN count(*) AS c`) as { c: number }[])[0].c;
    const kept = (one(g, `${chain} WHERE z.n > a.n RETURN count(*) AS c`) as { c: number }[])[0].c;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(all);
  });

  test('the route: a two-end WHERE takes chainStarCount; a middle-node WHERE does not', () => {
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE z.n > a.n RETURN count(*) AS c')
        .chainStarCount,
    ).not.toBeNull();
    // `z.n > b.n` reads the LAST HOP's two endpoints, which item 3018 takes (per weighted last-hop edge) — this pinned
    // a decline until then. A middle that is NOT the last hop's near end still declines.
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE z.n > b.n RETURN count(*) AS c')
        .chainStarCount,
    ).not.toBeNull();
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) WHERE z.n > b.n RETURN count(*) AS c')
        .chainStarCount,
    ).toBeNull();
    // ALSO reading a middle node: the rung binds only the two ends, so it must decline. This is the ORACLE's own
    // shape, so a route assertion (not an answer comparison) is what guards it.
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE z.n > a.n AND b.n > 3 RETURN count(*) AS c')
        .chainStarCount,
    ).toBeNull();
  });
});
