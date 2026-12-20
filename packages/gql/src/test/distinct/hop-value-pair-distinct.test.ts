import { describe, expect, test } from 'bun:test';

/**
 * Items 3103 / 3104: a chain `count(DISTINCT f(a.p, z.q))` is answered from the distinct VALUE pairs `(a.p, z.q)`. ORACLE: the
 * same text with the relationship named AND READ (`-[r:E]-> … WHERE r IS NOT NULL`); this rung takes no `WHERE`. The
 * fixture is MIXED (labels exclude), and carries absent and stored-NULL properties, strings, and duplicate edges.
 */
import { Graph } from '@lenke/core';

import type { Clause, Expr } from '../../ast.js';
import {
  detectHopValuePairDistinctCount,
  readsOnlyEndProps,
} from '../../executor/distinct/hop-value-pair-distinct.js';
import { compileClause } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const clausesOf = (text: string): readonly Clause[] => {
  const parsed = parse(text) as unknown as { parts: readonly { clauses: readonly Clause[] }[] };

  return parsed.parts[0].clauses;
};

const labelsOf = (i: number): string[] => {
  if (i % 5 === 0) {
    return ['Q'];
  }

  return i % 3 === 0 ? ['P', 'Q'] : ['P'];
};

const propsOf = (i: number): Record<string, unknown> => {
  if (i % 7 === 2) {
    return { s: `s${i % 3}` };
  }

  if (i % 11 === 4) {
    return { k: null, n: i, s: null };
  }

  return { k: i % 4, n: i / 2, s: `s${i % 3}` };
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 40; i += 1) {
    g.addVertex({ id: `v${i}`, labels: labelsOf(i), properties: propsOf(i) });
  }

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
    edge(i, (i * 7 + 3) % 40, ['E']);
    edge(i, (i * 11 + 1) % 40, i % 4 === 0 ? ['F'] : ['E']);
  }

  edge(4, 4, ['E']);
  edge(6, 9, ['E']);
  edge(6, 9, ['E']);

  return g;
};

const run = (g: Graph, text: string, params: Record<string, unknown> = {}): unknown =>
  JSON.stringify(query(g, text, params));
// The relationship is READ, not just named: an unused `r` is normalized away before detection, which made a merely
// NAMED relationship ride this very rung (caught by five surviving mutants).
const named = (text: string): string =>
  text
    // The FIRST relationship only: naming two hops `r` would force them onto ONE edge (item 3104 caught it).
    .replace(/(<?)-\[:(\w+)\]-(>?)/, '$1-[r:$2]-$3')
    .replace(' RETURN ', ' WHERE r IS NOT NULL RETURN ');

describe('a one-hop count(DISTINCT) over a value pair (item 3103)', () => {
  const g = build();
  const cases: [string, Record<string, unknown>?][] = [
    ['MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT a.k + z.k) AS c'],
    ['MATCH (a:P)-[:E]->(z:Q) RETURN count(DISTINCT a.k * 10 + z.k) AS c'],
    ['MATCH (a)-[:E]->(z) RETURN count(DISTINCT a.k - z.k) AS c'],
    ['MATCH (a:Q)-[:E]->(z) RETURN count(DISTINCT a.s || z.s) AS c'],
    [
      'MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT CASE WHEN a.n > z.n THEN a.n ELSE z.n END) AS c',
    ],
    ['MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT [a.k, z.k]) AS c'],
    ['MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT a.k + z.k + $p) AS c', { p: 100 }],
    ['MATCH (a:P)<-[:E]-(z:Q) RETURN count(DISTINCT a.n + z.k) AS c'],
    ['MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT coalesce(a.k, -1) + coalesce(z.k, -5)) AS c'],
    ['MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT a.k IS NULL OR z.k > 1) AS c'],
    ['MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT a.k) AS c'],
    ['MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT a.k + z.k + a.n) AS c'],
    ['MATCH (a:Q)-[:G]->(z) RETURN count(DISTINCT a.k + z.k) AS c'],
    // Item 3104: two and three hops, live MIDDLE labels, a reversed hop, a second type, a dead middle label.
    ['MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN count(DISTINCT a.k + z.k) AS c'],
    ['MATCH (a:P)-[:E]->(b:Q)-[:E]->(z) RETURN count(DISTINCT a.k * 10 + z.k) AS c'],
    ['MATCH (a)-[:E]->(b:P)<-[:E]-(z:Q) RETURN count(DISTINCT a.n - z.k) AS c'],
    ['MATCH (a:Q)-[:E]->(b)-[:F]->(z) RETURN count(DISTINCT a.s || z.s) AS c'],
    ['MATCH (a:P)-[:E]->(b:P)-[:E]->(c:Q)-[:E]->(z:P) RETURN count(DISTINCT [a.k, z.k]) AS c'],
    ['MATCH (a:P)-[:E]->(b:Nope)-[:E]->(z:P) RETURN count(DISTINCT a.k + z.k) AS c'],
  ];

  for (const [text, params] of cases) {
    test(text, () => {
      expect(run(g, text, params)).toBe(run(g, named(text), params));
    });
  }

  test('a raise is the general path raise', () => {
    const text = 'MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT a.s + z.k) AS c';
    const msg = (t: string): string => {
      try {
        query(g, t);

        return 'no raise';
      } catch (error) {
        return String(error);
      }
    };

    expect(msg(text)).not.toBe('no raise');
    expect(msg(text)).toBe(msg(named(text)));
  });

  test('the rung admits exactly the value-pair shapes', () => {
    // A ROUTE CHOICE IS ANSWER-EQUIVALENT, so the rung is asked directly.
    const fires = (text: string): boolean => {
      const clauses = clausesOf(text);

      return detectHopValuePairDistinctCount(clauses, clauses.map(compileClause)) !== null;
    };

    expect(fires('MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT a.k + z.k) AS c')).toBe(true);
    expect(fires('MATCH (a)<-[:E]-(z:Q) RETURN count(DISTINCT a.s || z.s) AS c')).toBe(true);
    expect(fires('MATCH (a:P)-[r:E]->(z:P) RETURN count(DISTINCT a.k + z.k) AS c')).toBe(false);
    expect(fires('MATCH (a:P)-[:E]->(z:P) RETURN count(a.k + z.k) AS c')).toBe(false);
    expect(fires('MATCH (a:P)-[:E]->(z:P) RETURN sum(DISTINCT a.k + z.k) AS c')).toBe(false);
    expect(fires('MATCH (a:P)-[:E]->(z:P) RETURN min(a.k + z.k) AS c')).toBe(false);
    expect(
      fires('MATCH (a:P)-[:E]->(z:P) WHERE a.n > 1 RETURN count(DISTINCT a.k + z.k) AS c'),
    ).toBe(false);
    // Item 3104: two hops and up ride it too, by start-key bitsets; a middle read still declines.
    expect(fires('MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN count(DISTINCT a.k + z.k) AS c')).toBe(
      true,
    );
    expect(fires('MATCH (a:P)-[:E]->(b)-[:E]->(z:P) RETURN count(DISTINCT a.k + b.k) AS c')).toBe(
      false,
    );
    expect(fires('MATCH (a:P)-[:E]-(z:P) RETURN count(DISTINCT a.k + z.k) AS c')).toBe(false);
    expect(fires('MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT a.k + z.k) AS c LIMIT 0')).toBe(
      false,
    );
    expect(fires('MATCH (a:P)-[:E]->(z:P) RETURN count(DISTINCT a.k + a.n + z.k) AS c')).toBe(
      false,
    );
  });
});

