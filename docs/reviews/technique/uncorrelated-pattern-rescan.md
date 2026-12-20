# Uncorrelated pattern rescan

_DONE (item 122): the TS multi-pattern MATCH rescan is fixed (2.6-6.2x); residual = native rejects an INLINE pattern predicate reading another pattern's variable with E_SYNTAX, so the reads-correlation test has no fuzzer coverage_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Found in audit item 121, **FIXED in item 122** (within a MATCH) and **item 123** (across
separate MATCH clauses, the same defect one level up — `runMatch`, found by grepping the
pattern elsewhere rather than assuming it was confined). Kept because two
things outlive the fix: how it was pinned down, and a residual that still needs a decision.

**The defect.** `visitRemaining` does
`for (const b of matchPattern(pat, binding)) yield* visitRemaining(rest, b)`, so the inner
pattern's `matchPattern` runs once per OUTER row. Its cost is
`outer_filtered x BUCKET`, not `outer_filtered x inner_filtered`. The inline predicate IS
pushed into the first pattern (the inline form is 12.7x the clause-`WHERE` form), which is
what makes it look fixed.

**How it was pinned down.** Two cost models fit at constant selectivity, so vary selectivity
with the bucket FIXED (20,000 vertices): `ns/row` swung 500x while `ns/(outer x bucket)`
stayed flat at 187/93/86/133. Native is output-linear (8ns/row, `ns/(outer x bucket)` ~0):
10712ms vs 66.9ms at `k = i % 7`, and the ratio grows without bound as the key gets more
selective. Answers match, so it is a COST asymmetry, not byte-identity.

**The fix.** Build an uncorrelated pattern's stream once per `visitRemaining` call and form
the product against it. Compute `inner` against `binding` (NOT an empty binding) so `rest`
may still read outer-level variables. Row order and `pickPattern`'s choice are both provably
unchanged under uncorrelatedness (`patternRank` differs only on "continues a binding").

**SHIPPED (item 122):** `CPath` gained `binds`/`reads` filled in `compilePath` (`reads`
delegates to `freePredicateVars` over a synthetic `EXISTS { pattern }` — do NOT write a second
pattern walker); the tail cache is capped at 4096 and overflow falls back. Measured 2.6-6.2x,
`ns/(outer x bucket)` down 3-8x, correlated controls flat.

**`reads` EMPTY IS NOT SUFFICIENT (item 123).** An already-bound pattern variable is an
ANCHOR, not a fresh scan, so `MATCH (a:P) MATCH (a)-[:E]->(b)` reads nothing and is still a
JOIN — pattern variables live in `binds`. Both hoists therefore also check each row for
sharing a name with `binds` and fall back if it does.

**COUNT(\*) TESTS CANNOT SEE A MERGE BUG (item 123).** A mutant that built the cache from the
FIRST incoming row — carrying row 1's values into every later row — survived the whole suite,
because almost every test was `count(*)`. Any change that MERGES bindings needs a test that
PROJECTS both sides and asserts the full row set
(`RETURN a.i AS ai, b.i AS bi ORDER BY ai, bi`). That one test now also catches the mirror
mutant on the item-122 path.

**ORACLE DRIFT (item 123).** Item 122 used the two-CLAUSE spelling as its independent oracle;
item 123 then optimized that very path, so the oracle stopped being independent. The
replacement is a TAUTOLOGICAL clause-level `WHERE` (`WHERE a.k = 1` given `(a:P {k: 1})`),
which forces the per-row route without changing the answer — plus arithmetic, so the two
routes cannot be wrong together.

**RESIDUAL, needs a decision.** Native rejects an INLINE pattern predicate that reads another
pattern's variable — `(b:T {n: a.n})` AND `(b:T WHERE b.n = a.n)` — with `E_SYNTAX`, while
accepting the clause-level `WHERE b.n = a.n`. TS accepts all three. A correlated element
pattern is ordinary ISO, so this is a native capability gap, not a wrong answer. CONSEQUENCE:
there is no spelling of pattern-level correlation native will parse, so the `reads` half of
`tailIsUncorrelated` has **no differential-fuzzer coverage** and is guarded only by
`packages/gql/src/test/match/multi-pattern.test.ts`. Do not read a green fuzzer as covering it.

**The three blockers as they were (all settled in item 122):**

1. The correlation test needs COMPILE-TIME variable sets — a `CPath` holds compiled closures,
   so no AST survives to walk. `patternBoundVars` is unexported and AST-only.
2. It renegotiates `matchClauseBindings`'s documented "fully lazy, never materializes"
   contract. Use a CAP: the pathology is worst when inner is SMALL and the bucket LARGE, and a
   huge inner set means a huge product that is output-bound anyway.
3. It is the matching core — `never-revert-migration-progress` aside, items 112 and 114 both
   shipped WRONG ANSWERS from count/match changes, each caught only by a differential against
   the general path. Test with that differential, not just unit tests.

Related: `gql-perf-fastpaths`, [harness-must-resemble-caller](harness-must-resemble-caller.md), `optimization-loop-resume`.
