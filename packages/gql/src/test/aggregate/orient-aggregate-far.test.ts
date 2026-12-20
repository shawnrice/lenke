import { describe, expect, test } from 'bun:test';

/**
 * Item 3460: an ungrouped aggregate reading only a plain chain's START is answered over the REVERSED chain
 * (`orientAggregateFar`). ANSWERS against the same query with a READ path variable (`p = …`, `path_length(p) > 0`),
 * which the pass and every chain fold refuse, so the general path answers. The fixture has self-loops, a parallel pair
 * and a two-label edge. The PASS is pinned directly, including each refusal.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { orientAggregateFar } from '../../executor/aggregate/orient-aggregate-far.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 3 ? { k: i % 4 } : { k: i % 4, n: i },
    });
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

  for (let i = 0; i < 26; i += 1) {
    edge(i, (i * 7 + 3) % 26, ['E']);
    edge(i, (i * i + 5) % 26, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);
  edge(10, 11, ['E', 'F']);

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text
    .replace('MATCH (', 'MATCH p = (')
    .replace(
      ' RETURN',
      text.includes(') WHERE ')
        ? ' AND path_length(p) > 0 RETURN'
        : ' WHERE path_length(p) > 0 RETURN',
    );

const CASES = [
  // Item 3463: one hop, an unlabelled start to a labelled far node.
  'MATCH (b)<-[:E]-(a:Q) RETURN sum(b.n) AS s',
  'MATCH (b)-[:E]-(a:Q) RETURN count(DISTINCT b) AS d, max(b.n) AS m',
  'MATCH (c)<-[:E]-(b)<-[:E]-(a:Q) RETURN count(DISTINCT c) AS d',
  'MATCH (a:Q)-[:E]->(b)-[:E]->(c:Q) RETURN count(DISTINCT a) AS d',
  'MATCH (a:P)-[:E]->(b)-[:E]->(c {k: 3}) RETURN sum(a.n) AS s',
  'MATCH (a)-[:E]->(b)<-[:F]-(c:Q) RETURN max(a.n) AS m, count(*) AS c',
  'MATCH (a)-[:E]-(b)-[:E]->(c:Q) RETURN avg(a.n) AS m',
  'MATCH (a:P)-[:E]->(b)-[:E]->(c) WHERE c.k = 1 RETURN min(a.k) AS lo, count(a.n) AS c',
];

const reversed = (text: string): boolean => {
  const [{ clauses }] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;

  const out = orientAggregateFar(clauses);
  const [before] = (clauses[0] as Extract<Clause, { kind: 'match' }>).patterns;
  const [after] = (out[0] as Extract<Clause, { kind: 'match' }>).patterns;

  // REVERSED, not merely rewritten: the new start is the old far node.
  return out !== clauses && after.start.variable === before.segments.at(-1)?.node.variable;
};

describe('an aggregate over a chain start, read over the reversed chain (item 3460)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(reversed(text)).toBe(true);

      const want = query(g, oracleOf(text));

      expect(Object.values(want[0]).some((v) => v !== null && v !== 0)).toBe(true);
      expect(query(g, text)).toEqual(want);
    });
  }

  test('the pass declines: a gated start, a WHERE on the start, an item reading the far end, a group, a quantifier, an order-sensitive aggregate', () => {
    for (const text of [
      'MATCH (a:Q {k: 1})-[:E]->(b)-[:E]->(c) RETURN sum(a.n) AS s',
      'MATCH (a:Q WHERE a.k = 1)-[:E]->(b)-[:E]->(c) RETURN sum(a.n) AS s',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) WHERE a.k = 1 RETURN sum(a.n) AS s',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(a.n) AS s, max(c.n) AS m',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, sum(a.n) AS s',
      'MATCH (a:Q)-[:E]->{1,2}(b) RETURN sum(a.n) AS s',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN count(*) AS c',
      'MATCH (b:P)<-[:E]-(a:Q) RETURN sum(b.n) AS s',
      'MATCH (b)<-[:E]-(a) RETURN sum(b.n) AS s',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN collect(a.n) AS x',
      'MATCH (a:Q)-[:E]->(b)-[:E]->(c) RETURN sum(a.n) AS s, collect(a.k) AS x',
    ]) {
      expect(`${text} ${reversed(text)}`).toBe(`${text} false`);
    }
  });
});
