/**
 * Item 3268: `MATCH (a[:L]) OPTIONAL MATCH (a)-[:T]->(b…) RETURN <a key>, <aggregates of b>` from the start-keyed
 * chain fold with null-filled starts opening their groups. ORACLE: the same query with an extra `count(*)` column,
 * which the rung refuses (a miss row counts 1 there), answered by the general path; that column is dropped before
 * comparing. The ROUTE's own rows (the `chainStartGroupedFold` slot) are compared too, as multisets. The fixture has
 * anchors with NO qualifying edge (whole groups that see only misses, and groups mixing both), a missing and a null
 * key, null and missing far values, a far label, and a parallel edge.
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.ts';
import { query } from '../../index.ts';
import { parse } from '../../parser.ts';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    const props: Record<string, unknown> = {};

    if (i % 9 === 4) {
      props.k = null;
    } else if (i % 11 !== 5) {
      props.k = i % 6;
    }

    if (i % 7 === 2) {
      props.n = null;
    } else if (i % 5 !== 3) {
      props.n = i;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  // A Q anchor with its OWN key and no edge: a group that sees only its miss row.
  g.addVertex({ id: 'lonely', labels: ['P', 'Q'], properties: { k: 99, n: 1 } });

  let e = 0;

  for (let i = 0; i < 40; i += 1) {
    // Every 4th vertex has no E edge at all; group 0 (`k = 0`, i % 6 === 0) shares its members with them.
    for (let j = 0; j < i % 4; j += 1) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 1) % 40}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  e += 1;
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById('v5')!,
    to: g.getVertexById('v9')!,
    labels: ['E'],
    properties: {},
  });

  return g;
};

const canon = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)))).sort();

const without = (
  rows: readonly Record<string, unknown>[],
  col: string,
): Record<string, unknown>[] =>
  rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== col)));

const slot = (g: Graph, src: string): Record<string, unknown>[] | null => {
  const q = parse(src) as never as { parts: readonly never[] };
  const cl = compileLinear(q.parts[0]) as unknown as {
    chainStartGroupedFold:
      | ((graph: Graph, params: object) => Record<string, unknown>[] | null)
      | null;
  };

  return cl.chainStartGroupedFold === null ? null : cl.chainStartGroupedFold(g, {});
};

const SHAPES: [string, string, string][] = [
  ['max', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b)', 'a.k AS k, max(b.n) AS m'],
  ['sum', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b)', 'a.k AS k, sum(b.n) AS s'],
  [
    'min, avg, count(b.n)',
    'MATCH (a) OPTIONAL MATCH (a)-[:E]->(b)',
    'min(b.n) AS lo, a.k AS k, avg(b.n) AS av, count(b.n) AS c',
  ],
  [
    'count(b) with max',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b)',
    'a.k AS k, count(b) AS c, max(b.n) AS m',
  ],
  ['far label', 'MATCH (a) OPTIONAL MATCH (a)-[:E]->(b:Q)', 'a.k AS k, sum(b.n) AS s'],
  ['inbound', 'MATCH (a:Q) OPTIONAL MATCH (a)<-[:E]-(b)', 'a.k AS k, max(b.n) AS m'],
  // Item 3269: chains.
  ['two hops max', 'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->()-[:E]->(b)', 'a.k AS k, max(b.n) AS m'],
  [
    'two hops, a middle label, sum + count(b.n)',
    'MATCH (a) OPTIONAL MATCH (a)-[:E]->(:Q)-[:E]->(b)',
    'a.k AS k, sum(b.n) AS s, count(b.n) AS c',
  ],
  // Item 3472: a WHERE on the ANCHOR clause, as the fold's key gate (clause and inline spellings).
  [
    'anchor WHERE',
    'MATCH (a:Q) WHERE a.n > 3 OPTIONAL MATCH (a)-[:E]->(b)',
    'a.k AS k, max(b.n) AS m',
  ],
  [
    'inline anchor WHERE, two hops',
    'MATCH (a:Q WHERE a.n > 3) OPTIONAL MATCH (a)-[:E]->()-[:E]->(b)',
    'a.k AS k, sum(b.n) AS s, count(b.n) AS c',
  ],
  [
    'three hops avg',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->()-[:E]->()-[:E]->(b)',
    'a.k AS k, avg(b.n) AS av',
  ],
];

describe('the OPTIONAL one-hop start-keyed grouped fold (item 3268)', () => {
  const g = build();

  for (const [name, head, ret] of SHAPES) {
    test(name, () => {
      const src = `${head} RETURN ${ret}`;
      const want = canon(without(query(g, `${head} RETURN ${ret}, count(*) AS zz`), 'zz'));
      const route = slot(g, src);

      expect(route).not.toBeNull();
      expect(canon(route!)).toEqual(want);
      expect(canon(query(g, src))).toEqual(want);
    });
  }

  test('not vacuous: a group seeing ONLY its miss row is opened, with a null max and a 0 count', () => {
    const rows = query(
      g,
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, max(b.n) AS m, count(b) AS c',
    );

    expect(rows.find((r) => r.k === 99)).toEqual({ k: 99, m: null, c: 0 });
    expect(
      query(g, 'MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, count(b) AS c').some((r) => r.k === 99),
    ).toBe(false);
  });

  test('declines: count(*), an OPTIONAL-clause WHERE, a re-labelled optional anchor, count(b) alone', () => {
    for (const src of [
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, count(*) AS c, max(b.n) AS m',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) WHERE b.n > 3 RETURN a.k AS k, max(b.n) AS m',
      'MATCH (a) OPTIONAL MATCH (a:Q)-[:E]->(b) RETURN a.k AS k, max(b.n) AS m',
      // count(b) alone is optionalGroupedHopCount's (items 2123 / 2785).
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, count(b) AS c',
    ]) {
      expect(slot(g, src)).toBeNull();
    }
  });
});
