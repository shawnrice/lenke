import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { inlineTrailingFilter } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2613: `inlineTrailingFilter` — the THINNEST pass in the pipeline, and its one documented
 * semantic exclusion was a live wrong answer.
 *
 * The pass folds `FILTER p` back into the preceding `MATCH` as that clause's `WHERE`, because every
 * detector matches a clause LIST and a `FILTER` is one clause too many. Item 548 measured the gap at
 * 7.7-10.9x (4.49 ms against 34.59 on a node filter; 30.57 against 333.86 on a hop).
 *
 * **ITEM 2612's BODY-DISABLE CENSUS PUT IT LAST.** For the ten passes item 2601 called guarded,
 * unwiring vs body-disable (rule cxvii, where the difference is direct-call coverage):
 *
 *   inlineTrailingLet 31/31   dropUnreadPathVar 3/11   liftStartProps 3/9
 *   normalizeAliasSortKeys 7/8   inlineCorrelatedCall 6/6   spliceChainedPatterns 2/5
 *   fuseAnchorThenHop 4/4   dropVacuousQuantifier 1/2   inlineTrailingFilter 1/1
 *
 * One row of 5727 held this one, and that row did not cover the exclusion below.
 *
 * **THE WITNESS, and the docstring names the mechanism: "NOT ACROSS AN `OPTIONAL MATCH`, and that is
 * the one condition that is about semantics rather than reach: a clause `WHERE` on an OPTIONAL is
 * evaluated INSIDE it, so a start with no match still yields its null-filled row, while a `FILTER`
 * after it DROPS that row."**
 *
 *   MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y) FILTER y.n > 1 RETURN count(*) AS c
 *       { c: 1 } pristine
 *       { c: 3 } with the OPTIONAL exclusion dropped
 *
 * Three `:P` vertices, one edge: folded, the two null-padded rows survive the filter they should
 * have been dropped by. The row projection shows it directly — `[{xn:1,yn:5}]` becomes three rows,
 * two of them with `yn: null`.
 */
type Clause = { kind?: string; optional?: boolean; where?: { kind?: string; items?: unknown[] } };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

const shape = (cs: readonly Clause[]): string =>
  cs
    .map((c) =>
      c?.kind === 'match'
        ? `match${c.optional === true ? '?' : ''}:where=${c.where !== undefined}`
        : (c?.kind ?? '?'),
    )
    .join(',');

const after = (q: string): string =>
  shape(inlineTrailingFilter(clausesOf(q) as never) as unknown as readonly Clause[]);

/** Three `:P` vertices and ONE edge, so two rows are null-padded by the optional hop. */
const fixture = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { n: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: { n: 5 } });

  g.addVertex({ id: 'lone', labels: ['P'], properties: { n: 9 } });
  g.addEdge({ id: 'e1', from: a, to: b, labels: ['E'], properties: {} });

  return g;
};

describe('item 2613: inlineTrailingFilter', () => {
  test('it folds a FILTER into the preceding MATCH', () => {
    expect(after('MATCH (x:P) FILTER x.n > 1 RETURN count(*) AS c')).toBe(
      'match:where=true,return',
    );
    expect(query(fixture(), 'MATCH (x:P) FILTER x.n > 1 RETURN count(*) AS c')).toEqual([{ c: 2 }]);
  });

  test('an existing WHERE is CONJOINED, in written order', () => {
    const q = 'MATCH (x:P) WHERE x.n > 0 FILTER x.n > 1 RETURN count(*) AS c';

    expect(after(q)).toBe('match:where=true,return');
    expect(query(fixture(), q)).toEqual([{ c: 2 }]);

    // The clause's own `WHERE` must be the FIRST conjunct: `AND` short-circuits in written order in
    // both engines (items 258, 259), so the conjunct written first must still be evaluated first.
    // `conjoin` builds a FLAT `{ kind: 'and', items: [...] }` — printed before asserting, because
    // the obvious `left`/`right` guess was wrong.
    const [m] = clausesOf(q);
    const [folded] = inlineTrailingFilter(clausesOf(q) as never) as unknown as Clause[];

    expect(m.where).toBeDefined();
    expect(folded.where?.kind).toBe('and');
    expect(folded.where?.items?.[0]).toEqual(m.where as never);
    expect(folded.where?.items).toHaveLength(2);
  });

  test('THE OPTIONAL WITNESS: a FILTER after an OPTIONAL MATCH must not fold', () => {
    const counted = 'MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y) FILTER y.n > 1 RETURN count(*) AS c';

    expect(after(counted)).toBe('match:where=false,match?:where=false,filter,return');
    // A `FILTER` after the optional DROPS the null-padded rows; a clause `WHERE` on it would not.
    expect(query(fixture(), counted)).toEqual([{ c: 1 }]);

    expect(
      query(
        fixture(),
        'MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y) FILTER y.n > 1 RETURN x.n AS xn, y.n AS yn ORDER BY xn, yn',
      ),
    ).toEqual([{ xn: 1, yn: 5 }]);
  });

  test('an AGGREGATE filter and a non-MATCH predecessor both refuse', () => {
    // `FILTER count(*) > 1` is a post-aggregation filter, not a per-row predicate.
    expect(after('MATCH (x:P) FILTER count(*) > 1 RETURN count(*) AS c')).toBe(
      'match:where=false,filter,return',
    );
    expect(query(fixture(), 'MATCH (x:P) FILTER count(*) > 1 RETURN count(*) AS c')).toEqual([
      { c: 0 },
    ]);

    // A `FILTER` whose predecessor is not a `MATCH` has nothing to fold into.
    expect(after('MATCH (x:P) WITH x AS y FILTER y.n > 1 RETURN count(*) AS c')).toBe(
      'match:where=false,with,filter,return',
    );
  });
});
