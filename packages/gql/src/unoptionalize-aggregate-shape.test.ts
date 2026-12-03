import { describe, expect, test } from 'bun:test';

import { Graph } from '@lenke/core';

import { unoptionalizeForAggregate } from './executor/rewrites.js';
import { query } from './index.js';
import { parse } from './parser.js';

/*
 * Item 2614: `unoptionalizeForAggregate` — the LAST pass in the pipeline without a behaviour test,
 * and all 176 lines of it were unguarded.
 *
 * It makes an `OPTIONAL MATCH` non-optional when the projection cannot see the difference, because
 * every aggregate rung declines on an optional clause. Its own enumeration, 200k/200k, one case per
 * process: `RETURN count(x)` 410.12 ms TS against 1.30 native, `RETURN max(x.age)` 475.90 against
 * 1.52 — 315x and 313x, where the `count(*)` twin (which has had a rung since item 546) reads 8.12.
 *
 * **ITEM 2612's BODY-DISABLE (rule cxiii) FAILED ZERO OF 5731 ROWS**, so every conjunct here was
 * unguarded by construction. Three mutants move an answer, and each is a WRONG one:
 *
 * ```text
 *   the `earlier` subtraction, or `bornHere` at all   count(x)              3 -> 1
 *   the STAR-count refusal                            count(y), count(*)    r 3 -> 1
 *   `items.every(hasAggregate)`                       a grouped projection  3 rows -> 1
 *                                                     no aggregate at all   3 rows -> 1
 * ```
 *
 * **THE FIRST IS ITEM 2177's BUG, REPRODUCED EXACTLY**, and its docstring states both halves: that
 * dropping `optional` REMOVES the unmatched rows rather than merely stopping the null-fill, so an
 * aggregate over a variable bound EARLIER did see them; and that `patternVars` of
 * `OPTIONAL MATCH (x)-[:E]->(y)` returns `x` as well, because the clause references the anchor it
 * joins to — so the subtraction is what makes "born here" mean born here. A first version of that
 * fix used `patternVars` directly and the wrong answer survived unchanged. **Both halves now fail.**
 *
 * **AND THE DOCSTRING'S OWN REDUNDANCY CLAIM IS VERIFIED (rule lxxxviii).** It says two conditions
 * are redundant today and kept deliberately; the mutation run agrees, and finds two more that are
 * unisolatable for reasons of their own:
 *
 *   - `!proj.star` — implied by `items.length > 0`, since a bare `RETURN *` projects no items.
 *   - `groupBy`/`having` — implied by `items.every(hasAggregate)`: an explicit GROUP BY key has to
 *     appear as a non-aggregate item, and `RETURN` never sets `having` (only `SELECT` does).
 *   - `items.length > 0` — `RETURN *` sets `star: true` AND `items: []`, so `!proj.star` refuses
 *     first. Item 2607's shape exactly.
 *   - `args.length === 1` — loosening it to `>= 1` admits `percentile_cont(y.n, 0.5)`, whose second
 *     argument is a literal and so is vacuously "born here"; the nulls drop either way.
 *   - the `prev.optional` requirement — setting `optional: false` on a clause that is already
 *     non-optional is a no-op.
 */
type Clause = { kind?: string; optional?: boolean };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

const shape = (cs: readonly Clause[]): string =>
  cs
    .map((c) => (c?.kind === 'match' ? `match${c.optional === true ? '?' : ''}` : (c?.kind ?? '?')))
    .join(',');

const after = (q: string): string => shape(unoptionalizeForAggregate(clausesOf(q) as never));

/** Three `:P` vertices and ONE edge, so two of the three rows are null-filled by the optional hop. */
const fixture = (): Graph => {
  const g = new Graph();
  const a = g.addVertex({ id: 'a', labels: ['P'], properties: { n: 1 } });
  const b = g.addVertex({ id: 'b', labels: ['P'], properties: { n: 5 } });

  g.addVertex({ id: 'lone', labels: ['P'], properties: { n: 9 } });
  g.addEdge({ id: 'e1', from: a, to: b, labels: ['E'], properties: {} });

  return g;
};

const OPT = 'MATCH (x:P) OPTIONAL MATCH (x)-[:E]->(y:P) ';

