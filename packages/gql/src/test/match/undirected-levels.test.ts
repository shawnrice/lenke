import { describe, expect, test } from 'bun:test';

/**
 * Item 3125: a chain level may be UNDIRECTED (`-[:T]-`), walked over a symmetric CSR (out bucket, then in bucket minus
 * self-loops: an undirected self-loop matches ONCE per step, `expand`'s rule). Admitted in chains of two segments or
 * more; one undirected hop stays with item 3096's tally. ORACLE: the first relationship named and READ in the MATCH,
 * which the chain shape refuses. Rows compare as MULTISETS. The fixture has self-loops (one multi-label), multi-label
 * edges and three types, so both the once-only rule and deduplication are load-bearing.
 *
 * Item 3436: the UNGROUPED fold (`chainFoldLevels`) takes ONE undirected hop too: item 3125's refusal protects a grouped
 * tally's first-seen order, and an ungrouped aggregate is one row.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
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

  for (let i = 0; i < 36; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: labelsOf(i),
      properties: i % 7 === 2 ? { n: i } : { k: i % 4, n: i },
    });
  }

  let seed = 77;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return seed >>> 8;
  };
  const TYPES = [['E'], ['F'], ['E'], ['E', 'F'], ['G']];
  let e = 0;
  const edge = (from: number, to: number, labels: string[]): void => {
    e += 1;
    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels,
      properties: {},
    });
  };

  for (let i = 0; i < 36; i += 1) {
    for (let j = 0; j < 2; j += 1) {
      edge(i, next() % 36, TYPES[(i + j) % 5]);
    }
  }

  edge(4, 4, ['E']);
  edge(9, 9, ['E', 'F']);

  return g;
};

const bag = (rows: unknown[]): string[] => rows.map((r) => JSON.stringify(r)).sort();
const oracle = (text: string): string => {
  const named = text.replace(/(<?)-\[:([\w|]+)\]-(>?)/, '$1-[r:$2]-$3');
  const at = named.includes(' WITH ') ? ' WITH ' : ' RETURN ';

  return named.replace(at, ` WHERE r IS NOT NULL${at}`);
};

describe('undirected levels in a chain (item 3125)', () => {
  const g = build();

  for (const text of [
    'MATCH (a:Q)-[:E]-(b)-[:E]-(z:Q) RETURN count(*) AS c',
    'MATCH (a)-[:E]-(b)-[:F]-(z) RETURN z.k AS k, count(*) AS c',
    'MATCH (a:P)-[:E]->(b)-[:F]-(z:Q) RETURN count(*) AS c',
    'MATCH (a)-[:E|F]-(b)-[:E|F]-(z) RETURN count(*) AS c',
    'MATCH (a)-[:E]-(b)-[:E]-(c)-[:E]-(z) RETURN count(*) AS c',
    'MATCH (a:P)-[:E]-(b)-[:E]-(z) RETURN sum(z.n) AS s',
    'MATCH (a)-[:E]-(b)-[:F|E]-(z:P) RETURN count(DISTINCT z) AS c',
    'MATCH (a)-[:E]-(b)-[:E]-(z) RETURN z.n AS n ORDER BY n DESC LIMIT 6',
    'MATCH (a)-[:E]-(b)-[:E]-(z) WITH a, count(*) AS c WHERE c > 2 RETURN count(*) AS n',
    'MATCH (a)<-[:F]-(b)-[:E]-(z) RETURN a.k AS j, z.k AS k, count(*) AS c',
    // Item 3436: one undirected hop, ungrouped.
    'MATCH (a:Q)-[:E]-(z) RETURN sum(z.n) AS s',
    'MATCH (a)-[:E|F]-(z:P) RETURN sum(z.n) AS s',
    'MATCH (a:P)-[:F]-(z) RETURN sum(z.k) AS s, count(z.k) AS c',
  ]) {
    test(text, () => {
      const fast = bag(query(g, text));

      expect(oracle(text)).not.toBe(text);
      expect(fast.length).toBeGreaterThan(0);
      expect(fast).toEqual(bag(query(g, oracle(text))));
    });
  }
});

test('item 3436: one undirected hop takes the ungrouped fold', () => {
  const [part] = (
    parse('MATCH (a:Q)-[:E]-(z) RETURN sum(z.n) AS s') as never as { parts: readonly never[] }
  ).parts;

  expect(
    (compileLinear(part) as unknown as { chainFoldLevels: unknown }).chainFoldLevels,
  ).not.toBeNull();
});
