# Mutants find fixture blindness

_Every mutation survivor so far has been the same bug in the TEST: it reaches the code path but not the DISTINCTION. Three concrete generators to check before claiming teeth_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

Across items 162-174 **no mutant has survived because the code was untestable** — every survivor
was the test reaching the code path without exercising the DISTINCTION the mutant broke. Item 174
caught 4 of 8 on the first sweep; all three survivors were this, and each needed one new fixture,
not a new approach.

**Why:** a test written from the fix's own shape inherits the fix's blind spots. The mutant is
the only thing that asks "which input would tell these two implementations apart?"

**How to apply — check these three before claiming teeth:**

1. **Is the value reachable only through an ARRAY?** A walker recursing into object fields but
   not arrays survived, because every nested case written (`NOT EXISTS {…}`, `COUNT {…} > 0`)
   reaches its subquery through a plain field. n-ary `AND`/`OR` put operands in an `items` array.
2. **Does any test have TWO of the thing?** A `conjoin` returning only its first item survived
   because every test had exactly ONE held-back conjunct, where no `AND` is built at all. Same
   class as the degree-4/1:1 fixture warnings in CLAUDE.md.
3. **Is the field the code reads the field the test writes?** "Lose the node's inline predicate"
   survived because `(u:P {k: 'a'})` is stored as `props` while the merge reads
   `path.start.where`, which only the `(u:P WHERE u.k = 'a')` spelling populates. Two spellings,
   two different AST fields — testing one proves nothing about the other.

4. **Do two inputs the code compares collapse to the SAME VALUE in the fixture?** Item 179's
   survivor compared a seek against the wrong END's bucket — and both ends of the fixture were
   `:User`, so `candidateCount(pa)` and `candidateCount(pb)` were literally the same number and
   the mutant was equivalent code. It needed a pattern whose two ends carry DIFFERENT labels
   (200 vs 1). Whenever a rule reads two symmetric quantities, make them differ.

5. **Does the SPELLING you tested actually reach the code?** Item 184's negation-guard mutant
   survived because the test used `NOT (x IN l)`, which parses to a `not` WRAPPER that
   `collectHints` never descends into. Only `x NOT IN l` reaches the `in` case with `negated`
   set. Two spellings of one predicate, one of which tests nothing — the same class as item 181
   shipping a fix into a function the measured queries never execute.

**A survivor is not always a test gap — sometimes it is EQUIVALENT CODE, and the fix is to delete
the branch.** Item 177 widened a return type so one fast path could decline, which handed a
SECOND detector a `?? []` at its call site that its closure can never reach; a mutant replacing
that is equivalent, so no test can catch it. Giving that path its own non-declining type removed
the branch. Ask of a survivor: _can this code path even be reached?_ An unreachable defensive
branch makes a suite look like it has teeth it does not.

**Size the fixture to the THRESHOLD, not to the feature.** Item 177's decline needs a seek 8x
narrower than the start source; on a 13-vertex graph it can never fire, so every margin test
would pass vacuously. 40 vertices put a `name` seek (1-2) on the declining side and a `t` seek
(~14) on the keeping side, so one fixture exercises both.

**Also:** assert every mutant APPLIED (`ORIG.count(old) == 1`). A mutant that silently fails to
apply is indistinguishable from one the tests caught — it happened in items 165, 168, 170 and
again in 174 (a trailing-whitespace anchor). Restore the pristine copy BEFORE each next mutant,
never only after the loop.

Related: [test-coverage-expectations](test-coverage-expectations.md), [orient-ignores-unindexed-predicates](orient-ignores-unindexed-predicates.md),
[subquery-conjunct-placement](subquery-conjunct-placement.md), [harness-must-resemble-caller](harness-must-resemble-caller.md).

## Six consecutive ticks (items 185-190), and the shapes keep recurring

- **a fixture whose two of the thing differ in BOTH places** cannot see a path that reads only one
  of them (two-key grouping where both keys vary; two sort keys that agree).
- **a test held up by the WRONG guard**: `RETURN n.city AS c GROUP BY a` is declined by the `LET`
  guard, so it passed while the grouping-element check was mutated away. The spelling with no
  `LET` is what reaches the check.
- **blindness in the ASSERTION, not the data**: checking a row's KEYS and LENGTH cannot see a
  wrong SORT. Assert the exact order, against the general path as oracle.
- **a fixture where the orders coincide**: if key-order, count-order and first-seen order are the
  same list, no sort mutant can be caught. Give every group a different size and insert them out
  of both orders.
- **the distinguishing case may not be about the feature at all**: a dropped sort key cannot
  change the ORDER (the rows are already distinct in the first key) but it can swallow a RAISE —
  `ORDER BY a, 1/0` throws, and that is what kills the mutant.

