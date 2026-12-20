import { describe, expect, test } from 'bun:test';

/**
 * Item 3288: `MATCH <P> WITH <keys>, collect(v) AS xs FOR x IN xs RETURN count(*)` is `MATCH <P> RETURN count(*)` when
 * `v` is a node of the required MATCH. Each admitted shape must REWRITE, and answer as the same query with `WHERE true`
 * on its WITH (which the pass declines). Declines are checked as the identity on the clause list, and the ones whose
 * answer genuinely differs (OPTIONAL, DISTINCT, a property) are pinned against that oracle too. The fixture has parallel
 * edges (the same node collected twice), a self-loop, null and absent keys, and a label no vertex carries.
 */
import { Graph } from '@lenke/core';

import { collectUnwindCount } from '../../executor/aggregate/collect-unwind-count.js';
import type { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const clausesOf = (text: string): Linear['clauses'] => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return ((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear).clauses;
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4 === 0 ? null : i % 3;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;
  const edge = (from: number, to: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: ['E'],
      properties: { w: e % 4 },
    });
  };

  for (let i = 0; i < 16; i += 1) {
    edge(i, (i * 7 + 3) % 16);

    if (i % 3 === 0) {
      edge(i, (i * 5 + 1) % 16);
    }
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const oracleOf = (text: string): string => text.replace(' FOR ', ' WHERE true FOR ');

describe('collect then FOR then count(*) is the MATCH count (item 3288)', () => {
  const g = build();
  const admitted = [
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:Q)-[:E]->(b) WITH collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:P)-[:E]->(b) WITH a.k AS k, collect(a) AS bs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:P)-[r:E]->(b) WHERE r.w > 1 WITH b, a.k AS k, collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:P)-[:E]->(b)-[:E]->(z) WITH z, collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:Q), (b:Q) WITH a, collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
    // No rows: a keyed WITH makes no group, a key-less one an empty list; both count 0.
    'MATCH (a:Nope)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:Nope)-[:E]->(b) WITH collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
  ];

  for (const text of admitted) {
    test(text, () => {
      const clauses = clausesOf(text);
      const want = query(g, oracleOf(text));

      expect(collectUnwindCount(clauses)).toHaveLength(2);
      const oracle = clausesOf(oracleOf(text));

      expect(collectUnwindCount(oracle)).toBe(oracle);
      expect(query(g, text)).toEqual(want);
    });
  }

  test('not vacuous: the counts are non-zero and differ from the group count', () => {
    const [{ c }] = query(g, admitted[0]);
    const [{ n }] = query(g, 'MATCH (a:Q)-[:E]->(b) RETURN count(DISTINCT a) AS n');

    expect(c).toBeGreaterThan(n as number);
  });

  const declined = [
    // The answer differs from the MATCH count for each of these four, so a rewrite would be wrong. The first is a
    // FOUR-clause OPTIONAL (one null row: collect gives [], FOR nothing, 0 against the bare OPTIONAL count's 1).
    'OPTIONAL MATCH (b:Nope) WITH collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(DISTINCT b) AS bs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b.k) AS bs FOR x IN bs RETURN count(*) AS c',
    // Shapes outside the proof.
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs WHERE size(bs) > 1 FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs, collect(a) AS cs FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN cs RETURN count(*) AS c',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN bs RETURN count(*) AS c, abs(1) AS one',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN bs RETURN count(x.k) AS c',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs FOR x IN bs WITH ORDINALITY i RETURN count(*) AS c',
    'MATCH (a:Q)-[:E]->(b) WITH a, collect(b) AS bs LIMIT 1 FOR x IN bs RETURN count(*) AS c',
    'MATCH (a:Q)-[:E]->(b) WITH a.n + 1 AS k, collect(b) AS bs FOR x IN bs RETURN count(*) AS c',
  ];

  for (const text of declined) {
    test(`declines: ${text}`, () => {
      let clauses: Linear['clauses'];

      try {
        clauses = clausesOf(text);
      } catch {
        return; // not valid GQL here, so nothing to decline
      }

      expect(collectUnwindCount(clauses)).toBe(clauses);
    });
  }

  test('the four that differ really do differ from the MATCH count', () => {
    for (const text of declined.slice(0, 4)) {
      const head = text.slice(0, text.indexOf(' WITH '));

      expect(head).not.toBe('');
      const [{ c }] = query(g, text);
      const [{ c: bare }] = query(g, `${head} RETURN count(*) AS c`);

      expect(c).not.toBe(bare);
    }
  });
});