describe('item 2614: unoptionalizeForAggregate', () => {
  test('an un-grouped projection of argument-taking aggregates loses the OPTIONAL', () => {
    expect(after(`${OPT}RETURN max(y.n) AS m`)).toBe('match,match,return');
    expect(query(fixture(), `${OPT}RETURN max(y.n) AS m`)).toEqual([{ m: 5 }]);

    // `collect` folds over the same `nonNull`, so it qualifies too.
    expect(after(`${OPT}RETURN collect(y.n) AS l`)).toBe('match,match,return');
    expect(query(fixture(), `${OPT}RETURN collect(y.n) AS l`)).toEqual([{ l: [5] }]);
  });

  test('ITEM 2177: an aggregate over a variable bound EARLIER keeps the OPTIONAL', () => {
    // `patternVars` of the optional clause returns `x` as well, so without the `earlier`
    // subtraction `count(x)` looks local — and dropping `optional` removes the two rows it counted.
    expect(after(`${OPT}RETURN count(x) AS c`)).toBe('match,match?,return');
    expect(query(fixture(), `${OPT}RETURN count(x) AS c`)).toEqual([{ c: 3 }]);

    // The same `count(x)` beside a star count: the star refused the rewrite and so accidentally
    // produced the right answer, which is why the pair is the witness and not `count(x)` alone.
    expect(query(fixture(), `${OPT}RETURN count(x) AS c, count(*) AS r`)).toEqual([{ c: 3, r: 3 }]);
  });

  test('ITEM 3042: an argument NON-NULL on a null-filled row keeps the OPTIONAL (it was a WRONG ANSWER)', () => {
    // The old test asked only that the argument read no EARLIER variable. A literal reads none, so it passed
    // vacuously; `coalesce` over an own variable passed too. Both are non-null on the two null-filled rows and
    // count them, so dropping `optional` answered 1 where the rows (and the Rust engine) say 3.
    for (const q of [
      `${OPT}RETURN count(1) AS c`,
      `${OPT}RETURN sum(1) AS c`,
      `${OPT}RETURN count(coalesce(y.n, 0)) AS c`,
    ]) {
      expect(after(q)).toBe('match,match?,return');
      expect(query(fixture(), q)).toEqual([{ c: 3 }]);
    }

    // Beside an own-variable aggregate, the literal still refuses the rewrite, and each column keeps its own answer.
    expect(query(fixture(), `${OPT}RETURN count(1) AS c, count(y) AS n`)).toEqual([{ c: 3, n: 1 }]);

    // A bare own variable and a property of one stay admitted: both ARE null on a null-filled row.
    expect(after(`${OPT}RETURN count(y) AS c`)).toBe('match,match,return');
    expect(after(`${OPT}RETURN sum(y.n) AS c`)).toBe('match,match,return');
  });

  test('A STAR COUNT anywhere in the projection refuses the whole rewrite', () => {
    expect(after(`${OPT}RETURN count(y) AS c, count(*) AS r`)).toBe('match,match?,return');
    // `count(*)` counts ROWS, so it sees the two null-filled ones; `count(y)` drops them.
    expect(query(fixture(), `${OPT}RETURN count(y) AS c, count(*) AS r`)).toEqual([{ c: 1, r: 3 }]);
  });

  test('A GROUPED projection, and one with NO aggregate, both refuse', () => {
    // An implicit group: the unmatched starts keep a group with a null aggregate, where the
    // non-optional form drops them entirely.
    const grouped = `${OPT}RETURN x.n AS a, max(y.n) AS m ORDER BY a`;

    expect(after(grouped)).toBe('match,match?,return');
    expect(query(fixture(), grouped)).toEqual([
      { a: 1, m: 5 },
      { a: 5, m: null },
      { a: 9, m: null },
    ]);

    // No aggregate at all is just the rows.
    const rows = `${OPT}RETURN x.n AS a ORDER BY a`;

    expect(after(rows)).toBe('match,match?,return');
    expect(query(fixture(), rows)).toEqual([{ a: 1 }, { a: 5 }, { a: 9 }]);
  });

  test('ANTI-VACUITY: a non-optional clause and a short clause list are returned UNCHANGED', () => {
    // Identity, not a refusal: the pass must return the same list it was given.
    const plain = clausesOf('MATCH (x:P) MATCH (x)-[:E]->(y:P) RETURN max(y.n) AS m');

    expect(unoptionalizeForAggregate(plain as never)).toBe(plain as never);
    expect(after('RETURN 1 AS one')).toBe('return');
  });
});
