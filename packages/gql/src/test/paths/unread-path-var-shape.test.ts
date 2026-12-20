import { describe, expect, test } from 'bun:test';

import { dropUnreadPathVar } from '../../executor/rewrites.js';
import { parse } from '../../parser.js';

/*
 * Item 2605: `dropUnreadPathVar`'s four conjuncts, and the two nothing asserted.
 *
 * The sibling pass `dropUnreadEdgeVar` got this treatment at item 2604, where its SINGLE-PATTERN
 * gate turned out to be a wrong-answer guard with nothing watching it. **The same gate in THIS
 * function is covered — three rows fail when it goes.** Same line of code, two implementations,
 * different coverage: that is rule (c) in one file, and the reason every copy needs its own pass.
 *
 *   conjunct                                          focused files   full suite
 *   the `nameIsUnread` check                               18             -
 *   the SINGLE-PATTERN gate                                 0             3
 *   the NON-EMPTY-TAIL gate                                 0             0
 *   REBUILD-without-the-key (vs `pathVar: undefined`)       0             0
 *
 * **THE REBUILD IS A REPRESENTATION CLAIM, AND THE DOCSTRING STATES IT**: "REBUILD WITHOUT THE KEY,
 * not `pathVar: undefined`. Every gate tests `pathVar !== undefined`, so either spelling works for
 * them — but `compilePattern` spreads `...(pattern.pathVar !== undefined ? { pathVar } : {})`, and
 * leaving an explicit `undefined` here would make the two representations differ for anything
 * comparing pattern shapes." Swapping it for the spread form changes NO answer (the compiled
 * pattern is identical), so only a structural assertion can see it — and `toEqual` cannot, because
 * bun treats a key holding `undefined` as absent. `Object.hasOwn` is the check that distinguishes
 * them.
 */
type Pattern = { pathVar?: string };
type Clause = { kind?: string; patterns?: Pattern[] };

const clausesOf = (q: string): readonly Clause[] =>
  (parse(q) as unknown as { parts: { clauses: Clause[] }[] }).parts.flatMap((p) => p.clauses);

const patternsOf = (cs: readonly Clause[]): Pattern[] =>
  cs.filter((c) => c?.kind === 'match').flatMap((c) => c.patterns ?? []);

describe('item 2605: dropUnreadPathVar', () => {
  test('it REMOVES the path variable KEY, not just its value', () => {
    const cs = clausesOf('MATCH p = (x:P)-[:T]->(y) RETURN count(*) AS c');
    const [before] = patternsOf(cs);

    expect(before.pathVar).toBe('p');

    const [after] = patternsOf(dropUnreadPathVar(cs as never) as never);

    // `toEqual` passes for BOTH spellings — a key holding `undefined` compares equal to no key —
    // so the assertion has to be about the key's PRESENCE. The docstring's reason: `compilePattern`
    // spreads the key conditionally, and two representations of the same pattern would then differ
    // for anything comparing shapes.
    expect(Object.hasOwn(after, 'pathVar')).toBe(false);
  });

  test('a READ path variable is left alone', () => {
    const cs = clausesOf('MATCH p = (x:P)-[:T]->(y) RETURN p AS p');

    expect(patternsOf(dropUnreadPathVar(cs as never) as never)[0].pathVar).toBe('p');

    // Read by the clause's own WHERE, which is the other half of `nameIsUnread`'s input.
    const viaWhere = clausesOf(
      'MATCH p = (x:P)-[:T]->(y) WHERE _PATH_LENGTH(p) > 0 RETURN count(*) AS c',
    );

    expect(patternsOf(dropUnreadPathVar(viaWhere as never) as never)[0].pathVar).toBe('p');
  });

  test('it refuses a MULTI-PATTERN clause, which would lose every pattern but the first', () => {
    // Like the sibling at item 2604, the rewrite rebuilds `patterns` as a single-element list.
    // Three suite rows already catch this gate; the structural claim belongs beside the others.
    const cs = clausesOf('MATCH p = (x:P)-[:T]->(y), (z:P) RETURN count(*) AS c');

    expect(patternsOf(cs)).toHaveLength(2);

    const after = patternsOf(dropUnreadPathVar(cs as never) as never);

    expect(after).toHaveLength(2);
    expect(after[0].pathVar).toBe('p');
  });

  test('the NON-EMPTY-TAIL gate rests on the parser, and both halves are asserted', () => {
    expect(() => parse('MATCH p = (x:P)-[:T]->(y)')).toThrow(/must end in RETURN or FINISH/);

    // Reached by slicing the `RETURN` off: with no tail there is nothing whose reads could prove
    // the variable unread, so the gate must refuse.
    const headless = clausesOf('MATCH p = (x:P)-[:T]->(y) RETURN count(*) AS c').slice(0, 1);

    expect(patternsOf(dropUnreadPathVar(headless as never) as never)[0].pathVar).toBe('p');
  });
});
