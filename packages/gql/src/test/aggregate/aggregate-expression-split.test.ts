/**
 * Item 3210: an ungrouped RETURN of expressions over aggregates splits into an aggregating WITH and a RETURN of the
 * expressions. ORACLE: the same item `+ [0][0]` (a list subscript is outside the whitelist, so the split
 * declines and the general path answers the same value). Plus the pass directly: an un-aliased column keeps its NAME,
 * and a grouped / ordered / bare-aggregate RETURN is left alone.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { splitAggregateExpressions } from '../../executor/aggregate/aggregate-expression-split.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 50; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { k: i % 11, n: i },
    });
  }

  for (let i = 0; i < 50; i += 1) {
    g.addEdge({
      id: `e${i}`,
      from: g.getVertexById(`v${i}`)!,
      to: g.getVertexById(`v${(i * 7 + 3) % 50}`)!,
      labels: ['E'],
      properties: { w: i % 4 },
    });
  }

  return g;
};

const clausesOf = (text: string): readonly Clause[] =>
  (parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] }).parts[0].clauses;

// Item 3248: a list SUBSCRIPT, not a CASE: the whitelist now takes a CASE whose aggregates cannot raise.
const PAD = ' + [0][0]';

const CASES: [string, string][] = [
  [
    'MATCH (a:P) RETURN sum(a.n) / count(*) AS m',
    `MATCH (a:P) RETURN sum(a.n) / count(*)${PAD} AS m`,
  ],
  [
    'MATCH (a:Z) RETURN sum(a.n) - count(*) AS m',
    `MATCH (a:Z) RETURN sum(a.n) - count(*)${PAD} AS m`,
  ],
  [
    'MATCH (a:Q) WHERE a.n > 5 RETURN max(a.k) - min(a.k) AS r, count(*) AS c',
    `MATCH (a:Q) WHERE a.n > 5 RETURN max(a.k) - min(a.k)${PAD} AS r, count(*) AS c`,
  ],
  [
    'MATCH (a:P) RETURN count(*) > max(a.k) AS many',
    'MATCH (a:P) RETURN count(*) + 0 > max(a.k) AND true AS many',
  ],
  [
    'MATCH (a:P) RETURN -sum(a.k) * $f + count(*) AS s',
    `MATCH (a:P) RETURN -sum(a.k) * $f + count(*)${PAD} AS s`,
  ],
  [
    'MATCH (a:P)-[r:E]->(b) RETURN sum(r.w) + avg(b.n) AS s',
    `MATCH (a:P)-[r:E]->(b) RETURN sum(r.w) + avg(b.n)${PAD} AS s`,
  ],
];

describe('an ungrouped RETURN of expressions over aggregates (item 3210)', () => {
  const g = build();

  for (const [text, oracle] of CASES) {
    test(text, () => {
      const clauses = clausesOf(text);

      expect(splitAggregateExpressions(clauses)).not.toBe(clauses);
      expect([...query(g, text, { f: 2 })]).toEqual([...query(g, oracle, { f: 2 })]);
    });
  }

  test('an un-aliased column keeps its name', () => {
    const [row] = [...query(g, 'MATCH (a:P) RETURN sum(a.n) / count(*)')] as Record<
      string,
      unknown
    >[];
    const [want] = [...query(g, `MATCH (a:P) RETURN sum(a.n) / count(*)${PAD}`)] as Record<
      string,
      unknown
    >[];

    // An un-aliased expression is named by its source text (owner ruling Q4, item 3712), the same before and after the
    // split; the padded oracle is a different text, so only its VALUES are comparable.
    expect(Object.keys(row)).toEqual(['sum(a.n) / count(*)']);
    expect(Object.values(row)).toEqual(Object.values(want));
  });

  test('left alone: ORDER BY, DISTINCT, bare aggregates only, a CASE wrapper, ONE wrapped aggregate', () => {
    for (const text of [
      // Item 3250: an ORDER BY on an output alias is now split; one on an AGGREGATE or an original variable is not.
      'MATCH (a:P) RETURN sum(a.n) / count(*) AS m ORDER BY count(*)',
      'MATCH (a:P) RETURN a.k AS k, sum(a.n) / count(*) AS m ORDER BY a.n',
      'MATCH (a:P) RETURN DISTINCT sum(a.n) / count(*) AS m',
      'MATCH (a:P) RETURN sum(a.n) AS s, count(*) AS c',
      `MATCH (a:P) RETURN sum(a.n)${PAD} AS m`,
      'MATCH (a:P) RETURN abs(min(a.k) - 10) AS m',
    ]) {
      const clauses = clausesOf(text);

      expect(splitAggregateExpressions(clauses)).toBe(clauses);
    }
  });

  test('a bare aggregate BESIDE an expression keeps its column name (it becomes a hidden variable)', () => {
    const text = 'MATCH (a:P) RETURN count(*), sum(a.n) / count(*)';
    const [row] = [...query(g, text)] as Record<string, unknown>[];
    const [want] = [
      ...query(g, `MATCH (a:P) RETURN count(*), sum(a.n) / count(*)${PAD}`),
    ] as Record<string, unknown>[];

    expect(splitAggregateExpressions(clausesOf(text))).not.toBe(clausesOf(text));
    expect(Object.keys(row)).toEqual(['count(*)', 'sum(a.n) / count(*)']);
    expect(Object.values(row)).toEqual(Object.values(want));
  });

  test('item 3240: a LONE wrapped count(*) is split (the count rungs answer only a bare one), and answers the same', () => {
    for (const text of [
      'MATCH (a:P)-[:E]->(b) RETURN 2 * count(*) AS d',
      'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN count(*) + 1 AS d',
      'MATCH (a:P) RETURN -count(*) AS d',
    ]) {
      const clauses = clausesOf(text);

      expect(splitAggregateExpressions(clauses)).not.toBe(clauses);
      expect([...query(g, text)]).toEqual([...query(g, text.replace('count(*)', 'sum(1 + 0)'))]);
    }
  });

  test("item 3240: a lone count(DISTINCT …) or count(x) stays item 1197's", () => {
    for (const text of [
      'MATCH (a:P) RETURN 2 * count(DISTINCT a.k) AS d',
      'MATCH (a:P) RETURN 2 * count(a.k) AS d',
    ]) {
      const clauses = clausesOf(text);

      expect(splitAggregateExpressions(clauses)).toBe(clauses);
    }
  });

  test('item 3241: a LONE wrapped aggregate over a HOP is split, and answers as the unsplit `[expr][0]` spelling does', () => {
    for (const [text, oracle] of [
      [
        'MATCH (a:P)-[:E]->(b) RETURN sum(b.n) * 2 AS d',
        'MATCH (a:P)-[:E]->(b) RETURN [sum(b.n) * 2][0] AS d',
      ],
      [
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN avg(c.n) + 1 AS d',
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN [avg(c.n) + 1][0] AS d',
      ],
      [
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN count(DISTINCT c) + 1 AS d',
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN [count(DISTINCT c) + 1][0] AS d',
      ],
      [
        'MATCH (a:P)-[:E]->(b) RETURN abs(min(b.n) - 10) AS d',
        'MATCH (a:P)-[:E]->(b) RETURN [abs(min(b.n) - 10)][0] AS d',
      ],
    ]) {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(splitAggregateExpressions(clauses)).not.toBe(clauses);
      expect(splitAggregateExpressions(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    }
  });

  test("item 3241: a lone wrapped aggregate over a NODE-only match stays item 1197's", () => {
    const clauses = clausesOf('MATCH (a:P) RETURN sum(a.n) * 2 AS d');

    expect(splitAggregateExpressions(clauses)).toBe(clauses);
  });

  test('item 3248: a CASE over NON-RAISING aggregates (count / min / max) is split, and answers the same', () => {
    for (const [text, oracle] of [
      [
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN CASE WHEN count(*) > 0 THEN 1 ELSE 0 END AS d',
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN [CASE WHEN count(*) > 0 THEN 1 ELSE 0 END][0] AS d',
      ],
      [
        'MATCH (a:P)-[:E]->(b) RETURN CASE WHEN max(b.n) > 10 THEN min(b.n) ELSE -1 END AS d',
        'MATCH (a:P)-[:E]->(b) RETURN [CASE WHEN max(b.n) > 10 THEN min(b.n) ELSE -1 END][0] AS d',
      ],
    ]) {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(splitAggregateExpressions(clauses)).not.toBe(clauses);
      expect(splitAggregateExpressions(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    }
  });

  test('item 3248: a CASE holding a RAISING aggregate stays lazy (an untaken sum over strings must not raise)', () => {
    const s = new Graph();

    for (let i = 0; i < 4; i += 1) {
      s.addVertex({ id: `s${i}`, labels: ['P'], properties: { t: `x${i}` } });
    }

    const text = 'MATCH (a:P) RETURN CASE WHEN true THEN count(*) ELSE sum(a.t) END AS d';

    const clauses = clausesOf(text);

    expect(splitAggregateExpressions(clauses)).toBe(clauses);
    expect([...query(s, text)]).toEqual([{ d: 4 }]);
  });

  test('item 3249: a GROUPED RETURN (plain keys beside wrapped aggregates) is split, and answers the same bag', () => {
    const bag = (rows: readonly unknown[]): string[] =>
      rows.map((r) => JSON.stringify(r)).toSorted();

    for (const [text, oracle] of [
      [
        'MATCH (a:P) RETURN a.k AS k, sum(a.n) / count(*) AS m',
        'MATCH (a:P) RETURN a.k AS k, [sum(a.n) / count(*)][0] AS m',
      ],
      [
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, 2 * count(*) AS s',
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, [2 * count(*)][0] AS s',
      ],
      [
        'MATCH (a:P)-[:E]->(b) RETURN b.k AS k, a.k AS j, avg(b.n) + 1 AS s',
        'MATCH (a:P)-[:E]->(b) RETURN b.k AS k, a.k AS j, [avg(b.n) + 1][0] AS s',
      ],
      [
        'MATCH (a:P)-[:E]->(b) RETURN avg(b.n) * 2 AS s, a.k',
        'MATCH (a:P)-[:E]->(b) RETURN [avg(b.n) * 2][0] AS s, a.k',
      ],
    ]) {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(splitAggregateExpressions(clauses)).not.toBe(clauses);
      expect(splitAggregateExpressions(oracleClauses)).toBe(oracleClauses);
      expect(bag([...query(g, text)])).toEqual(bag([...query(g, oracle)]));
    }
  });

  test('item 3249: left alone — a computed key, a key read inside the expression, only bare aggregates', () => {
    for (const text of [
      // Over a HOP, so the computed key is the ONLY refusal (a node-only lone wrapped sum is item 1197's anyway).
      'MATCH (a:P)-[:E]->(b) RETURN a.k + 1 AS k, sum(b.n) * 2 AS m',
      'MATCH (a:P) RETURN a.k AS k, a.k + count(*) AS m',
      'MATCH (a:P)-[:E]->(b) RETURN a.k AS k, count(*) AS c, sum(b.n) AS s',
    ]) {
      const clauses = clausesOf(text);

      expect(splitAggregateExpressions(clauses)).toBe(clauses);
    }
  });

  test('item 3250: ORDER BY / SKIP / LIMIT on OUTPUT ALIASES stay on the split RETURN, in the same order', () => {
    for (const [text, oracle] of [
      [
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, 2 * count(*) AS s ORDER BY s DESC, k LIMIT 3',
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) RETURN a.k AS k, [2 * count(*)][0] AS s ORDER BY s DESC, k LIMIT 3',
      ],
      [
        'MATCH (a:P) RETURN sum(a.n) / count(*) AS m, count(*) AS c ORDER BY m SKIP 0',
        'MATCH (a:P) RETURN [sum(a.n) / count(*)][0] AS m, count(*) AS c ORDER BY m SKIP 0',
      ],
    ]) {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(splitAggregateExpressions(clauses)).not.toBe(clauses);
      expect(splitAggregateExpressions(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    }
  });

  test('item 3251: an aggregating WITH followed by more clauses is split, and the pipeline answers the same', () => {
    for (const [text, oracle] of [
      [
        'MATCH (a:P)-[:E]->(b) WITH a.k AS k, avg(b.n) * 2 AS m RETURN max(m) AS x',
        'MATCH (a:P)-[:E]->(b) WITH a.k AS k, [avg(b.n) * 2][0] AS m RETURN max(m) AS x',
      ],
      [
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) WITH a.k AS k, 2 * count(*) AS s RETURN k, s ORDER BY k',
        'MATCH (a:P)-[:E]->(b)-[:E]->(c) WITH a.k AS k, [2 * count(*)][0] AS s RETURN k, s ORDER BY k',
      ],
      [
        'MATCH (a:P) WITH sum(a.n) / count(*) AS m RETURN m + 1 AS x',
        'MATCH (a:P) WITH [sum(a.n) / count(*)][0] AS m RETURN m + 1 AS x',
      ],
    ]) {
      const clauses = clausesOf(text);
      const oracleClauses = clausesOf(oracle);

      expect(splitAggregateExpressions(clauses)).not.toBe(clauses);
      expect(splitAggregateExpressions(oracleClauses)).toBe(oracleClauses);
      expect([...query(g, text)]).toEqual([...query(g, oracle)]);
    }
  });

  test('item 3251: a WITH carrying its own WHERE is left alone', () => {
    const clauses = clausesOf(
      'MATCH (a:P)-[:E]->(b) WITH a.k AS k, avg(b.n) * 2 AS m WHERE m > 1 RETURN count(*) AS x',
    );

    expect(splitAggregateExpressions(clauses)).toBe(clauses);
  });

  test('item 3549: a LONE wrapped aggregate UNDER A GROUP KEY on a node scan is split, and answers the same', () => {
    // VALUES only: an unaliased item is named by its source text (owner ruling Q4, item 3712), so the padded oracle's
    // column has a different name by construction.
    const bag = (text: string): string[] =>
      [...query(g, text)].map((r) => JSON.stringify(Object.values(r))).sort();

    for (const [text, oracle] of [
      [
        'MATCH (a:P) RETURN a.k AS k, round(avg(a.n)) AS m',
        `MATCH (a:P) RETURN a.k AS k, round(avg(a.n))${PAD} AS m`,
      ],
      [
        'MATCH (a:P) RETURN round(max(a.n)) AS m, a.k AS k',
        `MATCH (a:P) RETURN round(max(a.n))${PAD} AS m, a.k AS k`,
      ],
      [
        'MATCH (a:Q) WHERE a.n > 4 RETURN a.k AS k, sum(a.n) * 2 AS d',
        `MATCH (a:Q) WHERE a.n > 4 RETURN a.k AS k, sum(a.n) * 2${PAD} AS d`,
      ],
      [
        'MATCH (a:P) RETURN a.k AS k, avg(a.n) + 0',
        `MATCH (a:P) RETURN a.k AS k, avg(a.n) + 0${PAD}`,
      ],
    ]) {
      const clauses = clausesOf(text);

      expect(splitAggregateExpressions(clauses)).not.toBe(clauses);
      const oracleClauses = clausesOf(oracle);

      // The padded spelling leaves the whitelist, so the general path answers the oracle.
      expect(splitAggregateExpressions(oracleClauses)).toBe(oracleClauses);
      expect(bag(text)).toStrictEqual(bag(oracle));
    }
  });
});
