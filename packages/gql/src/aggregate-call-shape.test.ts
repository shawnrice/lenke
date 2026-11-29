import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { inlineAggregateCall } from './executor/rewrites.js';
import { query } from './index.js';
import { parse } from './parser.js';

/*
 * Item 2610: `inlineAggregateCall` — the LAST of item 2601's eight unwired-in-silence passes to get
 * a behaviour test. It turns `CALL (n) { MATCH … RETURN <agg> AS c }` into
 * `LET c = VALUE { … }`, worth **24.9x** (760.86 ms against 30.56), because an un-grouped aggregate
 * body is a per-row scalar and the `VALUE {}` spelling has rungs the CALL route has none of.
 *
 * Disabling the whole body failed ZERO of 5717 rows (rule cxiii), so every gate in it was unguarded
 * — including the two its docstring calls out by item number, and BOTH of those are now witnessed:
 *
 * **THE CORRELATION OBLIGATION (item 562, which RETRACTED this rewrite for a tick).**
 * `markIfCorrelated` populates a WeakSet during SCOPE CHECKING, which runs over the PARSED AST — so
 * a node a rewrite MANUFACTURES is never in it, and `memoizeIfUncorrelated` then computes the
 * per-row scalar ONCE and reuses it for every row:
 *
 *   MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN count(*) AS c }
 *   RETURN sum(c) AS t, count(*) AS r
 *       { t: 2, r: 3 } pristine
 *       { t: 6, r: 3 } with `correlatedSubqueries.add(sub)` removed
 *
 * One node's degree of 2, counted three times — the docstring's own numbers, reproduced. The node IS
 * correlated by construction (the rewrite fires only when the call imports outer names), so the
 * marking states a fact rather than analysing one, and any future rewrite that manufactures an
 * `exists`/`countSubquery`/`valueSubquery` node owes the same.
 *
 * **THE NORMALIZATION (item 564), which is observable ONLY in the node KIND.** A `count(*)` body
 * must become a `countSubquery`, not a `valueSubquery`, because only the former reaches item 499's
 * degree lowering — 151.30 ms against 504.16, 3.3x for the same answer. No query can see it; the
 * test reads the manufactured node's `kind`.
 *
 * The refusals are asserted structurally, since each one leaves the answer alone: TWO aggregate
 * items (a shape the engines DISAGREE about — native rejects it, so item 557's policy keeps it on
 * the general path rather than making it a faster divergence), an un-aliased aggregate (no name to
 * bind), a pass-through body (that is `inlineCorrelatedCall`'s shape, and each refuses the other's),
 * an OPTIONAL call, an UNCORRELATED call (empty scope), and a body that dedupes or pages.
 */
type Clause = { kind?: string; items?: { var?: string; expr?: { kind?: string } }[] };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

/** The clause kinds, with a manufactured `LET`'s variable and SUBQUERY NODE KIND spelled out. */
const shape = (cs: readonly Clause[]): string =>
  cs
    .map((c) =>
      c?.kind === 'let'
        ? `let[${(c.items ?? []).map((it) => `${it.var}=${it.expr?.kind}`).join(',')}]`
        : (c?.kind ?? '?'),
    )
    .join(',');

const after = (q: string): string =>
  shape(inlineAggregateCall(clausesOf(q) as never) as unknown as readonly Clause[]);

/** `a` has degree 2; three vertices, so three outer rows — the item-562 witness needs both. */
const fixture = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { n: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: { n: 2 } });
  const c = g.addVertex({ id: 'c', labels: ['P'], properties: { n: 3 } });

  g.addEdge({ id: 'e1', from: a, to: b, labels: ['KNOWS'], properties: {} });
  g.addEdge({ id: 'e2', from: a, to: c, labels: ['KNOWS'], properties: {} });

  return g;
};

const CALL_KEPT = 'match,callInline,return';

