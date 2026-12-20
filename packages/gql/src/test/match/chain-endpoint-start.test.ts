import { describe, expect, test } from 'bun:test';

/**
 * Item 3398: `detectChainStarCount`'s endpoint comparison (item 2972, `WHERE a <> c` / `a = c`) takes conjuncts reading
 * only the START, as a per-start gate on BOTH the walk counts and the closed-walk adjustment. ORACLE: the same query with
 * a PATH VARIABLE bound AND READ (`path_length(p) > 0`), which every chain fold refuses, so the general path answers.
 */
import { Graph } from '@lenke/core';

import { detectChainStarCount } from '../../executor/aggregate/chain-fold-levels.js';
import { compileClause, compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const linear = (text: string) => {
  const parsed = parse(text) as never as { parts: readonly unknown[] };

  return compileLinear(parsed.parts[0] as never);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 2) {
      properties.k = i % 4;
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
      properties: {},
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 3 + 1) % 20);
    edge(i, (i * 7 + 2) % 20);
  }

  // Closed walks of every length the cases use: self-loops, a 2-cycle, a 3-cycle.
  edge(3, 3);
  edge(9, 9);
  edge(4, 12);
  edge(12, 4);
  edge(6, 15);
  edge(15, 18);
  edge(18, 6);

  return g;
};

const g = build();

/**
 * THE ORACLE READS THE PATH VARIABLE. `MATCH p = …` alone is NOT a general-path oracle: `dropUnreadPathVar` removes an
 * unread `p` and the fold answers it too (found when a mutant moved the "oracle" with the query, 37 -> 96).
 */
const oracleOf = (shape: string): string =>
  shape.replace('{p}', 'p = ').replace(' RETURN', ' AND path_length(p) > 0 RETURN');

const CASES = [
  'MATCH {p}(a:P)-[:E]->(b)-[:E]->(c) WHERE a.k < 2 AND a <> c RETURN count(*) AS x',
  'MATCH {p}(a)-[:E]->(b)-[:E]->(c) WHERE a = c AND a.n > 3 RETURN count(*) AS x',
  'MATCH {p}(a:Q)-[:E]->(b)-[:E]->(m)-[:E]->(c) WHERE c <> a AND a.k IS NOT NULL RETURN count(*) AS x',
  'MATCH {p}(a)-[:E]->(b)-[:E]->(m)-[:E]->(c) WHERE a.n < 20 AND a = c AND a.k <> 1 RETURN count(*) AS x',
  // Item 3456: MIDDLE conjuncts, gating the walk AND the subtracted closed walks.
  'MATCH {p}(a:P)-[:E]->(b)-[:E]->(c) WHERE a <> c AND b.k = 1 RETURN count(*) AS x',
  'MATCH {p}(a)-[:E]->(b)-[:E]->(c) WHERE a = c AND b.n > 4 RETURN count(*) AS x',
  'MATCH {p}(a)-[:E]->(b)-[:E]->(m)-[:E]->(c) WHERE a = c AND m.n > 5 AND b.k IS NOT NULL RETURN count(*) AS x',
  'MATCH {p}(a)-[:E]->(b)-[:E]->(m)-[:E]->(c) WHERE a.n < 15 AND c <> a AND m.k <> 0 RETURN count(*) AS x',
];

