import { describe, expect, test } from 'bun:test';

/**
 * Item 3146: a one-hop `count(*)` under `WHERE <start-only conjuncts> AND <far-only conjuncts>` from the CSR
 * (`splitHopCount`), behind the second-ask policy. Two checks per shape:
 *
 * - the ROUTE: on a fresh graph `splitHopCount` declines its first ask (cold tables) and answers its second, with
 *   the `WHERE` taken from the parsed query (the tally answers identically, so only a direct call can tell);
 * - the ANSWER: `query()` against the oracle `<same> AND (a.n IS NOT NULL OR z.n IS NOT NULL)`, an always-TRUE
 *   conjunct reading both ends, which the split refuses, so the tally answers.
 *
 * The fixture has NULL / absent keys (UNKNOWN conjuncts), self-loops, a two-type edge, and labels on both ends.
 */
import { Graph } from '@lenke/core';

import type { Expr, LabelExpr } from '../../ast.js';
import { splitHopCount } from '../../executor/rewrite/split-hop-count.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

const N = 36;

const build = (): Graph => {
  const g = new Graph();

  for (let i = 0; i < N; i += 1) {
    const properties: Record<string, unknown> = { n: i };

    if (i % 5 !== 3) {
      properties.k = i % 9;
    }

    g.addVertex({ id: `v${i}`, labels: i % 3 === 0 ? ['P', 'Q'] : ['P'], properties });
  }

  let e = 0;

  for (let i = 0; i < N; i += 1) {
    for (let j = 0; j < 1 + (i % 4); j += 1) {
      let labels = ['E'];

      if (j === 3) {
        labels = i % 2 === 0 ? ['F'] : ['E', 'F'];
      }

      g.addEdge({
        id: `e${e}`,
        from: g.getVertexById(`v${i}`)!,
        to: g.getVertexById(j === 1 && i % 6 === 0 ? `v${i}` : `v${(i * 7 + j * 5 + 2) % N}`)!,
        labels,
        properties: {},
      });
      e += 1;
    }
  }

  return g;
};

type Case = { text: string; out: boolean; pa?: string; pb?: string; type: string };

const CASES: Case[] = [
  {
    text: 'MATCH (a:P)-[:E]->(z:P) WHERE a.k < 4 AND z.k > 5',
    out: true,
    pa: 'P',
    pb: 'P',
    type: 'E',
  },
  { text: 'MATCH (a)-[:E]->(z:Q) WHERE z.k = 2 AND a.n > 10', out: true, pb: 'Q', type: 'E' },
  {
    text: 'MATCH (a:Q)<-[:E]-(z) WHERE a.k >= 1 AND z.n < 20 AND a.n <> 9',
    out: false,
    pa: 'Q',
    type: 'E',
  },
  { text: 'MATCH (a)-[:F]->(z) WHERE a.k IS NULL AND z.k IS NOT NULL', out: true, type: 'F' },
  // Item 3147: ONE-sided, under a live label on the OTHER end (which the degree walks cannot test).
  { text: 'MATCH (a:P)-[:E]->(z:Q) WHERE a.k < 4', out: true, pa: 'P', pb: 'Q', type: 'E' },
  {
    text: 'MATCH (a:Q)-[:E]->(z:P) WHERE z.k > 5 AND z.n <> 7',
    out: true,
    pa: 'Q',
    pb: 'P',
    type: 'E',
  },
  { text: 'MATCH (a:Q)<-[:E]-(z:P) WHERE a.k = 3', out: false, pa: 'Q', pb: 'P', type: 'E' },
];

const label = (name: string | undefined): LabelExpr | undefined =>
  name === undefined ? undefined : { kind: 'label', name };

