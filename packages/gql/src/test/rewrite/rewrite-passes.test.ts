import { describe, expect, test } from 'bun:test';

import { REWRITE_PASS_NAMES } from '../../executor/rewrites.js';

/*
 * Item 2601: the OPTIMIZER PIPELINE'S CONTENTS, and the census that said nothing was watching it.
 *
 * A clause rewrite is answer-equivalent by construction — optimizing must not change the answer — so
 * DELETING one from `PASSES` cannot fail a correctness test. Unwiring each of the eighteen, one at a
 * time, against the package's 5680 tests:
 *
 *   inlineTrailingLet            31 fail      dropUnreadPathVar             3
 *   normalizeAliasSortKeys        7           liftStartProps                3
 *   inlineCorrelatedCall          6           spliceChainedPatterns         2
 *   fuseAnchorThenHop             4           foldLabelTestsIntoPatterns    1
 *   inlineTrailingFilter          1           dropVacuousQuantifier         1  (item 2600)
 *
 *   dropPassThroughWith           0           foldPageIntoReturn            0
 *   dropVacuousPage               0           unoptionalizeForAggregate     0
 *   dropUnreadEdgeVar             0           inlineAggregateCall           0
 *   dropUnreadGroupBinds          0           normalizeCountOfBoundVar      0
 *
 * **EIGHT OF EIGHTEEN COULD BE DELETED FROM THE PIPELINE AND THE WHOLE SUITE WOULD STAY GREEN**, and
 * each of them documents a measured win — `dropPassThroughWith` alone is 35x (261.28 ms against
 * 7.36 for the elided spelling, item 2203).
 *
 * **BEING UNIT-TESTED IS NOT BEING WIRED.** `dropUnreadEdgeVar`'s docstring says "EXPORTED FOR ITS
 * OWN TEST, like dropUnreadPathVar — a route choice is answer-equivalent", and it has one; it still
 * unwired without a single failure. The function's behaviour and its presence in the list are two
 * separate claims and only the first was guarded. The ten non-zero rows are guarded only
 * INCIDENTALLY, by route assertions written for other reasons.
 *
 * So this file asserts the list itself. It is deliberately a hard-coded expectation: a new pass is a
 * one-line edit here, and that is the point — adding or removing one should be a decision somebody
 * sees, not a silent change to what the engine optimizes.
 */
const EXPECTED: readonly string[] = [
  // Item 3700: FIRST of all — a written restrictive path mode on a fixed pattern becomes `<>` conjuncts.
  'enforceFixedPathMode',
  // Item 3164: FIRST — `COUNT { p } > 0` is `EXISTS { p }` for everything below.
  'normalizeCountSubqueryTest',
  'flattenNestedExists',
  'normalizeExistsEdgeCount',
  'dropWithOrderBeforeAggregate',
  'foldPassThroughWithFilter',
  'dropPassThroughWith',
  'withDistinctVarCount',
  'collectUnwindCount',
  'optionalNullAntiJoinCount',
  'inlineWithFilterCount',
  'foldFixedPathLength',
  'constantSumAsCount',
  'normalizeSizeOfCollectEarly',
  'unreadWithAggregateAsCount',
  'boundVarCountAsStar',
  'splitAggregateExpressions',
  'inlineForInCount',
  // Item 3274: adjacent bare MATCH clauses merge, so the splice sees one comma MATCH.
  // Item 3276: an equality between two node variables of one MATCH becomes a shared variable.
  'unifyEqualNodeVars',
  'mergeAdjacentMatches',
  'spliceChainedPatterns',
  'orientAggregateFar',
  // `foldLabelTestsIntoPatterns` must precede the two below it: it can empty a clause's `WHERE`
  // entirely, and the rungs it aims at select on `pred.fn === alwaysTrue` (item 1303).
  'foldLabelTestsIntoPatterns',
  'dropVacuousQuantifier',
  'expandWalkQuantifier',
  'dropVacuousPage',
  'dropOneRowPage',
  // `dropUnreadEdgeVar` before `dropUnreadPathVar` before `dropUnreadGroupBinds` — the ORDER is
  // load-bearing and documented at each entry; a pattern can carry both an unread `p` and an unread
  // `r`, and only this order drops both in one compile.
  'dropUnreadEdgeVar',
  'dropUnreadPathVar',
  'dropUnreadGroupBinds',
  'foldPageIntoReturn',
  // Item 3160: BEFORE `unoptionalizeForAggregate`, which refuses `sum(coalesce(z.n, 0))` and accepts `sum(z.n)`.
  'normalizeSumCoalesceZero',
  'unoptionalizeForAggregate',
  'inlineTrailingFilter',
  // Item 3180: a CALL body's `count(z)` of its own bound `z` becomes `count(*)` first.
  'normalizeCallBodyCounts',
  'inlineAggregateCall',
  'inlineCorrelatedCall',
  'inlineTrailingLet',
  'normalizeAliasSortKeys',
  'sumCountSubqueryAsHop',
  'normalizeDistinctListCount',
  'normalizeSizeOfCollect',
  'normalizeCountOfBoundVar',
  // `liftStartProps` runs AFTER `fuseAnchorThenHop` so a FUSED clause gets the lift too (item 778).
  'fuseAnchorThenHop',
  'liftStartProps',
  'liftFarFilters',
  // Item 3390: the start node's element `WHERE`.
  'liftStartWhere',
  'nameAnonymousHopEnds',
];

describe('item 2601: the clause-rewrite pipeline is wired', () => {
  test('every pass is present, in order', () => {
    expect(REWRITE_PASS_NAMES).toEqual(EXPECTED);
  });

  test('the list is not vacuous — no blanks, no duplicates', () => {
    // An arrow function assigned to a `const` takes the variable's name, so an empty string here
    // would mean the pipeline holds something this test cannot identify.
    expect(REWRITE_PASS_NAMES.filter((n) => n.length === 0)).toEqual([]);
    expect(new Set(REWRITE_PASS_NAMES).size).toBe(REWRITE_PASS_NAMES.length);
    expect(REWRITE_PASS_NAMES.length).toBe(48);
  });
});
