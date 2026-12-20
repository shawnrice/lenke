import { describe, expect, test } from 'bun:test';

/**
 * Item 3027: a two-hop `count(*)` WHERE a start value is ORDERED against a far value, counted per middle by sorted
 * merge. ORACLE: the same comparison AND an always-true conjunct reading the MIDDLE, so the WHERE reads three variables
 * and no pair rung admits it. Compared by OUTCOME; a STRING value forces the run-time fallback to item 2991's rung.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (stringN: boolean): Graph => {
  const g = new Graph();

  for (let i = 0; i < 36; i += 1) {
    const properties: Record<string, unknown> = {};

    // Ties, negatives, a half, nulls and absent values: every comparison boundary.
    if (i % 7 !== 3) {
      properties.n = i % 9 === 2 ? null : ((i * 5) % 11) - 3 + (i % 4 === 0 ? 0.5 : 0);
    }

    // TWO strings joined by a walk (20 -> 33 -> 21): 'x' < 'y' is TRUE on the general path, so a rung reading a string
    // as null would drop that walk — only a string against a STRING tells declining apart from dropping.
    if (stringN && i === 20) {
      properties.n = 'x';
    }

    if (stringN && i === 21) {
      properties.n = 'y';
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

  for (let i = 0; i < 32; i += 1) {
    edge(i, (i * 7 + 3) % 32, ['E']);
    edge(i, (i * i + 5) % 32, i % 4 === 0 ? ['F'] : ['E']);
    edge(i, (i * 5 + 1) % 32, ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 14, ['E', 'F']);
  edge(20, 33, ['E']);
  edge(33, 21, ['E']);

  return g;
};

const outcome = (g: Graph, text: string): unknown => {
  try {
    return [...query(g, text)];
  } catch (error) {
    return `raised: ${String(error)}`;
  }
};

describe('a two-hop count ordering a start value against a far value (item 3027)', () => {
  const chains = [
    'MATCH (a:P)-[:E]->(b)-[:E]->(z:P)',
    'MATCH (a)-[:E]->(b:Q)-[:E]->(z)',
    'MATCH (a:Q)<-[:E]-(b)-[:F]->(z)',
    'MATCH (a)-[:E]->(b)<-[:E]-(z:Q)',
  ];
  const preds = [
    'z.n > a.n',
    'a.n < z.n',
    'a.n <= z.n',
    'z.n >= a.n',
    'a.n > z.n',
    'a.n >= z.n % 3',
    'z.n * 2 <= a.n + 1',
  ];

  for (const stringN of [false, true]) {
    const g = build(stringN);

    for (const chain of chains) {
      for (const pred of preds) {
        const text = `${chain} WHERE ${pred} RETURN count(*) AS c`;

        test(`${stringN ? '[string n] ' : ''}${text}`, () => {
          const oracle = `${chain} WHERE (${pred}) AND (b.n IS NULL OR b.n IS NOT NULL) RETURN count(*) AS c`;

          expect(outcome(g, text)).toEqual(outcome(g, oracle));
        });
      }
    }
  }

  test('not vacuous: strict and non-strict differ (ties exist), and both are proper fractions of all walks', () => {
    const g = build(false);
    const c = (w: string) =>
      (
        outcome(g, `MATCH (a:P)-[:E]->(b)-[:E]->(z:P) ${w} RETURN count(*) AS c`) as { c: number }[]
      )[0].c;

    expect(c('WHERE a.n < z.n')).toBeLessThan(c('WHERE a.n <= z.n'));
    expect(c('WHERE a.n <= z.n')).toBeLessThan(c(''));
    expect(c('WHERE a.n < z.n')).toBeGreaterThan(0);
  });

  // Item 3035: the per-middle value lists live in SCRATCH arrays that start at 64 and grow; a HUB middle with 150 starts
  // and 150 ends forces two growths on each side.
  test('a hub middle past the scratch size (150 in, 150 out) agrees with the general path', () => {
    const g = new Graph();

    g.addVertex({ id: 'hub', labels: ['M'], properties: {} });

    for (let i = 0; i < 150; i += 1) {
      g.addVertex({ id: `s${i}`, labels: ['P'], properties: { n: (i * 7) % 23 } });
      g.addVertex({ id: `z${i}`, labels: ['P'], properties: { n: (i * 11) % 29 } });
      g.addEdge({
        id: `in${i}`,
        from: g.getVertexById(`s${i}`)!,
        to: g.getVertexById('hub')!,
        labels: ['E'],
        properties: {},
      });
      g.addEdge({
        id: `out${i}`,
        from: g.getVertexById('hub')!,
        to: g.getVertexById(`z${i}`)!,
        labels: ['E'],
        properties: {},
      });
    }

    const text = 'MATCH (a:P)-[:E]->(b:M)-[:E]->(z:P) WHERE a.n < z.n RETURN count(*) AS c';
    const got = outcome(g, text) as { c: number }[];

    expect(got[0].c).toBeGreaterThan(0);
    expect(got as unknown).toEqual(
      outcome(g, text.replace(' RETURN', ' AND (b IS NULL OR b IS NOT NULL) RETURN')),
    );
  });
});
