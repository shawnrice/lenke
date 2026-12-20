import { describe, expect, test } from 'bun:test';

/**
 * Item 3298: `EXISTS { P1 WHERE EXISTS { P2 [WHERE W] } }` (one hop each, chained at P1's end) is one two-hop WALK
 * EXISTS. ORACLE: the same query with `AND true` appended INSIDE the outer subquery's WHERE, which the pass declines (its
 * WHERE is then an `and`, not a bare EXISTS); the pass also rewrites row-returning queries, so counting rows would
 * compare it with itself. 40 random graphs with self-loops (where WALK and TRAIL differ), parallel edges and two types;
 * the pass itself is checked to fire on every admitted shape and to leave its oracle alone.
 */
import { Graph } from '@lenke/core';

import type { compileLinear } from '../../executor/rewrites.js';
import { flattenNestedExists } from '../../executor/subquery/flatten-nested-exists.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

type Linear = Parameters<typeof compileLinear>[0];

const clausesOf = (text: string): Linear['clauses'] => {
  const parsed = parse(text) as { parts?: readonly unknown[] };

  return ((parsed.parts === undefined ? parsed : parsed.parts[0]) as Linear).clauses;
};

const randomGraph = (seed: number): Graph => {
  const g = new Graph();
  let x = seed;
  const rnd = (n: number): number => {
    x = (x * 1103515245 + 12345) % 2147483648;

    // The HIGH bits: an LCG mod 2^31's low bits have a tiny period, and `x % n` on them made 1395 of 1400 edges `F`
    // and left ZERO E two-paths in all 40 graphs (item 3298 measured it; CLAUDE.md's degenerate-fixture rule).
    return Math.floor(x / 65536) % n;
  };

  for (let i = 0; i < 25; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: rnd(3) === 0 ? ['P', 'Q'] : ['P'],
      properties: { n: rnd(10) },
    });
  }

  for (let e = 0; e < 35; e += 1) {
    const from = rnd(25);
    // One edge in five a self-loop, so a "two hops on one edge" walk exists.
    const to = rnd(5) === 0 ? from : rnd(25);

    g.addEdge({
      id: `e${e}`,
      from: g.getVertexById(`v${from}`)!,
      to: g.getVertexById(`v${to}`)!,
      labels: [rnd(4) === 0 ? 'F' : 'E'],
      properties: { w: rnd(5) },
    });
  }

  return g;
};

// Each is [query, oracle]: the oracle carries `AND true` inside the OUTER subquery's WHERE.
const SHAPES: [string, string][] = [
  [
    'MATCH (a:P) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c) WHERE c.n > 4 } } RETURN count(*) AS c',
    'MATCH (a:P) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c) WHERE c.n > 4 } AND true } RETURN count(*) AS c',
  ],
  [
    'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c:Q) } } RETURN count(*) AS c',
    'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c:Q) } AND true } RETURN count(*) AS c',
  ],
  [
    'MATCH (a:P) WHERE NOT EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)<-[:F]-(c) } } RETURN count(*) AS c',
    'MATCH (a:P) WHERE NOT EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)<-[:F]-(c) } AND true } RETURN count(*) AS c',
  ],
  [
    'MATCH (a:P) WHERE a.n > 6 OR EXISTS { MATCH (a)<-[:E]-(b:Q) WHERE EXISTS { MATCH (b)-[:E]->(c) WHERE c.n < 3 } } RETURN a.n AS k, count(*) AS c',
    'MATCH (a:P) WHERE a.n > 6 OR EXISTS { MATCH (a)<-[:E]-(b:Q) WHERE EXISTS { MATCH (b)-[:E]->(c) WHERE c.n < 3 } AND true } RETURN a.n AS k, count(*) AS c',
  ],
  [
    'MATCH (a:P)-[:F]->(z) WHERE EXISTS { MATCH (z)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(a) } } RETURN count(*) AS c',
    'MATCH (a:P)-[:F]->(z) WHERE EXISTS { MATCH (z)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(a) } AND true } RETURN count(*) AS c',
  ],
  [
    'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c:Q) } } RETURN a',
    'MATCH (a:Q) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c:Q) } AND true } RETURN a',
  ],
];

const bag = (rows: readonly unknown[]): string[] => rows.map((r) => JSON.stringify(r)).toSorted();

describe('a nested one-hop EXISTS is one two-hop WALK EXISTS (item 3298)', () => {
  for (const [text, oracle] of SHAPES) {
    test(text, () => {
      const clauses = clausesOf(text);
      const oclauses = clausesOf(oracle);

      expect(flattenNestedExists(clauses)).not.toBe(clauses);
      expect(flattenNestedExists(oclauses)).toBe(oclauses);

      for (let seed = 1; seed <= 40; seed += 1) {
        const g = randomGraph(seed);

        expect(bag(query(g, text)), `seed ${seed}`).toEqual(bag(query(g, oracle)));
      }
    });
  }

  test('a self-loop serves both hops, and the flattened pattern is WALK', () => {
    const g = new Graph();

    g.addVertex({ id: 'a', labels: ['P'], properties: {} });
    g.addEdge({
      id: 'e',
      from: g.getVertexById('a')!,
      to: g.getVertexById('a')!,
      labels: ['E'],
      properties: {},
    });

    const text =
      'MATCH (a:P) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(a) } } RETURN count(*) AS c';
    const [flat] = flattenNestedExists(clausesOf(text));
    const { where } = flat as { where?: { kind: string; patterns?: readonly { mode?: string }[] } };

    // The nested hops may be ONE edge; a TRAIL concatenation would forbid that (the engine does not enforce TRAIL on a
    // fixed-length pattern today, so this pins the intent structurally as well as by answer).
    expect(where?.kind).toBe('exists');
    expect(where?.patterns?.[0].mode).toBe('walk');
    expect(query(g, text)).toEqual([{ c: 1 }]);
  });

  test('declines: two hops in P1, an inner start other than b, a labelled re-reference, a quantifier, two inner patterns', () => {
    for (const text of [
      // Two hops in P1 with `b` at the FIRST hop: a concatenation would hang P2 off the wrong node.
      'MATCH (a) WHERE EXISTS { MATCH (a)-[:E]->(b)-[:E]->(d) WHERE EXISTS { MATCH (b)-[:E]->(c) } } RETURN count(*) AS c',
      // The inner subquery starts at `a`, not at P1's end.
      'MATCH (a) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (a)-[:F]->(c) } } RETURN count(*) AS c',
      'MATCH (a) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b:Q)-[:E]->(c) } } RETURN count(*) AS c',
      'MATCH (a) WHERE EXISTS { MATCH (a)-[:E]->{1,2}(b) WHERE EXISTS { MATCH (b)-[:E]->(c) } } RETURN count(*) AS c',
      'MATCH (a) WHERE EXISTS { MATCH (a)-[:E]->(b) WHERE EXISTS { MATCH (b)-[:E]->(c), (c)-[:E]->(d) } } RETURN count(*) AS c',
    ]) {
      const clauses = clausesOf(text);

      expect(flattenNestedExists(clauses)).toBe(clauses);
    }
  });
});
