import { describe, expect, test } from 'bun:test';

/**
 * Item 3441: `MATCH <chain to b> WITH DISTINCT b MATCH (b)-[:T]->(c) RETURN count(*)` from the reached set's degrees.
 * ORACLE: the first MATCH with a READ path variable (`p = …`, `path_length(p) > 0`), which the chain reader refuses, so
 * the general path answers. The fixture has self-loops of both types, a two-label `E+F` edge and a parallel pair, so an
 * undirected self-loop counted twice, a multi-label edge missed, or a duplicate `b` kept would each move an answer.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectDistinctThenHopCount } from '../../executor/distinct/distinct-then-hop-count.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();
  const N = 30;

  for (let i = 0; i < N; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4 },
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

  for (let i = 0; i < N; i += 1) {
    edge(i, (i * 7 + 3) % N, ['E']);
    edge(i, (i * i + 5) % N, i % 4 === 0 ? ['F'] : ['E']);

    if (i % 3 === 1) {
      edge(i, (i * 5 + 2) % N, ['F']);
    }
  }

  edge(4, 4, ['E']);
  edge(10, 10, ['F']);
  edge(7, 8, ['E', 'F']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const g = build();
const one = (text: string): unknown => Object.values(query(g, text)[0])[0];
const oracleOf = (text: string): string =>
  text.replace('MATCH (', 'MATCH p = (').replace(' WITH', ' WHERE path_length(p) > 0 WITH');
const detect = (text: string) => {
  const [{ clauses }] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;

  return detectDistinctThenHopCount(clauses, clauses.map(compileClause));
};

const CASES = [
  'MATCH (a:Q)-[:E]->(b) WITH DISTINCT b MATCH (b)-[:F]->(c) RETURN count(*) AS n',
  'MATCH (a)-[:E]->(b) WITH DISTINCT b MATCH (b)-[:E]->(c) RETURN count(*) AS n',
  'MATCH (a:Q)<-[:E]-(b) WITH DISTINCT b MATCH (b)<-[:F]-(c) RETURN count(*) AS n',
  'MATCH (a:Q)-[:E]->(x)-[:E]->(b:P) WITH DISTINCT b MATCH (b)-[:F]-(c) RETURN count(*) AS n',
  'MATCH (a:P)-[:E]-(b) WITH DISTINCT b MATCH (b)-[:E]-(c) RETURN count(*) AS n',
  'MATCH (a:P)-[:F]->(b) WITH DISTINCT b MATCH (b)-[:F]->(c) RETURN count(*)',
];

describe('WITH DISTINCT <far> then one hop, counted from degrees (item 3441)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(detect(text)).not.toBeNull();

      const want = one(oracleOf(text));

      expect(want).toBeGreaterThan(0);
      expect(one(text)).toBe(want);
    });
  }

  test('not vacuous: DISTINCT removes repeated b (fewer than the undeduplicated count)', () => {
    const text = 'MATCH (a)-[:E]->(b) WITH DISTINCT b MATCH (b)-[:E]->(c) RETURN count(*) AS n';

    expect(one(text)).toBeLessThan(
      one('MATCH (a)-[:E]->(b) MATCH (b)-[:E]->(c) RETURN count(*) AS n') as number,
    );
  });

  test('declines: no DISTINCT, a second key, a labelled or same-variable far, a WHERE, another RETURN', () => {
    for (const text of [
      'MATCH (a:Q)-[:E]->(b) WITH b MATCH (b)-[:F]->(c) RETURN count(*) AS n',
      'MATCH (a:Q)-[:E]->(b) WITH DISTINCT a, b MATCH (b)-[:F]->(c) RETURN count(*) AS n',
      'MATCH (a:Q)-[:E]->(b) WITH DISTINCT a MATCH (a)-[:F]->(c) RETURN count(*) AS n',
      'MATCH (a:Q)-[:E]->(b) WITH DISTINCT b MATCH (b)-[:F]->(c:Q) RETURN count(*) AS n',
      'MATCH (a:Q)-[:E]->(b) WITH DISTINCT b MATCH (b)-[:F]->(b) RETURN count(*) AS n',
      'MATCH (a:Q)-[:E]->(b) WITH DISTINCT b MATCH (b)-[:F]->(c) WHERE c.k = 1 RETURN count(*) AS n',
      'MATCH (a:Q)-[:E]->(b) WITH DISTINCT b MATCH (b)-[:F]->(c) RETURN count(DISTINCT c) AS n',
      'MATCH (a:Q)-[:E]->(b) WITH DISTINCT b MATCH (b)-[]->(c) RETURN count(*) AS n',
    ]) {
      expect(`${text} ${detect(text) === null}`).toBe(`${text} true`);
      expect(query(g, text)).toEqual(query(g, oracleOf(text)));
    }
  });
});