describe('item 2610: inlineAggregateCall', () => {
  test('a count(*) body becomes a countSubquery, anything else a valueSubquery', () => {
    // Item 564: the node KIND is the whole difference, and only a structural read can see it.
    expect(
      after(
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN count(*) AS c } RETURN sum(c) AS t',
      ),
    ).toBe('match,let[c=countSubquery],return');
    expect(
      after(
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN max(x.n) AS m } RETURN sum(m) AS t',
      ),
    ).toBe('match,let[m=valueSubquery],return');
  });

  test('THE CORRELATION WITNESS (item 562): the scalar is per ROW, not computed once', () => {
    const q =
      'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN count(*) AS c } RETURN sum(c) AS t, count(*) AS r';

    // `a`'s degree is 2 and the other two are 0, over three outer rows. Reused once instead of
    // evaluated per row, `t` becomes 6.
    expect(query(fixture(), q)).toEqual([{ t: 2, r: 3 }]);

    // The same shape with a non-star aggregate: 3 per row rather than 3 + null + null.
    expect(
      query(
        fixture(),
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN max(x.n) AS m } RETURN sum(m) AS t',
      ),
    ).toEqual([{ t: 3 }]);
  });

  test('TWO aggregate items refuse — the engines disagree about that shape', () => {
    // Native rejects an aggregating RETURN with two items inside a CALL body while TS answers it,
    // so item 557's policy is to leave it on the general path rather than speed up a divergence.
    expect(
      after(
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN count(*) AS c, max(x.n) AS m } RETURN sum(c) AS t',
      ),
    ).toBe(CALL_KEPT);
  });

  test('every other body shape refuses, and each for its own reason', () => {
    // No alias: nothing for the outer query to read the scalar as.
    expect(
      after(
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN count(*) } RETURN count(*) AS r',
      ),
    ).toBe(CALL_KEPT);
    // A pass-through body yields BINDINGS, not a value — `inlineCorrelatedCall`'s shape.
    expect(
      after('MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN x } RETURN count(*) AS r'),
    ).toBe(CALL_KEPT);
    // An OPTIONAL call can yield a null-filled row, which a scalar `LET` cannot express.
    expect(
      after(
        'MATCH (n:P) OPTIONAL CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN count(*) AS c } RETURN sum(c) AS t',
      ),
    ).toBe(CALL_KEPT);
    // An UNCORRELATED call imports nothing, so the correlation the marking asserts would be false.
    expect(
      after(
        'MATCH (n:P) CALL { MATCH (y:P)-[:KNOWS]->(x) RETURN count(*) AS c } RETURN sum(c) AS t',
      ),
    ).toBe(CALL_KEPT);
    // DISTINCT changes what the one row is.
    expect(
      after(
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN DISTINCT count(*) AS c } RETURN sum(c) AS t',
      ),
    ).toBe(CALL_KEPT);
    // An ALIASED but NON-AGGREGATE item: the alias check above passes, so this is the row that
    // tests `hasAggregate` rather than the alias.
    expect(
      after('MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN x AS y } RETURN count(*) AS r'),
    ).toBe(CALL_KEPT);
    // A body with THREE clauses — the rewrite reads `[match, return]` and nothing else. The LENGTH
    // check is REDUNDANT here and no row can isolate it (rule cx): with it removed the destructured
    // second clause is the `FILTER`, so the `bret.kind !== 'return'` conjunct refuses instead.
    expect(
      after(
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) FILTER x.n > 0 RETURN count(*) AS c } RETURN sum(c) AS t',
      ),
    ).toBe(CALL_KEPT);
  });

  test('the ANTI-VACUITY row: the refusals are not refusing everything', () => {
    // Without this, every row above passes against a pass that never fires.
    expect(
      after(
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN count(*) AS c } RETURN sum(c) AS t',
      ),
    ).not.toBe(CALL_KEPT);
  });

  test('the ALIAS/PATTERN-NAME collision gate, and the imported-name exception', () => {
    // After the rewrite the body's pattern variables are GONE, so an alias naming one of them would
    // leave the outer query reading a name that no longer exists.
    expect(
      after(
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN count(*) AS x } RETURN sum(x) AS t',
      ),
    ).toBe(CALL_KEPT);

    // AN IMPORTED name is fine — `n` was the outer query's already, so shadowing it inside the
    // body costs nothing. That is the gate's own exception, and without this row the check could be
    // tightened to "any pattern name" with nothing noticing.
    expect(
      after(
        'MATCH (n:P) CALL (n) { MATCH (n)-[:KNOWS]->(x) RETURN count(*) AS n } RETURN sum(n) AS t',
      ),
    ).toBe('match,let[n=countSubquery],return');
  });
});
