import { describe, expect, test } from 'bun:test';

/**
 * Item 3408: a grouped one-hop aggregate whose relationship carries an INLINE `WHERE` reaches the same rungs as its
 * clause twin (`liftRelWheres` through `liftedRetry`, rung-local). ORACLE: the general path through a READ path
 * variable (item 3398); the clause twin must agree too.
 */
import { Graph } from '@lenke/core';

import { compileLinear } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const slots = (text: string): string[] => {
  const [part] = (parse(text) as never as { parts: readonly never[] }).parts;

  return Object.entries(compileLinear(part) as unknown as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k);
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 30; i += 1) {
    g.addVertex({
      id: `v${i}`,
      labels: i % 3 === 0 ? ['P', 'Q'] : ['P'],
      properties: i % 7 === 0 ? { n: i } : { n: i, k: i % 4 },
    });
  }

  let e = 0;

  for (let i = 0; i < 30; i += 1) {
    for (const to of [(i * 3 + 1) % 30, (i * 7 + 2) % 30, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: [e % 4 === 0 ? 'F' : 'E'],
        properties: e % 7 === 3 ? { s: 'x' } : { w: e % 9 === 4 ? null : e % 5, s: `${e}` },
      });
    }
  }

  return g;
};

const g = build();
const oracleOf = (text: string): string => {
  const [head, tail] = text.split(' RETURN ');
  const where = head.includes(') WHERE ') ? ' AND path_length(p) > 0' : ' WHERE path_length(p) > 0';

  return `${head.replace('MATCH ', 'MATCH p = ')}${where} RETURN ${tail}`;
};
const sorted = (rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((r) => JSON.stringify(r)).sort();

/** [inline spelling, clause twin, the slot the inline form must now fill ('' = none, as its twin)]. */
const CASES: readonly [string, string, string][] = [
  [
    'MATCH (a:Q)-[e:E WHERE e.w <> 0]->(b) RETURN a.k AS k, max(b.n) AS m',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w <> 0 RETURN a.k AS k, max(b.n) AS m',
    'groupedHopAggregate',
  ],
  [
    'MATCH (a:Q)-[e:E WHERE e.w <> 0]->(b) RETURN a.k AS k, count(*) AS c',
    'MATCH (a:Q)-[e:E]->(b) WHERE e.w <> 0 RETURN a.k AS k, count(*) AS c',
    'groupHopShortcut',
  ],
  [
    'MATCH (a)<-[e:E WHERE e.w IS NULL]-(b:Q) RETURN b.k AS k, sum(a.n) AS s',
    'MATCH (a)<-[e:E]-(b:Q) WHERE e.w IS NULL RETURN b.k AS k, sum(a.n) AS s',
    'groupedHopAggregate',
  ],
  [
    'MATCH (a:P)-[e:E WHERE e.w > 1]->(b) WHERE a.n > 4 RETURN a.k AS k, min(b.n) AS m',
    'MATCH (a:P)-[e:E]->(b) WHERE a.n > 4 AND e.w > 1 RETURN a.k AS k, min(b.n) AS m',
    // A WHERE reading the START too: the clause twin reaches no rung either, and the two must still agree.
    '',
  ],
];

describe('an inline relationship WHERE under a grouped one-hop aggregate (item 3408)', () => {
  for (const [inline, clause, slot] of CASES) {
    test(inline, () => {
      expect(slots(inline)).toEqual(slots(clause));

      if (slot !== '') {
        expect(slots(inline)).toContain(slot);
      }

      expect(sorted(query(g, inline))).toEqual(sorted(query(g, oracleOf(inline))));
      expect(sorted(query(g, inline))).toEqual(sorted(query(g, clause)));
    });
  }

  test('declines a WHERE reading another variable, or one that can raise, and still answers as the oracle', () => {
    const run = (q: string): unknown => {
      try {
        return sorted(query(g, q));
      } catch (error) {
        return String(error);
      }
    };

    for (const text of [
      'MATCH (a:Q)-[e:E WHERE e.w < b.k]->(b) RETURN a.k AS k, max(b.n) AS m',
      'MATCH (a:Q)-[e:E WHERE CAST(e.s AS INTEGER) > 3]->(b) RETURN a.k AS k, max(b.n) AS m',
    ]) {
      expect(slots(text)).not.toContain('groupedHopAggregate');
      expect(run(text)).toEqual(run(oracleOf(text)));
    }
  });

  test('a row query is not lifted (no aggregate, no extra compile)', () => {
    expect(slots('MATCH (a:Q)-[e:E WHERE e.w <> 0]->(b) RETURN a.k AS k')).not.toContain(
      'groupedHopAggregate',
    );
  });

  test('not vacuous: the inline filter changes the groups', () => {
    expect(sorted(query(g, CASES[1][0]))).not.toEqual(
      sorted(query(g, 'MATCH (a:Q)-[e:E]->(b) RETURN a.k AS k, count(*) AS c')),
    );
  });
});