## Two more categories, from item 216

**A field-shaped sibling AST is a distinguishing input nobody thinks to write.** Dropping the
`kind === 'prop'` check from a guard that then only compared the variable SURVIVED the whole suite,
because `PROPERTY_EXISTS(n, k)` is the one other AST node carrying both a `.variable` and a `.key`
— while being a BOOLEAN, not a property read. The mutant returns the property's VALUE and every
test still passed. When a guard checks `kind` AND a field, ask which OTHER kinds carry that field;
that list is the fixture.

**An unreachable conjunct cannot be caught, and that is a finding, not a gap.** `source.variable
=== keyedVar` survived every attempt because `distinctShape` computes
`reads = freePredicateVars(source)` and requires its single member to be the keyed end — so a
`prop` source's variable IS `keyedVar` by construction. Rather than invent a fixture, prove the
invariant and record the conjunct as documentation. Distinguish this from a real survivor by
TRYING to construct the input and showing the shape rule forbids it; "I could not think of one" is
not the same claim.

**Also: label a mutant's expected verdict, then believe the result over the label.** I marked "use
the generic evaluator even when a direct key exists" as perf-only; it failed 111 tests, correctly,
because the paired change (`needsBinding`) had already stopped populating the binding. Only the
PAIR was the old behaviour. A wrong expectation on a caught mutant is cheap; the same wrong
expectation on a SURVIVOR is how a real bug gets waved through.

## Mutually redundant guards need a DOUBLE mutant (item 222)

Two guards refused the same pattern at different levels — a ladder check and the builder's own
`plainNode`. Removing EITHER alone changed nothing, because the other still declined. Single
mutation therefore cannot distinguish **"redundant guard"** from **"guard that protects nothing"**,
and reporting both as survivors says neither.

The fix is to add a mutant that removes BOTH at once and require it to be CAUGHT. It was. That is
the difference between asserting a guard is defensive and showing it — and the same sweep had
already taught the opposite lesson one item earlier (220), where a guard I _assumed_ was redundant
turned out to be the only thing stopping a silently dropped predicate.

**So: a survivor pair that guards the same thing is a signal to write the double, not to shrug.**
Keep both guards afterwards — item 219 relaxed exactly such an inner guard one position over, so
the inner one is not a fixed property to lean on.

## An extraction moves every anchor (items 220, 221, 222)

A complexity-gate extraction reindents the moved code and may rename its locals, so **every**
mutation anchor inside it goes stale at once. Item 222's re-run reported fourteen `NOT APPLIED`;
item 220's reported ten and "no teeth at all". That is what a stale anchor looks like, and it is
only visible because the harness prints `NOT APPLIED` instead of counting a silent pass.

Re-run the sweep AFTER the refactor, never before, and when one anchor still matches twice, suspect
a sibling with identical wording (222's `readsOnly` existed in both the two- and three-segment
gates).

## A "caught" verdict is only evidence if the tree was CLEAN (item 224)

Adding a cross-file double mutant, I replaced the sweep's tail and removed the
`TARGET.write_text(pristine)` that restored the file BEFORE it. So the double read the LAST
mutant's file as its "original" and restored to that afterwards, **leaving a mutant in the tree**.
Two consequences, both initially mis-read:

1. the double reported `caught (14 failing)` and I believed it — it was detecting the stray mutant;
2. the next full run came back 14 failing with a red fuzzer, which looked like the change breaking
   byte-identity and was a mutant left in the source.

CLAUDE.md already says _restore before applying the next mutant, never only after the loop_. The
generalisation worth keeping: **a "caught" count proves nothing unless the tree was clean when that
mutant was applied** — and after any harness edit, verify the tree (`git diff`, or grep for the
mutated text) before trusting a verdict or a test run.

Once fixed, the double genuinely SURVIVED, which is what exposed the real gap: `(y WHERE x.k = 2)`
— an inline `WHERE` reading the OTHER variable — is valid GQL and was in none of my tests. Writing
it down made the double caught for the right reason.

## A surviving mutant can correct a COMMENT, not just a test (same item)