describe('a start conjunct beside the chain count endpoint comparison (item 3398)', () => {
  for (const shape of CASES) {
    const text = shape.replace('{p}', '');

    test(text, () => {
      expect(query(g, text)).toEqual(query(g, oracleOf(shape)));
      // `a = c` is a closed chain, which an earlier lowering reopens (item 3137's route); the route pin is for `<>`.
      const neq = /\b(?:a <> c|c <> a)\b/.test(text);

      if (neq) {
        expect(linear(text).chainStarCount).not.toBeNull();
        expect(linear(text).chainStarCount?.(g, {})).toEqual(query(g, text));
      }
    });
  }

  test('THE ROUTE: detectChainStarCount itself takes a start conjunct beside the endpoint comparison', () => {
    // The `chainStarCount` SLOT is filled by later rungs too, which answer correctly, so the slot alone cannot show
    // that this rung took the shape (a refusing mutant survived the slot pin).
    for (const text of [
      'MATCH (a:P)-[:E]->(b)-[:E]->(c) WHERE a.k < 2 AND a <> c RETURN count(*) AS x',
      'MATCH (a)-[:E]->(b)-[:E]->(m)-[:E]->(c) WHERE c <> a AND a.n > 3 AND a.k IS NOT NULL RETURN count(*) AS x',
      // Item 3399: one hop.
      'MATCH (a:P)-[:E]->(c) WHERE a.k < 2 AND a <> c RETURN count(*) AS x',
      'MATCH (a)-[:E]->(c) WHERE a <> c RETURN count(*) AS x',
      // Item 3456: a middle conjunct beside it.
      'MATCH (a)-[:E]->(b)-[:E]->(c) WHERE a <> c AND b.k = 1 RETURN count(*) AS x',
    ]) {
      const parsed = parse(text) as never as { parts: readonly { clauses: readonly never[] }[] };
      const [{ clauses }] = parsed.parts;

      expect(detectChainStarCount(clauses, clauses.map(compileClause))).not.toBeNull();
    }
  });

  // Item 3399: ONE hop, where the closed walks are the start's self-loops. The one-level walk runs only past
  // `oneLevelWalkWorth` (>= 2 edges per vertex, tables built or asked before), so this fixture is denser and asks twice.
  test('one hop: the rung answers (dense fixture, second ask), equal to the oracle', () => {
    const dense = new Graph();

    for (let i = 0; i < 20; i += 1) {
      dense.addVertex({
        id: `d${i}`,
        labels: i % 2 === 0 ? ['P', 'Q'] : ['P'],
        properties: i % 5 === 2 ? { n: i } : { n: i, k: i % 4 },
      });
    }

    for (let i = 0; i < 20; i += 1) {
      for (const to of [(i * 3 + 1) % 20, (i * 7 + 2) % 20, i % 3 === 0 ? i : (i + 5) % 20]) {
        dense.addEdge({
          from: dense.getVertexById(`d${i}`)!,
          to: dense.getVertexById(`d${to}`)!,
          labels: ['E'],
          properties: {},
        });
      }
    }

    for (const text of [
      'MATCH (a:P)-[:E]->(c) WHERE c <> a RETURN count(*) AS x',
      'MATCH (a:Q)-[:E]->(c) WHERE a.k < 2 AND a <> c RETURN count(*) AS x',
      'MATCH (a)<-[:E]-(c) WHERE a = c AND a.n > 2 RETURN count(*) AS x',
    ]) {
      const slot = linear(text).chainStarCount;
      const oracle = query(
        dense,
        text.replace('MATCH ', 'MATCH p = ').replace(' RETURN', ' AND path_length(p) > 0 RETURN'),
      );

      // `a = c` is reopened upstream as a closed chain (item 3137), so only `<>` reaches this rung.
      if (text.includes(' <> ')) {
        slot?.(dense, {});
        expect(slot?.(dense, {})).toEqual(oracle);
      }

      expect(query(dense, text)).toEqual(oracle);
    }
  });

  test('the inline start spelling (item 3390 lifts it) answers the same', () => {
    expect(
      query(g, 'MATCH (a:P WHERE a.k < 2)-[:E]->(b)-[:E]->(c) WHERE a <> c RETURN count(*) AS x'),
    ).toEqual(
      query(
        g,
        'MATCH p = (a:P)-[:E]->(b)-[:E]->(c) WHERE a.k < 2 AND a <> c AND path_length(p) > 0 RETURN count(*) AS x',
      ),
    );
  });

  test('not vacuous: the start gate changes the closed-walk count', () => {
    const [{ x: gated }] = query(
      g,
      'MATCH (a)-[:E]->(b)-[:E]->(c) WHERE a = c AND a.n > 3 RETURN count(*) AS x',
    );
    const [{ x: all }] = query(g, 'MATCH (a)-[:E]->(b)-[:E]->(c) WHERE a = c RETURN count(*) AS x');

    expect((gated as number) > 0 && (gated as number) < (all as number)).toBe(true);
  });

  test('a second endpoint comparison, or a conjunct over a middle node, declines and still answers', () => {
    for (const text of [
      'MATCH (a)-[:E]->(b)-[:E]->(c) WHERE a <> c AND a = c RETURN count(*) AS x',
      'MATCH (a)-[:E]->(b)-[:E]->(c) WHERE a <> c AND b.k = 1 RETURN count(*) AS x',
    ]) {
      const oracle = text
        .replace('MATCH ', 'MATCH p = ')
        .replace(' RETURN', ' AND path_length(p) > 0 RETURN');

      expect(query(g, text)).toEqual(query(g, oracle));
    }
  });
});
