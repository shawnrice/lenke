import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { foldPageIntoReturn } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2607: `foldPageIntoReturn`'s refusal set — FIFTEEN mutants, all of them unguarded, and one
 * of them re-introduces a divergence the differential fuzzer found at `FUZZ_SEED=3076589914`.
 *
 * **ONE RUN PROVED ALL FIFTEEN WERE UNGUARDED, which is the method note worth keeping.** Disabling
 * the WHOLE pass (an unconditional `return clauses`) failed ZERO of the suite's 5701 rows — item
 * 2601's unwiring census said the same from the pipeline side. If the whole pass is unguarded then
 * every conjunct inside it is, by construction, so the per-conjunct sweep had nothing left to
 * measure and the work was all in the assertions.
 *
 * The pass moves a `page` clause's `ORDER BY`/`OFFSET`/`LIMIT` onto the following `RETURN`, worth
 * 3.72x on item 969's case. Its justification is that a row-wise projection preserves row identity,
 * so sorting-then-projecting and projecting-then-sorting give the same ordered rows — **true of the
 * ORDER, and not of FAULTS**, which is the hazard its own docstring records (item 1056).
 *
 * THE WITNESS, measured here:
 *
 *   MATCH (n:T) ORDER BY n.k OFFSET 3 RETURN 1 / (n.k - 3) AS x
 *       [{ x: 1 }] pristine; "division by zero" with the fault refusal dropped
 *
 * Four `k` values 1..4, `OFFSET 3` keeps only `k = 4`, and `k = 3` — the row that divides by zero —
 * is one of the three the page discards. Unfolded, the projection runs for survivors only and the
 * query answers; folded, it runs for every row first and raises. The refusal's skip/limit NARROWING
 * matters too: with no `OFFSET`/`LIMIT` nothing is dropped, the two forms fault identically, and the
 * fold must still happen — that row is below as well, so a mutant that widens the refusal into
 * "never fold a faultable projection" fails here.
 *
 * THE SHADOWING REFUSAL IS STRUCTURAL ONLY, and that is rule (cix) again: `MATCH (n:T) ORDER BY c
 * LIMIT 2 RETURN n.k AS c` raises "variable `c` is not defined" with or without the refusal, because
 * the validator runs on the PRE-REWRITE clauses. So its rows read the clause list.
 *
 * `groupBy`, `having` and the empty-items guard have no row of their own: a `GROUP BY` projection in
 * this dialect carries an aggregate, so the aggregate refusal fires first (rule cx — the redundancy
 * rests on a DIFFERENT conjunct), and a `RETURN` with no items does not parse.
 */
type Proj = { orderBy?: unknown; skip?: unknown; limit?: unknown };
type Clause = { kind?: string; projection?: Proj };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

const shape = (cs: readonly Clause[]): string =>
  cs
    .map((c) =>
      c?.kind === 'return'
        ? `return[ob=${c.projection?.orderBy !== undefined} sk=${c.projection?.skip !== undefined} li=${c.projection?.limit !== undefined}]`
        : (c?.kind ?? '?'),
    )
    .join(',');

const after = (q: string): string => shape(foldPageIntoReturn(clausesOf(q) as never));

const fixture = (): Graph => {
  const g = new Graph();

  for (const n of [1, 2, 3, 4]) {
    g.addVertex({ id: `v${n}`, labels: ['T'], properties: { k: n } });
  }

  return g;
};

const KEPT = 'match,page,return[ob=false sk=false li=false]';

