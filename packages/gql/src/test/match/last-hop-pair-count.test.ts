import { describe, expect, test } from 'bun:test';

/**
 * Item 3018: a chain `count(*)` whose WHERE reads only the LAST hop's two endpoints, per weighted last-hop edge.
 * ORACLE: the same predicate AND an always-true conjunct reading the START, so the WHERE reads three variables and
 * neither this rung nor item 2991's per-pair rung admits it. Compared by OUTCOME (a raise must raise).
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const routes = (text: string) => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return compileLinear(
    (parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear,
  ) as unknown as Record<string, unknown>;
};

const build = (stringN: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 34; i += 1) {
    const properties: Record<string, unknown> = { n: i % 7 };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    if (stringN && i === 15) {
      properties.n = 'x';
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
      properties: {},
    });
  };

  for (let i = 0; i < 30; i += 1) {
    edge(i, (i * 7 + 3) % 30, ['E']);
    edge(i, (i * i + 5) % 30, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);

  return g;
};

const outcome = (g: Graph, text: string): unknown => {
  try {
    return [...query(g, text)];
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('a chain count whose WHERE reads only the last hop (item 3018)', () => {
  const chains: [string, string, string][] = [
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)', 'b', 'z'],
    ['MATCH (a)-[:E]->(b)<-[:E]-(z:Q)', 'b', 'z'],
    ['MATCH (a:Q)-[:E]->(b)-[:E]->(c)-[:F]->(z)', 'c', 'z'],
    ['MATCH (a)<-[:F]-(b)-[:E]->(z)', 'b', 'z'],
  ];
  const preds = [
    (x: string, z: string) => `${x}.k <> ${z}.k`,
    (x: string, z: string) => `${z}.n > ${x}.n`,
    (x: string, z: string) => `${x}.k = ${z}.k OR ${z}.k IS NULL`,
    (x: string, z: string) => `${x}.n + 1 = ${z}.n`,
    (x: string, z: string) => `${x} <> ${z}`,
    // Item 3450: equality and a non-strict order, through the number-column arm.
    (x: string, z: string) => `${x}.k = ${z}.k`,
    (x: string, z: string) => `${x}.n <= ${z}.n`,
  ];

  for (const stringN of [false, true]) {
    const g = build(stringN);

    for (const [chain, x, z] of chains) {
      for (const pred of preds) {
        const where = pred(x, z);
        const text = `${chain} WHERE ${where} RETURN count(*) AS c`;

        test(`${stringN ? '[string n] ' : ''}${text}`, () => {
          const oracle = `${chain} WHERE (${where}) AND (a.n IS NULL OR a.n IS NOT NULL) RETURN count(*) AS c`;

          expect(outcome(g, text)).toEqual(outcome(g, oracle));
        });
      }
    }
  }

  test('not vacuous: the predicate keeps some walks and drops some, and a string raises', () => {
    const g = build(false);
    const [{ c }] = outcome(
      g,
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE b.k <> z.k RETURN count(*) AS c',
    ) as { c: number }[];
    const [{ c: all }] = outcome(g, 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) RETURN count(*) AS c') as {
      c: number;
    }[];

    expect(c).toBeGreaterThan(0);
    expect(c).toBeLessThan(all);
    expect(
      String(
        outcome(
          build(true),
          'MATCH (a)-[:E]->(b)-[:E]->(z) WHERE b.n + 1 = z.n RETURN count(*) AS c',
        ),
      ),
    ).toStartWith('raised');
  });

  test('the route: taken; one hop, a predicate reading the start, a middle that is not adjacent decline', () => {
    expect(
      routes('MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE b.k <> z.k RETURN count(*) AS c')
        .chainStarCount,
    ).not.toBeNull();

    for (const text of [
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P) WHERE b.k <> z.k RETURN count(*) AS c',
      'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P) WHERE b.k <> z.k AND a.k = 1 RETURN count(*) AS c',
    ]) {
      expect(`${text} ${routes(text).chainStarCount === null}`).toBe(`${text} true`);
    }
  });
});