describe('readsOnlyEndProps (item 3103)', () => {
  const expr = (text: string): Expr => {
    const [, ret] = clausesOf(`MATCH (a)-[:E]->(z) RETURN ${text} AS x`);

    if (ret.kind !== 'return') {
      throw new Error('no return');
    }

    return ret.projection.items[0].expr;
  };

  test.each([
    ['a.k + z.k', { startKey: 'k', farKey: 'k' }],
    ['a.k * z.n + a.k', { startKey: 'k', farKey: 'n' }],
    ['CASE WHEN a.k > 1 THEN z.s ELSE $p END', { startKey: 'k', farKey: 's' }],
    ['abs(a.k) + size([z.k, 1])', { startKey: 'k', farKey: 'k' }],
  ])('%s reads one property of each end', (text, want) => {
    expect(readsOnlyEndProps(expr(text), 'a', 'z')).toEqual(want);
  });

  test.each([
    'a.k + a.n + z.k',
    'a.k',
    'id(a) + z.k',
    'a.k + z.k + count(z.k)',
    'a.k + size(labels(z))',
    'a.k + z.k + b.k',
    'PROPERTY_EXISTS(a, k) OR z.k > 1',
    'a.k + COUNT { (z)-[:E]->() }',
    'a.k + z.k + $p * a.n',
  ])('%s declines', (text) => {
    expect(readsOnlyEndProps(expr(text), 'a', 'z')).toBeNull();
  });
});

describe('multi-word start-key bitsets (item 3104)', () => {
  // 300 vertices with a UNIQUE start key (`u`), so ids span 10 words; three branching out-edges per vertex from an
  // integer LCG (each edge draws its own target; no `(a * k + b) % N` repeat-index collapse).
  const g = new Graph();
  const N = 300;
  let seed = 12345;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;

    return seed >>> 8;
  };

  for (let i = 0; i < N; i += 1) {
    g.addVertex({
      id: `w${i}`,
      labels: i % 4 === 0 ? ['Q'] : ['P'],
      properties: i % 9 === 5 ? { k: i % 6 } : { u: i, k: i % 6 },
    });
  }

  const ends = new Set<number>();

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      const to = next() % N;

      ends.add(to);
      g.addEdge({
        id: `f${i}-${j}`,
        from: g.getVertexById(`w${i}`)!,
        to: g.getVertexById(`w${to}`)!,
        labels: ['E'],
        properties: {},
      });
    }
  }

  test('the fixture branches', () => {
    expect(ends.size).toBeGreaterThan(N / 2);
  });

  for (const text of [
    'MATCH (a)-[:E]->(b)-[:E]->(z) RETURN count(DISTINCT a.u * 10 + z.k) AS c',
    'MATCH (a:P)-[:E]->(b:Q)-[:E]->(z:P) RETURN count(DISTINCT a.u * 10 + z.k) AS c',
    'MATCH (a)<-[:E]-(b)-[:E]->(z:Q) RETURN count(DISTINCT a.u - z.k) AS c',
    'MATCH (a:P)-[:E]->(b)-[:E]->(c:P)-[:E]->(z) RETURN count(DISTINCT [a.u, z.k]) AS c',
  ]) {
    test(text, () => {
      expect(run(g, text)).toBe(run(g, named(text)));
    });
  }
});
