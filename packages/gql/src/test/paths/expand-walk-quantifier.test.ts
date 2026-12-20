import { describe, expect, test } from 'bun:test';

/**
 * Item 3453 / 3455: under an explicit WALK a fixed `{k}` (2-4) is `k` written hops (`expandWalkQuantifier`). ANSWERS
 * against the same query with a READ path variable (`p = …`, `path_length(p) > 0`), which the pass refuses, so the
 * quantified matcher answers; the fixture has self-loops and a parallel pair, so a WALK that repeats an edge is
 * counted. The PASS is pinned directly: expanded under WALK, untouched under the default TRAIL and for every other
 * refusal. (`trail-count-bruteforce.test.ts` and `trail-three-hop-count.test.ts` are the enumeration oracles that
 * caught item 3454's cross-graph memo when this pass first landed.)
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { expandWalkQuantifier } from '../../executor/paths/expand-walk-quantifier.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 24; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 5 === 0 ? {} : { n: i },
    });
  }

  let e = 0;
  const edge = (a: number, b: number, labels: string[], w: number): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${a}`)!,
      to: g.getVertexById(`v${b}`)!,
      labels,
      properties: { w },
    });
  };

  for (let i = 0; i < 24; i += 1) {
    edge(i, (i * 7 + 3) % 24, ['E'], i % 3);
    edge(i, (i * i + 5) % 24, i % 4 === 0 ? ['F'] : ['E'], (i + 1) % 3);
  }

  edge(3, 3, ['E'], 1);
  edge(9, 9, ['E'], 2);
  edge(6, 10, ['E'], 1);
  edge(6, 10, ['E'], 1);

  return g;
};

const g = build();
const one = (text: string): unknown => Object.values(query(g, text)[0])[0];
const oracleOf = (text: string): string =>
  text
    .replace('MATCH WALK (', 'MATCH p = WALK (')
    .replace(
      ' RETURN',
      text.includes(' WHERE ')
        ? ' AND path_length(p) > 0 RETURN'
        : ' WHERE path_length(p) > 0 RETURN',
    );

const CASES = [
  'MATCH WALK (a:Q)-[:E]->{2}(b) RETURN count(DISTINCT b) AS c',
  'MATCH WALK (a:Q)-[:E]->{2}(b) RETURN count(*) AS c',
  'MATCH WALK (a)-[:E]->{3}(b:Q) RETURN sum(b.n) AS c',
  'MATCH WALK (a:Q)<-[:E]-{4}(b) RETURN count(*) AS c',
  'MATCH WALK (a:Q)-[:E {w: 1}]->{2}(b) RETURN count(*) AS c',
  'MATCH WALK (a:P)-[:E|F]->{2}(b) WHERE a.n < b.n RETURN count(*) AS c',
];

const segmentsAfter = (text: string): number => {
  const [{ clauses }] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;
  const m = expandWalkQuantifier(clauses).find((c) => c.kind === 'match') as Extract<
    Clause,
    { kind: 'match' }
  >;

  return m.patterns[0].segments.length;
};

describe('a WALK {k} as k written hops (item 3453 / 3455)', () => {
  for (const text of CASES) {
    test(text, () => {
      const want = one(oracleOf(text));

      expect(want).toBeGreaterThan(0);
      expect(one(text)).toBe(want);
    });
  }

  test('not vacuous: WALK counts a repeated edge that TRAIL does not', () => {
    expect(one('MATCH WALK (a:Q)-[:E]->{2}(b) RETURN count(*) AS c')).toBeGreaterThan(
      one('MATCH (a:Q)-[:E]->{2}(b) RETURN count(*) AS c') as number,
    );
  });

  test('the pass: expanded under WALK only, and only for a plain fixed {2..4}', () => {
    expect(segmentsAfter('MATCH WALK (a)-[:E]->{3}(b) RETURN count(*) AS c')).toBe(3);

    for (const text of [
      'MATCH (a)-[:E]->{2}(b) RETURN count(*) AS c',
      'MATCH TRAIL (a)-[:E]->{2}(b) RETURN count(*) AS c',
      'MATCH WALK (a)-[:E]->{2,3}(b) RETURN count(*) AS c',
      'MATCH WALK (a)-[:E]->{5}(b) RETURN count(*) AS c',
      'MATCH WALK (a)-[r:E]->{2}(b) RETURN count(*) AS c',
      'MATCH p = WALK (a)-[:E]->{2}(b) RETURN count(*) AS c',
    ]) {
      expect(`${text} ${segmentsAfter(text)}`).toBe(`${text} 1`);
    }
  });
});
