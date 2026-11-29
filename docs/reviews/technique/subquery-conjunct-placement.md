# Subquery conjunct placement

_A conjunct carrying EXISTS/COUNT{}/VALUE{} must not be folded into a node predicate - the AND does not short-circuit, so it ran once per vertex (111x). FIXED segment-free (66x) AND the hop seed gate (52x)_

Moved out of the private memory store on 2026-11-29: this is a fact about the code, so it belongs in the repo where it is versioned and greppable. Backticked names refer to notes that stayed private.

---

**The non-short-circuiting AND is a byte-identity contract, not an oversight.**
`RETURN false AND (1.0 / 0.0)` **raises in BOTH engines** — verified by probe, not by reading
`operator-chains.test.ts`, whose header claims to mirror `crates/lenke-engine/src/gql/tests.rs`
where **no such assertion exists**. So never "fix" a per-row subquery cost by short-circuiting
the expression evaluator. The lever is filter PLACEMENT.

`pushWhereIntoNode` (packages/gql/src/executor.ts) folds a SEGMENT-FREE MATCH's clause `WHERE`
into the node so it rejects during the scan (item 126, 2.9x). It folded the whole conjunction, so
a cheap conjunct could not gate an `EXISTS {…}` beside it:

|                                                             |     ms |
| ----------------------------------------------------------- | -----: |
| `WHERE u.name = $n AND EXISTS { (u)-[:FOLLOWS]->{2,4}(u) }` | 265.48 |
| `(u:User {name: $n}) WHERE EXISTS { … }`                    |   2.38 |

**FIXED in item 174** (commit b81b8ac2): only subquery-free conjuncts fold; `EXISTS` /
`COUNT {}` / `VALUE {}` conjuncts stay as the clause filter (once per SURVIVING binding, not per
scanned vertex). Bench `analytic: cycle detection 2-4 hops` **8 → 539 ops/sec (66x)**, gap to
native 5500x → 78x, spellings 111x → 1.44x.

**It CLOSED a divergence rather than opening one.** With a faulting `EXISTS` body and a start
predicate nothing matches, TS raised and native returned `[]` — and TS's own inline spelling
already agreed with native. Two controls (a row that DOES match; the `EXISTS` alone) are what
make that a measurement; the first fault injected was `number <= string`, which raises in
neither engine, and only the control caught it. The NON-subquery sibling still diverges and
stays reserved — see `and-chain-seeding-divergence`.

**The hop sibling is FIXED too, differently** (item 175, commit 4fde80ce). `seedPrefilter` lifts a
hop's clause `WHERE` into a fault-swallowing seed gate and lifted the WHOLE conjunction, so the
subquery ran once per start VERTEX there AND again per surviving ROW in the clause `WHERE` — **a
prefilter DUPLICATES the clause filter, it does not replace it.** That ruled out copying item
174: holding the subquery out of the gate makes a vertex the cheap conjunct accepts but the
subquery rejects pay `degree` clause evaluations instead of one gate evaluation — a regression by
a factor of the degree. What works is ordering the gate's OWN conjuncts: subquery-free first,
stop at the first not cleanly TRUE, which is the gate's semantics (it keeps only on a clean TRUE)
rather than a reordering of `AND`. 267.61 → 5.26ms, ~52x, and the always-true shape pays nothing.
Native runs it in 0.04ms.

It also closed a divergence **the registry does not cover**: with a NON-faulting vertex selected,
TS raised while native returned a NON-EMPTY row (an unrelated vertex faulted and the gate's
swallow pushed it into the clause `WHERE`). The registry's one entry says in terms that it covers
an error against an EMPTY result only.

**Reusable oracle:** a subquery body that FAULTS raises iff it was evaluated — so "was the
subquery gated?" is a result assertion, not a timing claim. That is the escape items
167/168/172/173 did not have (see [orient-ignores-unindexed-predicates](orient-ignores-unindexed-predicates.md)).

Related: `ts-spelling-probe`, `gql-perf-fastpaths`, `cross-engine-divergences-open`.
