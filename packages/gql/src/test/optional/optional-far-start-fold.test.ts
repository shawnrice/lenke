/**
 * Item 3497: `MATCH (a[:L]) OPTIONAL MATCH (a)-[:T]->(b[:F]) RETURN b.k, sum|count|avg(a.p)` (`detectOptionalFarStartFold`).
 * ORACLE: the same query with an unread relationship variable (`[r:E]`, which the rung declines), so the general path
 * answers it; rows compared as MULTISETS (an unordered result). The fixture has anchors with and
 * without edges, starts WITHOUT the value, far ends WITHOUT the key (they merge with the null-padded rows' group),
 * LIST keys (grouped by value), a multi-label E+F edge (seen once under `[:E|F]`), a far label, an inward hop, and a
 * STRING value on one start (`sum` / `avg` decline to the general path, which raises; `count` counts it).
 */
import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import type { Clause } from '../../ast.js';
import type { CClause } from '../../executor/core.js';
import { detectOptionalFarStartFold } from '../../executor/optional/optional-far-start-fold.js';
import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const g = new Graph();

const kOf = (i: number): Record<string, unknown> => {
  if (i % 5 === 1) {
    return {};
  }

  return { k: i % 4 === 3 ? [i % 2, 1] : i % 3 };
};

for (let i = 0; i < 24; i += 1) {
  const n = i % 7 === 2 ? {} : { n: i * 3 - 10 };

  g.addVertex({
    id: `v${i}`,
    labels: i % 3 === 0 ? ['P', 'Q'] : ['P', 'R'],
    properties: { ...n, ...kOf(i), s: i === 9 ? 'x' : i },
  });
}

let e = 0;
const edge = (a: number, b: number, labels: string[]): void => {
  e += 1;
  g.addEdge({
    id: `e${e}`,
    from: g.getVertexById(`v${a}`)!,
    to: g.getVertexById(`v${b}`)!,
    labels,
    properties: {},
  });
};

// Q starts v0, v3, v6, ...: v0 / v6 / v12 have edges; v3 / v15 / v21 have none (null-padded rows).
for (const i of [0, 6, 12, 18]) {
  edge(i, (i + 1) % 24, ['E']);
  edge(i, (i + 5) % 24, ['E']);
  edge(i, (i + 4) % 24, ['F']);
}

edge(9, 10, ['E', 'F']);
edge(9, 9, ['E']);
edge(0, 1, ['E']);

// An unread RELATIONSHIP variable: the rung declines it, and nothing reads it. (A pass-through `WITH a, b` was tried
// first and is collapsed before the detectors run: every mutant survived, both sides having taken the rung.)
const oracleOf = (text: string): string => text.replace(/\)(<?)-\[:/, ')$1-[r:');

const detected = (text: string): boolean => {
  const [part] = (parse(text) as { parts: readonly { clauses: readonly Clause[] }[] }).parts;
  const linear = compileLinear(part) as unknown as { clauses: readonly CClause[] };

  return detectOptionalFarStartFold(part.clauses, linear.clauses) !== null;
};

const outcome = (text: string): string => {
  try {
    return JSON.stringify(
      query(g, text)
        .map((r) => JSON.stringify(r))
        .toSorted(),
    );
  } catch (error) {
    return `raised ${(error as Error).name}`;
  }
};

const TAKEN = [
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, sum(a.n) AS s',
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN sum(a.n) AS s, b.k AS k',
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, count(a.n) AS s',
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, avg(a.n) AS s',
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E|F]->(b) RETURN b.k AS k, sum(a.n) AS s',
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b:R) RETURN b.k AS k, sum(a.n) AS s',
  'MATCH (a) OPTIONAL MATCH (a)<-[:E]-(b) RETURN b.k AS k, avg(a.n) AS s',
  'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k, sum(a.n)',
  'MATCH (a) OPTIONAL MATCH (a)-[:E|F]->(b) RETURN b.k AS k, count(a.s) AS s',
];

describe('a far-keyed start fold over an optional hop (item 3497)', () => {
  for (const text of TAKEN) {
    test(text, () => {
      expect(detected(text)).toBe(true);
      expect(detected(oracleOf(text))).toBe(false);

      const want = outcome(oracleOf(text));

      expect(want).not.toStartWith('raised');
      expect(outcome(text)).toBe(want);
    });
  }

  test('the null-padded rows land in the null group, merged with the far ends that lack the key', () => {
    const rows = query(g, TAKEN[0]) as { k: unknown; s: number }[];
    const nulls = rows.filter((r) => r.k === null);

    expect(nulls).toHaveLength(1);
    expect(rows.length).toBeGreaterThan(2);
    expect(outcome(TAKEN[0])).not.toBe(
      outcome('MATCH (a:Q)-[:E]->(b) RETURN b.k AS k, sum(a.n) AS s'),
    );
  });

  test('a string value under sum / avg raises as the general path does; count counts it', () => {
    for (const text of [
      'MATCH (a) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, sum(a.s) AS s',
      'MATCH (a) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, avg(a.s) AS s',
    ]) {
      expect(detected(text)).toBe(true);
      expect(outcome(text)).toStartWith('raised');
      expect(outcome(text)).toBe(outcome(oracleOf(text)));
    }
  });

  test('declines: a start key, an OPTIONAL WHERE, an anchor WHERE, a relationship variable, DISTINCT, three items', () => {
    for (const text of [
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN a.k AS k, sum(a.n) AS s',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) WHERE b.k = 1 RETURN b.k AS k, sum(a.n) AS s',
      'MATCH (a:Q) WHERE a.n > 3 OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, sum(a.n) AS s',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[r:E]->(b) RETURN b.k AS k, sum(a.n) AS s',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, sum(DISTINCT a.n) AS s',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, sum(b.n) AS s',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]->(b) RETURN b.k AS k, a.k AS j, sum(a.n) AS s',
      'MATCH (a:Q) OPTIONAL MATCH (a)-[:E]-(b) RETURN b.k AS k, sum(a.n) AS s',
    ]) {
      expect(detected(text)).toBe(false);
    }
  });
});
