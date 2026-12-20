import { describe, expect, test } from 'bun:test';

/**
 * Item 3461: a two-hop `count(*)` whose WHERE compares a property of each hop's EDGE (`detectEdgePairCompareCount`),
 * counted per middle vertex from sorted values. ANSWERS against the same query with a READ path variable (`p = …`,
 * `path_length(p) > 0`), which the rung refuses, so the general path answers. The fixture has a self-loop, a parallel
 * pair, a two-label edge, and null, absent and tied values. The ROUTE is pinned through the detector directly.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import type { CClause } from '../../executor/core.js';
import { detectEdgePairCompareCount } from '../../executor/match/edge-pair-compare.js';
import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/** A string at every multiple of `stringAt` (two distinct strings), null every ninth, absent every eleventh, else 0-4. */
const weightOf = (i: number, stringAt: number | undefined): unknown => {
  if (stringAt !== undefined && i % stringAt === 0) {
    return i % 4 === 0 ? 'x' : 'y';
  }

  if (i % 9 === 4) {
    return null;
  }

  return i % 11 === 7 ? undefined : i % 5;
};

const build = (stringAt?: number): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: { k: i % 4 },
    });
  }

  let e = 0;
  const edge = (a: number, b: number, labels: string[], w: unknown): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: w === undefined ? { z: e % 3 } : { w, z: e % 3 },
    });
  };

  for (let i = 0; i < 20; i += 1) {
    edge(i, (i * 7 + 3) % 20, ['E'], weightOf(i, stringAt));
    edge(i, (i * i + 5) % 20, i % 4 === 0 ? ['F'] : ['E'], (i * 3) % 4);
  }

  edge(4, 4, ['E'], 2);
  edge(6, 9, ['E'], 1);
  edge(6, 9, ['E'], 1);
  edge(10, 11, ['E', 'F'], 3);

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace('MATCH (', 'MATCH p = (').replace(' RETURN', ' AND path_length(p) > 0 RETURN');

const CASES = [
  'MATCH (a:Q)-[r:E]->(b)-[s:E]->(c) WHERE r.w < s.w RETURN count(*) AS n',
  'MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE r.w <= s.w RETURN count(*) AS n',
  'MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE r.z < s.w RETURN count(*) AS n',
  'MATCH (a)-[r:E]->(b)-[s:F]->(c) WHERE r.w > s.w RETURN count(*) AS n',
  'MATCH (a)-[r:E]->(b:Q)-[s:E]->(c) WHERE r.w >= s.w RETURN count(*) AS n',
  'MATCH (a)-[r:E]->(b)-[s:E]->(c:Q) WHERE r.w = s.w RETURN count(*) AS n',
  'MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE r.w <> s.w RETURN count(*) AS n',
  'MATCH (a)<-[r:E]-(b)-[s:E]->(c) WHERE s.w < r.w RETURN count(*) AS n',
  'MATCH (a)-[r:E]->(b)<-[s:E]-(c) WHERE r.z > s.w RETURN count(*) AS n',
  'MATCH (a)<-[r:E]-(b)<-[s:F]-(c) WHERE r.w >= s.z RETURN count(*) AS n',
];

const detected = (text: string): boolean => {
  const [part] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;
  const linear = compileLinear(part) as unknown as { clauses: readonly CClause[] };

  return detectEdgePairCompareCount(part.clauses, linear.clauses) !== null;
};

describe('a comparison between the two hops edges, counted per middle (item 3461)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(detected(text)).toBe(true);

      const want = query(g, oracleOf(text));

      expect(want[0].n).toBeGreaterThan(0);
      expect(query(g, text)).toEqual(want);
    });
  }

  test('a non-number value declines at run time, and the answer is the general path', () => {
    // Strings on every second edge: `<>` / `=` against a number are TRUE / FALSE (not unknown), and string pairs
    // compare, so skipping a non-number as unknown would be a wrong answer.
    const odd = build(2);

    for (const text of CASES) {
      expect(query(odd, text)).toEqual(query(odd, oracleOf(text)));
    }
  });

  test('a string on EITHER edge declines (a string pair compares; a string against a number is not unknown for <>)', () => {
    // Strings on the IN side only, then on the OUT side only: each run-time decline is observable on its own, which a
    // fixture with strings on both sides of one middle hides (one decline covers for the other).
    for (const side of ['in', 'out'] as const) {
      const tiny = new Graph();

      for (let i = 0; i < 6; i += 1) {
        tiny.addVertex({ id: `v${i}`, labels: ['P'], properties: {} });
      }

      const add = (id: string, a: number, b: number, w: unknown): void => {
        tiny.addEdge({
          id,
          from: tiny.getVertexById(`v${a}`)!,
          to: tiny.getVertexById(`v${b}`)!,
          labels: ['E'],
          properties: { w },
        });
      };

      // Middle v1: in-edges e1 (from v0) and e4 (from v5); out-edges e2 and e3 (to v2 / v3, which lead nowhere).
      add('e1', 0, 1, side === 'in' ? 'x' : 1);
      add('e4', 5, 1, side === 'in' ? 'y' : 2);
      add('e2', 1, 2, side === 'out' ? 'x' : 3);
      add('e3', 1, 3, side === 'out' ? 'y' : 0);

      for (const op of ['<', '<>', '>']) {
        const text = `MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE r.w ${op} s.w RETURN count(*) AS n`;

        expect(`${side} ${JSON.stringify(query(tiny, text))}`).toBe(
          `${side} ${JSON.stringify(query(tiny, oracleOf(text)))}`,
        );
      }
    }
  });

  test('the rung declines: a node read, two conjuncts, one shared variable, undirected, union, three hops', () => {
    for (const text of [
      'MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE r.w < c.k RETURN count(*) AS n',
      'MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE r.w < s.w AND a.k = 1 RETURN count(*) AS n',
      'MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE r.w < r.z RETURN count(*) AS n',
      'MATCH (a)-[r:E]-(b)-[s:E]->(c) WHERE r.w < s.w RETURN count(*) AS n',
      'MATCH (a)-[r:E|F]->(b)-[s:E]->(c) WHERE r.w < s.w RETURN count(*) AS n',
      'MATCH (a)-[r:E]->(b)-[s:E]->(c)-[:E]->(d) WHERE r.w < s.w RETURN count(*) AS n',
      'MATCH (a)-[r:E]->(b)-[s:E]->(c) WHERE r.w < s.w RETURN count(a) AS n',
    ]) {
      expect(`${text} ${detected(text)}`).toBe(`${text} false`);
    }
  });
});
