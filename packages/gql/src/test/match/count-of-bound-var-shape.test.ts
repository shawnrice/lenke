import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { normalizeCountOfBoundVar } from '../../executor/rewrites.js';
import { query } from '../../index.js';
import { parse } from '../../parser.js';

/*
 * Item 2608: `normalizeCountOfBoundVar` — `count(b)` → `count(*)` when `b` is bound by a
 * NON-OPTIONAL pattern (item 2177, worth 63-80x because every count rung gates on a STAR
 * projection). The fifth of item 2601's eight unwired-in-silence passes, now exported.
 *
 * Disabling the WHOLE body failed ZERO of the suite's 5707 rows, so all eight of its conjuncts were
 * unguarded by construction (rule cxiii — one run, not eight).
 *
 * **ITS SOUNDNESS ARGUMENT IS A NULL ARGUMENT, AND TWO MUTANTS BREAK IT WITH ONE QUERY.**
 * `count(x)` counts rows where `x` is non-null; `count(*)` counts rows. A plain `MATCH` only emits
 * rows where the pattern matched, so the two agree — under `OPTIONAL MATCH` they do not:
 *
 *   MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y) RETURN count(y) AS c, count(*) AS t
 *       { c: 2, t: 4 } pristine
 *       { c: 4, t: 4 } with EITHER the optional skip or the alwaysBound check dropped
 *
 * **THE SECOND `count(*)` IS LOAD-BEARING IN THAT WITNESS, which is the fixture lesson here.** With
 * `count(y)` alone, `unoptionalizeForAggregate` runs FIRST and clears `optional` (that projection
 * cannot see a null-filled row), so by the time this pass looks the clause is a plain `MATCH` and the
 * rewrite is legitimate — the answer stays 2 and both mutants look harmless. Adding `count(*)` gives
 * the projection something that DOES see the null row, the earlier pass refuses, and the divergence
 * becomes visible.
 *
 * `count(DISTINCT x)` is the other wrong answer: it counts distinct VALUES, not rows —
 * `MATCH (x:P)-[:E]->(y) RETURN count(DISTINCT x)` is 1 on a fixture with two edges out of one `x`,
 * and 2 with the DISTINCT refusal dropped.
 *
 * And the docstring's REFUTED VARIANT gets a regression row: a first version also subtracted an
 * optional clause's variables, which was redundant AND wrong, because `patternVars` of an optional
 * clause also names variables bound EARLIER. `MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y) RETURN
 * count(x)` must therefore STILL fold — the `OPTIONAL` extends the row, it does not null the anchor.
 */
type Item = { expr: { kind?: string; name?: string; star?: boolean; args?: unknown[] } };
type Clause = { kind?: string; projection?: { items?: Item[] } };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

/** The shape every count rung gates on is `star: true` with NO args. */
const counts = (cs: readonly Clause[]): string =>
  (cs.find((c) => c?.kind === 'return')?.projection?.items ?? [])
    .map((it) =>
      it.expr.star === true
        ? 'count(*)'
        : `${it.expr.name ?? it.expr.kind}/${(it.expr.args ?? []).length}`,
    )
    .join('+');

const after = (q: string): string =>
  counts(normalizeCountOfBoundVar(clausesOf(q) as never) as unknown as readonly Clause[]);

/** Two edges OUT OF ONE vertex, and a third vertex with no `k`, so each refusal has a witness. */
const fixture = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { k: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: { k: 1 } });
  const c = g.addVertex({ id: 'c', labels: ['P'], properties: {} });

  g.addEdge({ id: 'e1', from: a, to: b, labels: ['E'], properties: {} });
  g.addEdge({ id: 'e2', from: a, to: c, labels: ['E'], properties: {} });

  return g;
};

