import { describe, expect, test } from 'bun:test';

/**
 * Item 3402: an inline relationship `WHERE` alone carries item 1034's `relLifted` too, as its clause twin does, so the
 * one-hop tally takes the dedicated lifted per-edge walk for both spellings. The lift is ANSWER-EQUIVALENT, so the route
 * is pinned on `relHopPred`'s output directly (perf-gate-needs-its-own-test), and the answers across spellings beside it.
 */
import { Graph } from '@lenke/core';

import { relHopPred } from '../../executor/match/rel-hop-pred.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const relOf = (text: string) => {
  const parsed = parse(text) as never as {
    parts: readonly {
      clauses: readonly { patterns: readonly { segments: readonly { rel: never }[] }[] }[];
    }[];
  };

  return parsed.parts[0].clauses[0].patterns[0].segments[0].rel;
};

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < 20; i += 1) {
    g.addVertex({ id: `v${i}`, labels: i % 2 === 0 ? ['P', 'Q'] : ['P'], properties: { n: i } });
  }

  let e = 0;

  for (let i = 0; i < 20; i += 1) {
    for (const to of [(i * 3 + 1) % 20, (i * 7 + 2) % 20, i]) {
      e += 1;
      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(`v${to}`)!,
        labels: ['E'],
        properties: e % 7 === 3 ? {} : { w: e % 9 === 4 ? null : e % 5 },
      });
    }
  }

  return g;
};

const g = build();

describe('an inline relationship WHERE alone takes the lifted per-edge walk (item 3402)', () => {
  test('relHopPred carries relLifted for an own-variable inline WHERE, and not for a correlated one', () => {
    const lifted = relHopPred(
      relOf('MATCH (a)-[e:E WHERE e.w = 3]->(b) RETURN count(*) AS c'),
      undefined,
    );

    expect(lifted?.carried).toBe(true);
    expect(lifted?.pred?.relLifted).toBeDefined();
    // A correlated inline WHERE is not this channel at all (`relInlineWhereOnly` refuses it).
    expect(
      relHopPred(relOf('MATCH (a)-[e:E WHERE e.w = a.n]->(b) RETURN count(*) AS c'), undefined)
        ?.carried,
    ).not.toBe(true);
  });

  for (const [inline, clause] of [
    [
      'MATCH (a:Q)-[e:E WHERE e.w = 3]->(b) RETURN count(*) AS c',
      'MATCH (a:Q)-[e:E]->(b) WHERE e.w = 3 RETURN count(*) AS c',
    ],
    [
      'MATCH (a)-[e:E WHERE e.w IS NULL]->(b) RETURN count(*) AS c',
      'MATCH (a)-[e:E]->(b) WHERE e.w IS NULL RETURN count(*) AS c',
    ],
    [
      'MATCH (a)<-[e:E WHERE e.w < 2]-(b:Q) RETURN count(*) AS c',
      'MATCH (a)<-[e:E]-(b:Q) WHERE e.w < 2 RETURN count(*) AS c',
    ],
    [
      'MATCH (a:P)-[e:E WHERE e.w <> 0 AND e.w <> 4]->(b) RETURN count(*) AS c',
      'MATCH (a:P)-[e:E]->(b) WHERE e.w <> 0 AND e.w <> 4 RETURN count(*) AS c',
    ],
  ] as const) {
    test(inline, () => {
      expect(query(g, inline)).toEqual(query(g, clause));
      expect(query(g, inline)).toEqual(
        query(
          g,
          clause
            .replace('MATCH ', 'MATCH p = ')
            .replace(' RETURN', ' AND path_length(p) > 0 RETURN'),
        ),
      );
    });
  }
});