describe('item 2607: foldPageIntoReturn', () => {
  test('it moves ORDER BY and LIMIT onto the RETURN', () => {
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN n.k AS c')).toBe(
      'match,return[ob=true sk=false li=true]',
    );
    expect(after('MATCH (n:T) ORDER BY n.k OFFSET 1 RETURN n.k AS c')).toBe(
      'match,return[ob=true sk=true li=false]',
    );

    // The answer is unchanged by the fold, which is the whole premise.
    expect(query(fixture(), 'MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN n.k AS c')).toEqual([
      { c: 1 },
      { c: 2 },
    ]);
  });

  test('THE FAULT REFUSAL (item 1056): a dropped row must not be projected', () => {
    // `OFFSET 3` discards `k = 1..3`, and `k = 3` is the row that divides by zero. Folding would
    // project every row before paging and raise where the query has an answer.
    expect(after('MATCH (n:T) ORDER BY n.k OFFSET 3 RETURN 1 / (n.k - 3) AS x')).toBe(KEPT);
    expect(query(fixture(), 'MATCH (n:T) ORDER BY n.k OFFSET 3 RETURN 1 / (n.k - 3) AS x')).toEqual(
      [{ x: 1 }],
    );

    // THE NARROWING, which keeps the measured win: with no OFFSET/LIMIT nothing is dropped, the two
    // forms fault identically, and the fold MUST still happen.
    expect(after('MATCH (n:T) ORDER BY n.k RETURN 1 / (n.k - 3) AS x')).toBe(
      'match,return[ob=true sk=false li=false]',
    );
  });

  test('every projection shape in the refusal set keeps its page clause', () => {
    // No sort keys to move.
    expect(after('MATCH (n:T) LIMIT 2 RETURN n.k AS c')).toBe(KEPT);
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN *')).toBe(KEPT);
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN DISTINCT n.k AS c')).toBe(KEPT);
    // An AGGREGATE collapses rows, so row identity — the fold's premise — is gone. WITH a `LIMIT`
    // the fault refusal covers this shape too (an aggregate is not `cannotFault`), so the
    // aggregate conjunct is only observable on its own WITHOUT one — hence both rows.
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN count(*) AS c')).toBe(KEPT);
    expect(after('MATCH (n:T) ORDER BY n.k RETURN count(*) AS c')).toBe(KEPT);
    // A `GROUP BY` projection carries an aggregate in this dialect, so the aggregate refusal is
    // what fires; this row records that rather than claiming its own guard.
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN count(*) AS c GROUP BY n.k')).toBe(KEPT);
    // A `RETURN` with no items does not parse, which is why the empty-items guard has no row.
    expect(() => parse('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN')).toThrow();
  });

  test('a projection that ALREADY pages or sorts refuses', () => {
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN n.k AS c ORDER BY c')).toBe(
      'match,page,return[ob=true sk=false li=false]',
    );
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN n.k AS c LIMIT 1')).toBe(
      'match,page,return[ob=false sk=false li=true]',
    );
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN n.k AS c OFFSET 1')).toBe(
      'match,page,return[ob=false sk=true li=false]',
    );
  });

  test('the SHADOWING refusal, including its bare-variable half', () => {
    // A sort key naming an output column would re-resolve to that column once the sort sits on the
    // `RETURN`. Structural only: the validator rejects `ORDER BY c` before any rewrite runs.
    expect(after('MATCH (n:T) ORDER BY c LIMIT 2 RETURN n.k AS c')).toBe(KEPT);

    // An un-aliased BARE VARIABLE still names a column, which is the half a plain `it.alias` read
    // would miss.
    expect(after('MATCH (n:T) ORDER BY n LIMIT 2 RETURN n')).toBe(KEPT);

    // And a key that names something else entirely still folds, so the refusal is not vacuous.
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN n.k AS other')).toBe(
      'match,return[ob=true sk=false li=true]',
    );
  });

  test('the three conjuncts no row can isolate, and the parser facts behind them', () => {
    // `RETURN *` parses to `star: true` AND `items: []`, so the star conjunct and the empty-items
    // conjunct guard exactly the same shape: dropping EITHER alone changes nothing. Rule (cx) —
    // the claim is a parser fact, so it is asserted against the parser.
    const star = (
      parse('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN *') as unknown as {
        parts: {
          clauses: { kind?: string; projection?: { star?: boolean; items?: unknown[] } }[];
        }[];
      }
    ).parts
      .flatMap((p) => p.clauses)
      .find((c) => c.kind === 'return')?.projection;

    expect(star?.star).toBe(true);
    expect(star?.items).toEqual([]);

    // A `GROUP BY` projection carries an aggregate item, so the groupBy and having conjuncts sit
    // behind the aggregate one; `RETURN n.k AS c GROUP BY n.k` is not a thing this dialect accepts.
    expect(() =>
      parse('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN n.k AS c GROUP BY n.k'),
    ).not.toThrow();
    expect(after('MATCH (n:T) ORDER BY n.k LIMIT 2 RETURN n.k AS c GROUP BY n.k')).toBe(KEPT);
  });
});
