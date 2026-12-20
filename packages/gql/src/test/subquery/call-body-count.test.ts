import { describe, expect, test } from 'bun:test';

/**
 * Item 3180: `normalizeCountOfBoundVar` runs inside `CALL { … }` bodies, so a body's `count(z)` of its own bound `z`
 * becomes `count(*)` before `inlineAggregateCall`. ORACLE: `count(coalesce(z, z))` — the same value (null exactly when
 * `z` is), which the pass does not fold. An OPTIONAL body, where `z` CAN be null, must keep its count and agree too.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { normalizeCallBodyCounts } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  for (let i = 0; i < 40; i += 1) {
    // Every fourth start has NO out edge.
    for (let j = 0; j < i % 4; j += 1) {
      g.addEdge({
        id: `e${i}-${j}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${(i * 7 + j * 11 + 3) % 40}`)!,
        labels: [j === 2 ? 'E' : 'F'],
        properties: {},
      });
    }
  }

  return g;
};

const SHAPES = [
  'MATCH (a:Q) CALL (a) { MATCH (a)-[:F]->(z) RETURN count(z) AS d } RETURN sum(d) AS s',
  'MATCH (a:Q) CALL (a) { MATCH (a)-[:F]->(z) RETURN count(z) AS d } RETURN max(d) AS s',
  'MATCH (a:P) CALL (a) { MATCH (a)<-[:F]-(z) RETURN count(z) AS d } RETURN sum(d) AS s',
  'MATCH (a:Q) CALL (a) { MATCH (a)-[:F]->()-[:E]->(z) RETURN count(z) AS d } RETURN sum(d) AS s',
  'MATCH (a:Q) CALL (a) { OPTIONAL MATCH (a)-[:E]->(z) RETURN count(z) AS d } RETURN sum(d) AS s',
  'MATCH (a:Q) CALL (a) { MATCH (a)-[:F]->(z) RETURN count(z) AS d } RETURN a.n AS n, d ORDER BY n',
];

describe('count of a body-bound variable inside CALL (item 3180)', () => {
  const g = build();

  for (const text of SHAPES) {
    test(text, () => {
      const oracle = text.replace('count(z)', 'count(coalesce(z, z))');

      expect(oracle).not.toBe(text);
      expect(query(g, text)).toEqual(query(g, oracle));
    });
  }
});

/** The pass's output, as the body RETURN's first item's AST (JSON), or `undefined` when nothing changed. */
const foldedCount = (text: string): string | undefined => {
  const { parts } = parse(text) as unknown as { parts: { clauses: readonly Clause[] }[] };
  const [{ clauses }] = parts;
  const out = normalizeCallBodyCounts(clauses);
  const call = out.find((c) => c.kind === 'callInline');

  if (out === clauses || call?.kind !== 'callInline') {
    return undefined;
  }

  const ret = call.body.parts[0].clauses.at(-1);

  return ret?.kind === 'return' ? JSON.stringify(ret.projection.items[0].expr) : undefined;
};

describe('the pass itself (item 3180): the route the answers cannot see', () => {
  test('folds a body-bound count(z) to count(*)', () => {
    expect(foldedCount(SHAPES[0])).toContain('"star":true');
  });

  test('leaves an OPTIONAL body, a DISTINCT count, and a query with no CALL', () => {
    expect(foldedCount(SHAPES[4])).toBeUndefined();
    expect(
      foldedCount(
        'MATCH (a:Q) CALL (a) { MATCH (a)-[:F]->(z) RETURN count(DISTINCT z) AS d } RETURN sum(d) AS s',
      ),
    ).toBeUndefined();
    expect(foldedCount('MATCH (a:Q)-[:F]->(z) RETURN count(z) AS s')).toBeUndefined();
  });
});
