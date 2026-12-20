import { describe, expect, test } from 'bun:test';

/**
 * Item 3128: a two-hop `sum(r.p ± s.q)` over the two RELATIONSHIPS' properties is distributed over the middle vertex.
 * ORACLE: the same query with `WHERE r IS NOT NULL`, which the rung refuses (it takes no WHERE). The fixture has
 * labels on every position, both directions, self-loops (a `b` self-loop may serve as both `r` and `s`, the engine's
 * walk semantics), and, in a variant, a NULL edge value, which must decline to the general path.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectEdgeSumDistributed } from '../../executor/aggregate/edge-sum-distributed.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const labelsOf = (i: number): string[] => {
  if (i % 5 === 0) {
    return ['Q'];
  }

  return i % 3 === 0 ? ['P', 'Q'] : ['P'];
};

const build = (nulls: 'none' | 'some' | 'all' = 'none'): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({ id: `v${i}`, labels: labelsOf(i), properties: {} });
  }

  let seed = 31;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return seed >>> 8;
  };
  let e = 0;
  const edge = (from: number, to: number, label: string): void => {
    e += 1;

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [label],
      properties:
        nulls === 'all' || (nulls === 'some' && e % 4 === 1)
          ? { w: null, x: 1 }
          : { w: (e * 7) % 11, x: e % 4 },
    });
  };

  for (let i = 0; i < 30; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      edge(i, next() % 30, j === 2 ? 'G' : 'F');
    }
  }

  edge(4, 4, 'F');
  edge(9, 9, 'F');

  return g;
};

const withWhere = (text: string): string =>
  text.replace(' RETURN ', ' WHERE r IS NOT NULL RETURN ');
const TEXTS = [
  'MATCH (a:Q)-[r:F]->(b)-[s:F]->(z) RETURN sum(r.w + s.w) AS t',
  'MATCH (a)-[r:F]->(b:P)-[s:G]->(z:Q) RETURN sum(r.w - s.x) AS t',
  'MATCH (a:P)<-[r:F]-(b)-[s:F]->(z) RETURN sum(s.w + r.x) AS t',
  'MATCH (a)-[r:F]->(b)<-[s:F]-(z:P) RETURN sum(r.w) AS t',
  'MATCH (a)-[r:G]->(b)-[s:F]->(z) RETURN sum(s.x) AS t',
];

describe('a two-hop relationship-property sum over the middle (item 3128)', () => {
  const g = build();

  for (const text of TEXTS) {
    test(text, () => {
      const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
      const [{ clauses }] = parsed.parts;
      const run = detectEdgeSumDistributed(clauses, clauses.map(compileClause));

      expect(run).not.toBeNull();
      expect(run!(g, {})).not.toBeNull();
      expect(JSON.stringify(query(g, text))).toBe(JSON.stringify(query(g, withWhere(text))));
    });
  }

  test('SOME NULL values: the rung answers, dropping exactly the NULL walks, as the general sum does', () => {
    const n = build('some');

    for (const text of TEXTS) {
      const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
      const [{ clauses }] = parsed.parts;

      expect(detectEdgeSumDistributed(clauses, clauses.map(compileClause))!(n, {})).not.toBeNull();
      expect(JSON.stringify(query(n, text))).toBe(JSON.stringify(query(n, withWhere(text))));
    }
  });

  test('EVERY value NULL: no walk survives, the rung declines, and the general path answers', () => {
    const n = build('all');
    const [text] = TEXTS;
    const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
    const [{ clauses }] = parsed.parts;

    expect(detectEdgeSumDistributed(clauses, clauses.map(compileClause))!(n, {})).toBeNull();
    expect(JSON.stringify(query(n, text))).toBe(JSON.stringify(query(n, withWhere(text))));
  });

  test('declines a product, a node property, a WHERE and a group key', () => {
    for (const text of [
      'MATCH (a)-[r:F]->(b)-[s:F]->(z) RETURN sum(r.w * s.w) AS t',
      'MATCH (a)-[r:F]->(b)-[s:F]->(z) RETURN sum(r.w + z.n) AS t',
      'MATCH (a)-[r:F]->(b)-[s:F]->(z) WHERE a.n > 1 RETURN sum(r.w) AS t',
      'MATCH (a)-[r:F]->(b)-[s:F]->(z) RETURN a.k AS k, sum(r.w) AS t',
    ]) {
      const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
      const [{ clauses }] = parsed.parts;

      expect(detectEdgeSumDistributed(clauses, clauses.map(compileClause))).toBeNull();
    }
  });
});
