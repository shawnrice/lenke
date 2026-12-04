import { describe, expect, test } from 'bun:test';

/**
 * Item 3158: a node scan's deferred sort route admits a key that reads the scan variable when the output column of that
 * name IS the variable (`RETURN a ORDER BY a.n LIMIT k`): column and binding hold the same vertex there, so the key
 * means the same in both scopes. ORACLE: the same query as a top-level `OPTIONAL MATCH` (the detector refuses one; over a
 * non-empty label it binds the same rows), so another route answers. A column that SHADOWS the variable with another value (`RETURN a.k AS a ORDER BY a.n`)
 * must still decline, and its answers must agree too.
 */
import { Graph } from '@lenke/core';

import type { Clause } from './ast.js';
import { detectNodeProjection } from './executor/node-scan.js';
import { compileClause } from './executor/rewrites.js';
import { query } from './index.js';
import { parse } from './parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    // Ties on `n` (i % 9), a MISSING `n` every 7th, a float, and a second key `m` to break some ties.
    const properties: Record<string, unknown> = { m: (i * 13) % 5, k: i };

    if (i % 7 !== 3) {
      properties.n = i % 9 === 4 ? 2.5 : i % 9;
    }

    g.addVertex({ id: `v${i}`, labels: i % 4 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  g.addVertex({ id: 'off', labels: ['X'], properties: { n: -1 } });

  return g;
};

const rung = (text: string): ReturnType<typeof detectNodeProjection> => {
  const { parts } = parse(text) as unknown as { parts: { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parts;

  return detectNodeProjection(clauses, clauses.map(compileClause));
};

const WINDOWS = ['LIMIT 5', 'SKIP 3 LIMIT 6', 'LIMIT 100', '', 'SKIP 4'];

const oracle = (text: string): string => text.replace(/^MATCH/, 'OPTIONAL MATCH');

const ADMITTED = [
  'MATCH (a:P) RETURN a ORDER BY a.n',
  'MATCH (a:P) RETURN a ORDER BY a.n DESC',
  'MATCH (a:P) RETURN a ORDER BY a.n, a.m DESC',
  'MATCH (a:P) RETURN a AS a ORDER BY a.n + a.m',
  'MATCH (a:Q) RETURN a, a.k AS k ORDER BY a.n DESC, k',
  'MATCH (a) RETURN a ORDER BY a.n NULLS FIRST',
];

describe('a sort key reading the identity output column (item 3158)', () => {
  const g = build();

  for (const base of ADMITTED) {
    for (const win of WINDOWS) {
      const text = `${base} ${win}`.trim();

      test(text, () => {
        expect(rung(text)).not.toBeNull();
        expect(rung(oracle(text))).toBeNull();
        expect(JSON.stringify(query(g, text))).toBe(JSON.stringify(query(g, oracle(text))));
      });
    }
  }

  test('a column that SHADOWS the variable with another value still declines, answers agreeing', () => {
    for (const text of [
      'MATCH (a:P) RETURN a.k AS a ORDER BY a.n LIMIT 5',
      'MATCH (a:P) RETURN a.k AS a, a AS b ORDER BY a.n LIMIT 5',
      // A DUPLICATE name: the identity column AND a shadowing one, which the general path accepts.
      'MATCH (a:P) RETURN a, a.k AS a ORDER BY a.n LIMIT 5',
    ]) {
      expect(rung(text)).toBeNull();
      expect(JSON.stringify(query(g, text))).toBe(JSON.stringify(query(g, oracle(text))));
    }
  });
});