describe('one-hop start-AND-far filtered count (item 3146)', () => {
  for (const c of CASES) {
    test(c.text, () => {
      const g = build();
      const parsed = parse(`${c.text} RETURN count(*) AS c`) as {
        parts: readonly { clauses: readonly { where?: Expr }[] }[];
      };
      const [{ clauses }] = parsed.parts;
      const scan = {
        graph: g,
        params: {},
        pa: label(c.pa),
        pb: label(c.pb),
        out: c.out,
        types: [c.type],
        pred: { where: clauses[0].where, startVar: 'a', farVar: 'z' },
      };
      // The direct calls come FIRST: the oracle's own route may ask the same shared CSR key, which would make the
      // "first" call here a second ask.
      const first = splitHopCount(scan);
      const second = splitHopCount(scan);
      // ORACLE: an always-TRUE conjunct reading BOTH ends (every vertex has `n`), which the split must refuse, so the
      // per-edge tally answers. (`(…) = TRUE` stopped being independent at item 3147: it is a single one-sided
      // conjunct, which the split now admits, and a surviving mutant showed the oracle agreeing with it.)
      const want = query(
        g,
        `${c.text} AND (a.n IS NOT NULL OR z.n IS NOT NULL) RETURN count(*) AS c`,
      );

      expect(first).toBeUndefined();
      expect(second).toBe((want[0] as { c: number }).c);
      expect(query(g, `${c.text} RETURN count(*) AS c`)).toEqual(want);
    });
  }

  test('item 3147: a one-sided WHERE with NO label on the other end declines (a degree walk answers it)', () => {
    const g = build();

    for (const [text, pa, pb] of [
      ['MATCH (a:P)-[:E]->(z) WHERE a.k < 4', 'P', undefined],
      ['MATCH (a)-[:E]->(z:P) WHERE z.k > 5', undefined, 'P'],
    ] as const) {
      const parsed = parse(`${text} RETURN count(*) AS c`) as {
        parts: readonly { clauses: readonly { where?: Expr }[] }[];
      };
      const scan = {
        graph: g,
        params: {},
        pa: label(pa),
        pb: label(pb),
        out: true,
        types: ['E'],
        pred: { where: parsed.parts[0].clauses[0].where, startVar: 'a', farVar: 'z' },
      };

      splitHopCount(scan);
      expect(splitHopCount(scan), text).toBeUndefined();
    }
  });

  test('item 3293: a start-or-far OR splits, and the ROUTE answers the general count', () => {
    const g = build();
    const text = 'MATCH (a)-[:E]->(z) WHERE a.k < 4 OR z.k > 5';
    const parsed = parse(`${text} RETURN count(*) AS c`) as {
      parts: readonly { clauses: readonly { where?: Expr }[] }[];
    };
    const scan = {
      graph: g,
      params: {},
      pa: undefined,
      pb: undefined,
      out: true,
      types: ['E'],
      pred: { where: parsed.parts[0].clauses[0].where, startVar: 'a', farVar: 'z' },
    };
    const [{ c }] = query(
      g,
      `MATCH (a)-[:E]->(z) WHERE (a.k < 4 OR z.k > 5) AND a = a RETURN count(*) AS c`,
    );

    splitHopCount(scan); // the second-ask policy: the first ask builds nothing
    expect(splitHopCount(scan)).toBe(c as number);
  });

  test('declined: a conjunct reading both ends, an OR across both ends, a relationship read, two types', () => {
    const g = build();

    for (const text of [
      'MATCH (a)-[:E]->(z) WHERE a.k < 4 AND a.n < z.n',
      // Item 3293: a start-or-far OR now SPLITS (below); an OR with a disjunct reading both ends still declines.
      'MATCH (a)-[:E]->(z) WHERE a.k < 4 OR a.n < z.n',
    ]) {
      const parsed = parse(`${text} RETURN count(*) AS c`) as {
        parts: readonly { clauses: readonly { where?: Expr }[] }[];
      };
      const scan = {
        graph: g,
        params: {},
        pa: undefined,
        pb: undefined,
        out: true,
        types: ['E'],
        pred: { where: parsed.parts[0].clauses[0].where, startVar: 'a', farVar: 'z' },
      };

      splitHopCount(scan);
      expect(splitHopCount(scan), text).toBeUndefined();
    }

    const base = {
      graph: g,
      params: {},
      pa: undefined,
      pb: undefined,
      out: true,
      pred: {
        where: (
          parse('MATCH (a)-[:E]->(z) WHERE a.k < 4 AND z.k > 5 RETURN count(*) AS c') as {
            parts: readonly { clauses: readonly { where?: Expr }[] }[];
          }
        ).parts[0].clauses[0].where,
        startVar: 'a',
        farVar: 'z',
      },
    };

    splitHopCount({ ...base, types: ['E', 'F'] });
    expect(splitHopCount({ ...base, types: ['E', 'F'] })).toBeUndefined();
    expect(
      splitHopCount({ ...base, types: ['E'], pred: { ...base.pred, relVar: 'r' } }),
    ).toBeUndefined();
  });
});