I justified excluding params from the inline-WHERE rewrite with null-param semantics. Accepting
params survived the whole suite, and a one-line trace showed why: `directEqProps` is never called
for `(n WHERE n.k = $p)` at all, because `inlineOf` refuses an inline `WHERE` containing a param
first (`freePredicateVars` reports `$p` as a free name that is not the node's variable). The
semantic difference is real; it is not the mechanism.

**So treat an unexpected survivor as a claim about the CODE PATH, not only about the fixture.** Trace
whether the code even runs before writing a test for it — the same class of error as items 208, 210
and 213, found this time by a mutant rather than by re-reading.

## A guard you cannot make observable: instrument it, don't write more mutants (item 230)

Two survivors in one sweep, each teaching something different.

**The fixture-blindness one.** "Drop an inadmissible conjunct instead of declining the chain"
survived, and the reason is that every chain in the fixture was made of COMPARISONS — an inequality
declines through the operator check and never reaches the branch that decides what to do with a
conjunct the rule cannot READ. `WHERE n.k = 1 AND n.j IS NOT NULL` is not a `compare` at all, and
it distinguishes 2 from 3. Same shape as every other entry here: **the test reached the path but
not the distinction.** When a function has two rejection routes, the fixture needs an input for
each — not two inputs that both take the first one.

**The unobservable-guard one, and the method that replaced guessing.** The own-variable check in
`directEqProps` survived its mutant; it is redundant with the caller's `freePredicateVars` guard, so
the discipline says write the DOUBLE mutant removing both. That survived too. At that point the
temptation is to keep writing mutants. What settled it instead:

1. **Instrument the guard to print when it fires, and run the whole suite.** It never fired across
   all 1,656 tests — so no existing test reaches the branch at all, which is a fact, not a guess.
2. **Probe shapes by hand to find one that DOES reach it.** A correlated `CALL (m) { MATCH (n:P)
WHERE … }` body does: its count is a single-node pattern whose clause `WHERE` reads the OUTER
   variable. That shape was uncovered either way and now has a test.
3. **The double still answered correctly on it**, so a third mechanism downstream makes the lift
   unreachable. No distinguishing input exists that I could construct, so the guard stays and is
   LABELLED DEFENSIVE in the code.

Labelling it is the honest end state — the same conclusion item 224 reached about its own param
clause, and reached the same way: by mutation rather than by reading the code. A guard whose removal
cannot be observed is not dead code to delete; it is the condition that must hold if the upstream
routing ever relaxes. See `gql-perf-fastpaths` for what the item changed.

## A survivor can mean the FIXTURE cannot reach the guard's precondition (item 233)

Two survivors, and the second is a shape worth naming.

**The mirror's dropped-START-label mutant survived** a test written specifically to catch it. The
test asserted that `MATCH (f:Few)<-[:E]-(a:Few) … ` returns nothing, and it did — but for the wrong
reason: the far-driven walk only FIRES when the far side is narrower, and with `:Few` on both ends
`|F| = |S|`, so the precondition refused and the mirror never ran. Two separate faults in one case:
the label rejected nothing (every edge targeted a `:Many`), and the configuration did not reach the
code under test.

So the fixture needed BOTH fixes: one `:Few`→`:Few` edge, so the start label has something to
reject, AND the narrow label on the far end, so the walk being tested is the one that runs.
**When a guard has a precondition, a test for the guard has to satisfy the precondition first** —
and a decision function that is exported makes that checkable (assert the decision fires for the
fixture before asserting what the walk does with it).

**The other survivor was my prediction, not the code.** I expected dropping the per-VERTEX term from
a cost model to survive, reasoning that a far side narrow enough to win is dominated by its edge
term. It was caught: 90 far candidates holding 30 edges costs 120 against a start side of 100, so
edges alone would switch into enumerating 90 vertices to find 30 edges. Writing the expected verdict
down BEFORE running is what made that visible as a correction rather than passing unnoticed.

## A case that trips TWO clauses of a conjunction proves nothing about either (item 236)

`groupCountShortcut` declines unless `steps.length === 2` AND `steps[1].kind === 'groupCount'`. My
test for it used a LEADING extra step — `V().hasLabel('All').groupCount(…)` — which declines for
BOTH reasons at once. So the mutant relaxing `length !== 2` to `length < 2` survived: with a leading
step, `steps[1]` is the `hasLabel`, and the shape still declines on the second clause.

The case that distinguishes is a TRAILING step: `V().groupCount().by('age').count()`, which the lax
guard would answer as the Map while silently DROPPING the `count()`. Same lesson as every entry here
— the test reached the path but not the distinction — with a specific shape to watch for:

**When a guard is a conjunction, a fixture that trips several clauses at once tests none of them.
Construct one input per clause, each satisfying every other clause.**

Related and from the same item: sharing an implementation between a shortcut and the step it
preempts is what makes a cross-path differential meaningful. Dropping a filter in the SHARED helper
was caught only because the two paths reach it differently (the shortcut pre-filters with `hasOwn`);
had the shortcut re-derived the filter, the mutation would have moved both paths together and the
differential would have seen nothing. See `gremlin-ts-unmeasured`.
