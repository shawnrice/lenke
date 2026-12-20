import { describe, expect, test } from 'bun:test';

/**
 * Item 2972: a chain `MATCH (a)…(z) WHERE a <> z` / `a = z` under `count(*)` or one far-node aggregate, read off the
 * walk counts: a walk's far vertex equals its start exactly when the walk is CLOSED.
 *
 * ORACLE: the same query with a vacuous conjunct reading a MIDDLE variable appended, which this rung refuses (its
 * `WHERE` must be exactly the comparison), so the general path answers.
 */
import { Graph } from '@lenke/core';

import { query } from '../../index.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: i * 3 - 20 },
    });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: ['E'],
      properties: {},
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 3 + 1) % 20);
    edge(i, (i * 7 + 2) % 20);
  }

  // 2-cycles, a 3-cycle, a self-loop, a parallel pair: walks that RETURN to their start.
  edge(1, 4);
  edge(4, 1);
  edge(8, 9);
  edge(9, 10);
  edge(10, 8);
  edge(5, 5);
  edge(6, 7);
  edge(6, 7);
  edge(7, 6);

  return g;
};

const ORACLE_TAIL = ' AND (b.n IS NULL OR b.n IS NOT NULL)';

describe('chain WHERE start <> far / start = far from walk counts (item 2972)', () => {
  const g = build();
  const patterns = [
    ['2h', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)'],
    ['3h', 'MATCH (a:P)-[:E]->(b:P)-[:E]->(c:P)-[:E]->(z:P)'],
    ['2h start Q', 'MATCH (a:Q)-[:E]->(b:P)-[:E]->(z:P)'],
    ['2h middle Q', 'MATCH (a:P)-[:E]->(b:Q)-[:E]->(z:P)'],
    ['2h out.in', 'MATCH (a:P)-[:E]->(b:P)<-[:E]-(z:P)'],
    // Item 3033: closed walks are met from the last hop's side, so a closed walk's far end is the start itself — a FAR
    // label that filters, and a mixed-type chain, pin that.
    ['2h far Q', 'MATCH (a:P)-[:E]->(b)-[:E]->(z:Q)'],
    ['3h mixed', 'MATCH (a)-[:E]->(b)-[:F]->(c)<-[:E]-(z)'],
  ] as const;
  const compares = [
    ['a <> z', 'a <> z'],
    ['z <> a', 'z <> a'],
    ['a = z', 'a = z'],
    ['z = a', 'z = a'],
  ] as const;
  const returns = [
    'count(*) AS c',
    'sum(z.n) AS c',
    'min(z.n) AS c',
    'avg(z.n) AS c',
    'count(z.n) AS c',
  ] as const;

  for (const [pName, pattern] of patterns) {
    for (const [cName, compare] of compares) {
      for (const ret of returns) {
        test(`${pName} WHERE ${cName} RETURN ${ret}`, () => {
          const text = `${pattern} WHERE ${compare} RETURN ${ret}`;
          const oracle = `${pattern} WHERE ${compare}${ORACLE_TAIL} RETURN ${ret}`;

          expect([...query(g, text)]).toEqual([...query(g, oracle)]);
        });
      }
    }
  }

  // Item 2975: the FAR-keyed grouped fold, compared as a multiset (group order is unspecified, 2026-11-22).
  const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

  for (const [pName, pattern] of patterns) {
    for (const [cName, compare] of compares) {
      for (const ret of [
        'z.n % 3 AS g, count(*) AS c',
        'z.n % 3 AS g, sum(z.n) AS s, max(z.n) AS m',
        // Item 2980: START-keyed `count(*)`, by a computed key and by the element; and a start-keyed `sum`, which
        // the rung declines under a comparison (it must still answer right).
        'a.n % 3 AS g, count(*) AS c',
        'count(*) AS c, a AS g',
        'a.n % 2 AS g, sum(z.n) AS s',
        // A MIDDLE-keyed `count(*)`: the rung declines it under a comparison (closed walks are per START).
        'b.n % 3 AS g, count(*) AS c',
      ]) {
        test(`${pName} WHERE ${cName} RETURN ${ret} (grouped)`, () => {
          const text = `${pattern} WHERE ${compare} RETURN ${ret}`;
          const oracle = `${pattern} WHERE ${compare}${ORACLE_TAIL} RETURN ${ret}`;

          expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
        });
      }
    }
  }

  test('not vacuous: walks DO return (eq > 0), and neq + eq is the whole count', () => {
    const p = 'MATCH (a:P)-[:E]->(b:P)-[:E]->(z:P)';
    const [eq] = [...query(g, `${p} WHERE a = z RETURN count(*) AS c`)] as { c: number }[];
    const [neq] = [...query(g, `${p} WHERE a <> z RETURN count(*) AS c`)] as { c: number }[];
    const [all] = [...query(g, `${p} RETURN count(*) AS c`)] as { c: number }[];

    expect(eq.c).toBeGreaterThan(0);
    expect(eq.c + neq.c).toBe(all.c);
  });
});
