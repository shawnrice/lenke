import { describe, expect, test } from 'bun:test';

/**
 * Item 3537: a far-only PAGE over a quantified hop of depth <= 3 (`detectVarLengthFarPage`) from `endCounts`' exact
 * per-far-vertex path multiplicities. ORACLE: the same query through a `WITH b, abs(1) AS one` (the general path),
 * compared by `validPage`. The fixture has SELF-LOOPS (so the TRAIL corrections at depth 2 and 3 matter), a second edge
 * type, ties, and null / missing keys.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 60; i += 1) {
    const props: Record<string, unknown> = { n: (i * 7) % 23 };

    if (i % 11 === 4) {
      props.k = null;
    } else if (i % 13 !== 6) {
      props.k = i % 5;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties: props });
  }

  let e = 0;

  for (let i = 0; i < 60; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      e += 1;
      // Every 7th start carries a SELF-LOOP; a fifth of the edges are type F.
      const to = j === 0 && i % 7 === 0 ? i : (i * 3 + j * 11 + 1) % 60;

      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 5 === 0 ? 'F' : 'E'],
        properties: {},
      });
    }
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string =>
  text.replace(' RETURN ', ' WITH b, abs(1) AS one RETURN ');

const CASES = [
  'MATCH (a:Q)-[:E]->{1,2}(b) RETURN b.n AS x ORDER BY x DESC LIMIT 6',
  'MATCH (a:Q)-[:E]->{1,2}(b) RETURN b.n AS x ORDER BY x LIMIT 6',
  'MATCH (a)-[:E]->{2,2}(b) RETURN b.n AS x, b.k AS k ORDER BY k DESC, x LIMIT 9',
  'MATCH (a:Q)-[:E]->{0,2}(b) RETURN b.n AS x ORDER BY x DESC LIMIT 5',
  'MATCH (a)-[:E]->{1,3}(b:Q) RETURN b.k AS k ORDER BY k NULLS FIRST LIMIT 12',
  'MATCH (a:Q)<-[:E]-{2,3}(b) RETURN b.n AS x ORDER BY x DESC SKIP 4 LIMIT 5',
  'MATCH WALK (a:Q)-[:E]->{1,2}(b) RETURN b.n AS x ORDER BY x DESC LIMIT 7',
  'MATCH (a:Q)-[:F]->{1,2}(b) RETURN b.n AS x ORDER BY x LIMIT 400',
];

const slot = (text: string): unknown =>
  (
    compileLinear((parse(text) as never as { parts: readonly never[] }).parts[0]) as unknown as {
      hopProjection: unknown;
    }
  ).hopProjection;

describe('a far-only page over a quantified hop (item 3537)', () => {
  for (const text of CASES) {
    test(text, () => {
      expect(validPage((q) => query(g, q), text, oracleOf(text))).toBe('ok');
    });
  }

  test('THE ROUTE: the page takes the hop-projection slot; its oracle and the declines do not', () => {
    expect(
      slot('MATCH (a:Q)-[:E]->{1,2}(b) RETURN b.n AS x ORDER BY x DESC LIMIT 6'),
    ).not.toBeNull();
    expect(
      slot(oracleOf('MATCH (a:Q)-[:E]->{1,2}(b) RETURN b.n AS x ORDER BY x DESC LIMIT 6')),
    ).toBeNull();
    // A projection that can fault, a start read, and an unbounded quantifier decline.
    expect(slot('MATCH (a:Q)-[:E]->{1,2}(b) RETURN 1 / b.n AS x ORDER BY x LIMIT 3')).toBeNull();
    expect(slot('MATCH (a:Q)-[:E]->{1,2}(b) RETURN a.n AS x ORDER BY x LIMIT 3')).toBeNull();
    expect(slot('MATCH (a:Q)-[:E]->{1,}(b) RETURN b.n AS x ORDER BY x LIMIT 3')).toBeNull();
  });

  test('not vacuous: a self-loop makes the TRAIL page differ from the WALK page', () => {
    const page = (mode: string): unknown[] => [
      ...query(g, `MATCH ${mode}(a:Q)-[:E]->{2,2}(b) RETURN b.n AS x ORDER BY x DESC LIMIT 200`),
    ];

    expect(page('').length).not.toBe(page('WALK ').length);
  });
});
