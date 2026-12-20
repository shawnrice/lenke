import { describe, expect, test } from 'bun:test';

/**
 * Item 3105: a one-hop ordered page (`RETURN z ORDER BY z.n LIMIT k`) is answered off the level walk, one row per far
 * vertex repeated up to its walk multiplicity. ORACLE: the first relationship named AND READ (`-[r:E]-> … WHERE r IS
 * NOT NULL`), which the level walk refuses (an unused `r` is normalized away, item 3103). Far keys are UNIQUE per
 * vertex, so a page that cuts through a tie can only cut through copies of one vertex's identical row, and the
 * comparison can be POSITIONAL. Far vertices repeat (in-degree up to 4, duplicate edges, a self-loop) so the
 * multiplicity is load-bearing, and some lack `n`.
 */
import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import { detectHop1LevelPage } from '../../executor/paging/hop1-level-page.js';
import { compileClause } from '../../executor/rewrites.js';
import { validPage } from '../../fixtures/validPage.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const labelsOf = (i: number): string[] => {
  if (i % 5 === 0) {
    return ['Q'];
  }

  return i % 3 === 0 ? ['P', 'Q'] : ['P'];
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: labelsOf(i),
      properties: i % 7 === 2 ? { k: i % 4 } : { k: i % 4, n: (i * 17) % 41 },
    });
  }

  let e = 0;
  const edge = (from: number, to: number, label = 'E'): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [label],
      properties: {},
    });
  };

  for (let i = 0; i < 40; i += 1) {
    edge(i, (i * 7 + 3) % 40);
    edge(i, (i * 3 + 1) % 13, i % 6 === 0 ? 'F' : 'E');
  }

  edge(4, 4);
  edge(6, 9);
  edge(6, 9);

  return g;
};

const ids = (rows: readonly Record<string, unknown>[]): string =>
  JSON.stringify(
    rows.map((r) =>
      Object.values(r).map((v) => (v !== null && typeof v === 'object' && 'id' in v ? v.id : v)),
    ),
  );

const oracle = (text: string): string => {
  const named = text.replace(/(<?)-\[:(\w+)\]-(>?)/, '$1-[r:$2]-$3');

  return named.includes(' WHERE ')
    ? named.replace(' WHERE ', ' WHERE r IS NOT NULL AND ')
    : named.replace(' RETURN ', ' WHERE r IS NOT NULL RETURN ');
};

describe('a one-hop ordered page off the level walk (item 3105)', () => {
  const g = build();

  for (const text of [
    'MATCH (a:P)-[:E]->(z:P) RETURN z ORDER BY z.n LIMIT 7',
    'MATCH (a:P)-[:E]->(z) RETURN z ORDER BY z.n DESC SKIP 3 LIMIT 5',
    'MATCH (a)-[:E]->(z:P) RETURN z.n AS n ORDER BY n LIMIT 6',
    'MATCH (a:P)-[:E]->(z:P) RETURN z, z.n AS n ORDER BY n DESC LIMIT 9',
    'MATCH (a:P)<-[:E]-(z:Q) RETURN z ORDER BY z.n LIMIT 8',
    'MATCH (a:P)-[:E]->(z:P) WHERE z.n > 10 RETURN z ORDER BY z.n LIMIT 6',
    'MATCH (a:P)-[:E]->(z) WHERE a.n > 20 RETURN z ORDER BY z.n DESC LIMIT 6',
    'MATCH (a)-[:E]->(z) RETURN z ORDER BY z.n LIMIT 200',
    'MATCH (a:Q)-[:F]->(z) RETURN z ORDER BY z.n LIMIT 4',
    // Item 3111: a key on the far element the output reads but does not project; a START key declines (not bound per
    // row); `k` repeats across vertices, so a non-key column exercises ties (answered since item 3410).
    'MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k ORDER BY z.n LIMIT 7',
    'MATCH (a:P)-[:E]->(z) RETURN z.k AS k, z.n + 1 AS m ORDER BY z.n DESC SKIP 2 LIMIT 5',
    'MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN z.k AS k ORDER BY z.n DESC LIMIT 6',
    'MATCH (a:P)-[:E]->(z:P) RETURN z.k AS k ORDER BY a.n LIMIT 5',
    'MATCH (a:P)-[:E]->(z:P) RETURN z.n AS n ORDER BY z.k, z.n DESC LIMIT 8',
  ]) {
    test(text, () => {
      const fast = ids(query(g, text));

      expect(fast).not.toBe('[]');
      // Item 3410: a VALID page under the ordering contract (ties a multiset), not the sweep's row for row.
      expect(validPage((q) => query(g, q), text, oracle(text))).toBe('ok');
    });
  }

  test('the oracle is not the page under test', () => {
    // Guards the comparison above: the named, read relationship must change the TEXT the engine sees.
    expect(oracle('MATCH (a)-[:E]->(z) RETURN z ORDER BY z.n LIMIT 3')).toBe(
      'MATCH (a)-[r:E]->(z) WHERE r IS NOT NULL RETURN z ORDER BY z.n LIMIT 3',
    );
  });
});

describe('the page declines a gated start (item 3105)', () => {
  // A ROUTE CHOICE IS ANSWER-EQUIVALENT, so the detector is asked directly. A gated start is cheaper on the edge-row
  // rung, which walks only the starts it admits: `(a:P {n: 5})` measured 18.6 ms cold there and 225 here.
  const asks = (text: string): boolean => {
    const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };
    const [{ clauses }] = parsed.parts;

    return detectHop1LevelPage(clauses, clauses.map(compileClause)) !== null;
  };

  test.each([
    ['MATCH (a:P)-[:E]->(z) RETURN z ORDER BY z.n LIMIT 3', true],
    ['MATCH (a)-[:E]->(z) WHERE z.n > 1 RETURN z.n AS n ORDER BY n LIMIT 3', true],
    ['MATCH (a:P {n: 5})-[:E]->(z) RETURN z ORDER BY z.n LIMIT 3', false],
    ['MATCH (a:P)-[:E]->(z) WHERE a.n = 5 RETURN z ORDER BY z.n LIMIT 3', false],
    ['MATCH (a:P)-[:E]->(z) RETURN z ORDER BY z.n', false],
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z) RETURN z ORDER BY z.n LIMIT 3', false],
  ])('%s -> %p', (text, admitted) => {
    expect(asks(text)).toBe(admitted);
  });
});