describe('item 2608: normalizeCountOfBoundVar', () => {
  test('it rewrites count(<pattern var>) to the STAR shape', () => {
    expect(after('MATCH (x:P)-[:E]->(y:P) RETURN count(y) AS c')).toBe('count(*)');
    expect(after('MATCH (x:P) RETURN count(x) AS c')).toBe('count(*)');

    // The answer must not move — that is the rewrite's whole premise.
    expect(query(fixture(), 'MATCH (x:P)-[:E]->(y:P) RETURN count(y) AS c')).toEqual([{ c: 2 }]);
  });

  test('a LATER OPTIONAL MATCH does not disqualify an earlier binding (the refuted variant)', () => {
    // The `OPTIONAL` extends the row; it does not null the anchor. A first version of the pass
    // subtracted an optional clause's `patternVars` and so refused this shape for no reason.
    expect(after('MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y) RETURN count(x) AS c')).toBe('count(*)');
    expect(
      query(fixture(), 'MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y) RETURN count(x) AS c'),
    ).toEqual([{ c: 4 }]);
  });

  test('THE OPTIONAL WITNESS: a variable bound only by an OPTIONAL pattern keeps count(y)', () => {
    const q = 'MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y) RETURN count(y) AS c, count(*) AS t';

    // Clause level: no rewrite.
    expect(after(q)).toBe('count/1+count(*)');

    // Answer level: `count(y)` skips the null-padded rows and `count(*)` does not. The second
    // aggregate is what keeps `unoptionalizeForAggregate` from clearing `optional` first — without
    // it the rewrite is legitimate and this divergence is invisible.
    expect(query(fixture(), q)).toEqual([{ c: 2, t: 4 }]);
  });

  test('THE DISTINCT WITNESS: count(DISTINCT x) counts VALUES, not rows', () => {
    const q = 'MATCH (x:P)-[:E]->(y) RETURN count(DISTINCT x) AS c';

    expect(after(q)).toBe('count/1');
    // Two edges out of `a`, so one distinct `x` against two rows.
    expect(query(fixture(), q)).toEqual([{ c: 1 }]);
    expect(query(fixture(), 'MATCH (x:P)-[:E]->(y) RETURN count(*) AS c')).toEqual([{ c: 2 }]);
  });

  test('a PROPERTY argument, a non-count function and a non-RETURN tail all refuse', () => {
    // `count(x.k)` is not `count(*)`: a missing property is null, so it counts fewer rows. The
    // fixture's third vertex has no `k`.
    expect(after('MATCH (x:P) RETURN count(x.k) AS c')).toBe('count/1');
    expect(query(fixture(), 'MATCH (x:P) RETURN count(x.k) AS c')).toEqual([{ c: 2 }]);
    expect(query(fixture(), 'MATCH (x:P) RETURN count(*) AS c')).toEqual([{ c: 3 }]);

    // Another aggregate over the same variable is untouched — and the argument has to be a BARE
    // VARIABLE for this row to test the function-NAME check rather than the property check.
    expect(after('MATCH (x:P) RETURN max(x) AS c')).toBe('max/1');
    expect(after('MATCH (x:P) RETURN max(x.k) AS c')).toBe('max/1');

    // And with no `RETURN` last the pass hands the list back: reached by slicing, since a query
    // must end in RETURN or FINISH.
    const headless = clausesOf('MATCH (x:P) RETURN count(x) AS c').slice(0, 1);

    expect(
      counts(normalizeCountOfBoundVar(headless as never) as unknown as readonly Clause[]),
    ).toBe('');
  });

  test('item 3042: count(<non-null literal>) IS count(*), under OPTIONAL too; null and DISTINCT refuse', () => {
    // A non-null literal is never null on any row, so it counts every row. A three-hop `RETURN z.k, count(1)` fell
    // off every count rung before this: ~60 s against count(*)'s 51 ms at 200,000 nodes.
    expect(after('MATCH (x:P) RETURN count(1) AS c')).toBe('count(*)');
    expect(after("MATCH (x:P) RETURN count('x') AS c")).toBe('count(*)');
    expect(after('MATCH (x:P) RETURN count(false) AS c')).toBe('count(*)');
    expect(query(fixture(), 'MATCH (x:P)-[:E]->(y) RETURN count(1) AS c')).toEqual([{ c: 2 }]);

    // THE OPTIONAL CASE: unlike a pattern variable, a literal is non-null on a null-padded row, so it counts that
    // row exactly as count(*) does: 4, not count(y)'s 2.
    const q = 'MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y) RETURN count(1) AS c, count(y) AS n';

    expect(after(q)).toBe('count(*)+count/1');
    expect(query(fixture(), q)).toEqual([{ c: 4, n: 2 }]);

    // `count(null)` counts NOTHING, so it must not become count(*).
    expect(after('MATCH (x:P) RETURN count(null) AS c')).toBe('count/1');
    expect(query(fixture(), 'MATCH (x:P) RETURN count(null) AS c')).toEqual([{ c: 0 }]);

    // `count(DISTINCT 1)` is 1, not the row count.
    expect(after('MATCH (x:P) RETURN count(DISTINCT 1) AS c')).toBe('count/1');
    expect(query(fixture(), 'MATCH (x:P) RETURN count(DISTINCT 1) AS c')).toEqual([{ c: 1 }]);

    // `sum(1)` stays as written: the suites use it as the general-path oracle for these counts.
    expect(after('MATCH (x:P) RETURN sum(1) AS c')).toBe('sum/1');
  });
});
