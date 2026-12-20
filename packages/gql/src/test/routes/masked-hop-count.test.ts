import { describe, expect, test } from 'bun:test';

/**
 * Item 3443: a one-hop `count(*)` with BOTH ends labelled by any label expression (`&`, `|`, `!`), from per-vertex
 * label masks over the CSR (`maskedHopCount`). ORACLE: a READ path variable, which every count rung refuses. Each case
 * runs TWICE on a fresh graph, so both the first ask (a cold table declines to the per-edge scan) and the second (the
 * CSR arm) are checked. The fixture has a two-label `E+F` edge under `E|F`, a self-loop and three labels.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();
  const N = 36;

  for (let i = 0; i < N; i += 1) {
    const labels = ['P'];

    if (i % 3 === 0) {
      labels.push('Q');
    }

    if (i % 4 === 1) {
      labels.push('R');
    }

    g.addVertex({ id: `v${i}`, labels, properties: {} });
  }

  let e = 0;
  const edge = (a: number, b: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < N; i += 1) {
    edge(i, (i * 7 + 3) % N, ['E']);
    edge(i, (i * i + 5) % N, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(3, 3, ['E']);
  edge(6, 9, ['E', 'F']);

  return g;
};

const one = (g: Graph, text: string): unknown => Object.values(query(g, text)[0])[0];
const oracleOf = (text: string): string =>
  text
    .replace('MATCH (', 'MATCH p = (')
    .replace(
      ' RETURN',
      text.includes(' WHERE ')
        ? ' AND path_length(p) > 0 RETURN'
        : ' WHERE path_length(p) > 0 RETURN',
    );

const CASES = [
  'MATCH (a:Q)-[:E]->(b:P&Q) RETURN count(*) AS c',
  'MATCH (a:Q)-[:E]->(b) WHERE b:P AND b:R RETURN count(*) AS c',
  'MATCH (a:Q)-[:E]->(b:Q|R) RETURN count(*) AS c',
  'MATCH (a:Q)<-[:E]-(b:!Q) RETURN count(*) AS c',
  'MATCH (a:R|Q)-[:E|F]->(b:P&!R) RETURN count(*) AS c',
  'MATCH (a:P&Q)-[:F]->(b:P) RETURN count(*) AS c',
];

describe('a both-labelled one-hop count from label masks (item 3443)', () => {
  for (const text of CASES) {
    test(text, () => {
      const g = build();
      const want = one(g, oracleOf(text));

      expect(want).toBeGreaterThan(0);
      expect(one(g, text)).toBe(want);
      expect(one(g, text)).toBe(want);
    });
  }

  test('a label carried by no vertex counts zero on both asks', () => {
    const g = build();
    const text = 'MATCH (a:Q)-[:E]->(b:P&Nope) RETURN count(*) AS c';

    expect(one(g, text)).toBe(0);
    expect(one(g, text)).toBe(0);
  });
});
